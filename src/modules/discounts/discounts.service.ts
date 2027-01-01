import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DiscountType, Permission } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { docFilter, tenantFilter } from '../../common/utils/tenant';
import {
  canApplyOrderDiscount,
  hasPermission,
} from '../../common/role-permissions';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { BillService } from '../orders/bill.service';
import {
  OrderDocument,
  OrderItem,
  OrderItemDocument,
} from '../orders/order.schemas';
import { OrdersService } from '../orders/orders.service';
import { PricingService } from '../pricing/pricing.service';
import { discountLimitFor } from '../restaurants/restaurant-policy.service';
import { Discount, DiscountDocument } from './discount.schema';
import {
  ApplyDiscountDto,
  CreateDiscountDto,
  UpdateDiscountDto,
} from './discounts.dto';

@Injectable()
export class DiscountsService {
  constructor(
    @InjectModel(Discount.name)
    private readonly discountModel: Model<DiscountDocument>,
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    private readonly orders: OrdersService,
    private readonly bill: BillService,
    private readonly pricing: PricingService,
    private readonly events: EventsGateway,
    private readonly audit: AuditService,
  ) {}

  async create(user: JwtPayload, dto: CreateDiscountDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    assertSaneValue(dto.type, dto.value);
    const doc = await this.discountModel.create({
      name: dto.name.trim(),
      type: dto.type,
      value: Math.trunc(dto.value),
      maxPercentAllowed: dto.maxPercentAllowed ?? 100,
      ...tenant,
      isActive: dto.isActive !== false,
    });
    await this.logChange(user, doc, 'DISCOUNT_CREATE');
    return doc;
  }

  /** Returns all discounts for restaurant (incl. inactive); filter client-side. */
  list(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    return this.discountModel.find(tenant).sort({ name: 1 }).exec();
  }

  async update(user: JwtPayload, id: string, dto: UpdateDiscountDto) {
    const doc = await this.discountModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Скидка не найдена');
    if (dto.name !== undefined) doc.name = dto.name.trim();
    if (dto.type !== undefined) doc.type = dto.type;
    if (dto.value !== undefined) doc.value = Math.trunc(dto.value);
    if (dto.maxPercentAllowed !== undefined) {
      doc.maxPercentAllowed = dto.maxPercentAllowed;
    }
    if (dto.isActive !== undefined) doc.isActive = dto.isActive;
    assertSaneValue(doc.type, doc.value);
    await doc.save();
    await this.logChange(user, doc, 'DISCOUNT_UPDATE');
    return doc;
  }

  private logChange(user: JwtPayload, doc: DiscountDocument, action: string) {
    return this.audit.log({
      organizationId: user.organizationId,
      restaurantId: doc.restaurantId,
      userId: user.userId,
      action,
      entityType: 'Discount',
      entityId: String(doc._id),
      meta: {
        name: doc.name,
        type: doc.type,
        value: doc.value,
        maxPercentAllowed: doc.maxPercentAllowed,
        isActive: doc.isActive,
      },
    });
  }

  async softDelete(user: JwtPayload, id: string) {
    return this.update(user, id, { isActive: false });
  }

  async apply(user: JwtPayload, orderId: string, dto: ApplyDiscountDto) {
    return this.changeBill(user, orderId, async (order) => {
      const items = await this.itemModel.find({ orderId: order._id }).exec();
      const { subtotalTiyns } = this.pricing.computeOrderTotals(items, 0, 0);
      const { discount, discountTiyns } =
        await this.pricing.computeDiscountAmount(
          dto.discountId,
          subtotalTiyns,
          String(order.restaurantId),
        );
      await this.assertWithinLimit(user, order, {
        discount,
        discountTiyns,
        subtotalTiyns,
      });

      order.discountId = discount._id;
      order.discountTiyns = discountTiyns;
      return {
        action: 'ORDER_DISCOUNT',
        meta: { discount: discount.name, discountTiyns },
      };
    });
  }

  /** Take the discount off an open bill. */
  async clear(user: JwtPayload, orderId: string) {
    return this.changeBill(user, orderId, (order) => {
      const removedTiyns = order.discountTiyns;
      order.discountId = null;
      order.discountTiyns = 0;
      return Promise.resolve({
        action: 'ORDER_DISCOUNT_REMOVE',
        meta: { removedTiyns },
      });
    });
  }

  private async changeBill(
    user: JwtPayload,
    orderId: string,
    edit: (
      order: OrderDocument,
    ) => Promise<{ action: string; meta: Record<string, unknown> }>,
  ): Promise<OrderDocument> {
    if (!canApplyOrderDiscount(user.role, user.permissions || [])) {
      throw new ForbiddenException('Нет права менять скидку');
    }
    return this.orders.change(user, orderId, async (order) => {
      OrdersService.assertOpen(order);
      await this.bill.assertMayReduce(user, order);
      const { action, meta } = await edit(order);
      await order.save();
      await this.bill.recalc(order);

      this.events.emitToRestaurant(
        String(order.restaurantId),
        'ORDER_DISCOUNT_APPLIED',
        {
          orderId,
          discountTiyns: order.discountTiyns,
          serviceChargeTiyns: order.serviceChargeTiyns,
          totalTiyns: order.totalTiyns,
        },
      );
      await this.audit.log({
        organizationId: user.organizationId,
        restaurantId: order.restaurantId,
        userId: user.userId,
        action,
        entityType: 'Order',
        entityId: orderId,
        meta: { ...meta, totalTiyns: order.totalTiyns },
      });
      return order;
    });
  }

  /**
   * Two ceilings: what the owner lets this role give, and what the discount
   * itself allows. A fixed amount is measured as the share of the bill it takes
   * off — otherwise switching the discount type would step over both.
   */
  private async assertWithinLimit(
    user: JwtPayload,
    order: OrderDocument,
    given: {
      discount: DiscountDocument;
      discountTiyns: number;
      subtotalTiyns: number;
    },
  ): Promise<void> {
    const { discount, discountTiyns, subtotalTiyns } = given;
    const percent =
      discount.type === DiscountType.PERCENT
        ? Math.trunc(discount.value)
        : subtotalTiyns > 0
          ? Math.ceil((discountTiyns * 100) / subtotalTiyns)
          : 100;
    const roleLimit = discountLimitFor(
      user.role,
      await this.bill.rulesFor(order),
    );
    const ownLimit = hasPermission(user, Permission.DISCOUNT_MANAGE)
      ? 100
      : discount.maxPercentAllowed;
    const limit = Math.min(roleLimit, ownLimit);
    if (percent > limit) {
      throw new ForbiddenException(
        `Скидка ${percent}% больше вашего лимита ${limit}%. Её может дать старший по правам.`,
      );
    }
  }
}

function assertSaneValue(type: DiscountType, value: number): void {
  if (type === DiscountType.PERCENT && value > 100) {
    throw new BadRequestException('Скидка не может быть больше 100%');
  }
}
