import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  ACTIVE_KITCHEN_STATUSES,
  KitchenStatus,
  OPEN_ORDER_STATUSES,
  OrderItemStatus,
  OrderStatus,
  ProductAvailability,
  ShiftStatus,
  TableStatus,
  normalizeProductionCenter,
} from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { canManageSentItems } from '../../common/role-permissions';
import { restaurantLock } from '../../common/utils/keyed-lock';
import { docFilter, tenantFilter, toObjectId } from '../../common/utils/tenant';
import { orderNumber } from '../../common/utils/ticket';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { Table, TableDocument } from '../halls/hall-table.schema';
import {
  KitchenOrder,
  KitchenOrderDocument,
} from '../kitchen/kitchen-order.schema';
import { Product, ProductDocument } from '../menu/menu.schemas';
import { DepositsService } from '../payments/deposits.service';
import { FiscalService } from '../payments/fiscal.service';
import { PricingService } from '../pricing/pricing.service';
import { Shift, ShiftDocument } from '../shifts/shift.schemas';
import { User, UserDocument } from '../users/user.schema';
import { BillService } from './bill.service';
import { KitchenTicketService } from './kitchen-ticket.service';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
  SubOrder,
  SubOrderDocument,
} from './order.schemas';
import { AddOrderItemDto, CreateOrderDto } from './orders.dto';
import { StockService } from './stock.service';
import { TableStateService } from './table-state.service';

/**
 * Opening, changing and cancelling an order.
 *
 * Every write runs under the restaurant lock and re-reads the order inside it,
 * so a dish can never land on a bill that is being paid at the same moment.
 */
@Injectable()
export class OrdersService {
  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(SubOrder.name)
    private readonly subOrderModel: Model<SubOrderDocument>,
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(KitchenOrder.name)
    private readonly kitchenModel: Model<KitchenOrderDocument>,
    @InjectModel(Shift.name) private readonly shiftModel: Model<ShiftDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly bill: BillService,
    private readonly stock: StockService,
    private readonly tickets: KitchenTicketService,
    private readonly tables: TableStateService,
    private readonly deposits: DepositsService,
    private readonly fiscal: FiscalService,
    private readonly pricing: PricingService,
    private readonly events: EventsGateway,
    private readonly audit: AuditService,
  ) {}

  /** Load an order the user may touch and run a change on it, one at a time. */
  async change<T>(
    user: JwtPayload,
    orderId: string,
    section: (order: OrderDocument) => Promise<T>,
  ): Promise<T> {
    const found = await this.orderModel
      .findOne(docFilter(user, orderId))
      .exec();
    if (!found) throw new NotFoundException('Заказ не найден');
    return restaurantLock.run(String(found.restaurantId), async () => {
      const order = await this.orderModel.findById(found._id).exec();
      if (!order) throw new NotFoundException('Заказ не найден');
      return section(order);
    });
  }

  static assertOpen(order: OrderDocument): void {
    if (!OPEN_ORDER_STATUSES.includes(order.status)) {
      throw new BadRequestException(
        order.status === OrderStatus.PAID
          ? 'Счёт уже оплачен'
          : 'Заказ уже отменён',
      );
    }
  }

  /** Seat guests, or return the order that is already open at this table. */
  async create(user: JwtPayload, dto: CreateOrderDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    const result = await restaurantLock.run(
      String(tenant.restaurantId),
      async () => {
        const table = await this.tableModel
          .findOne({ _id: toObjectId(dto.tableId), ...tenant, isActive: true })
          .exec();
        if (!table) throw new NotFoundException('Стол не найден');
        if (table.status === TableStatus.DISABLED) {
          throw new BadRequestException(`Стол «${table.name}» отключён`);
        }

        const open = await this.findOpen(tenant.restaurantId, table._id);
        if (open) {
          await this.tables.occupy(table, open._id);
          return { order: open, created: false };
        }

        const shift = await this.shiftModel
          .findOne({ ...tenant, status: ShiftStatus.OPEN })
          .exec();
        if (!shift) {
          throw new BadRequestException(
            'Смена не открыта. Владелец или кассир должен открыть смену на кассе.',
          );
        }
        const order = await this.orderModel.create({
          ...tenant,
          hallId: table.hallId,
          tableId: table._id,
          waiterId: toObjectId(user.userId),
          shiftId: shift._id,
          status: OrderStatus.OPEN,
          guests: dto.guests ?? 1,
          note: dto.note,
        });
        await this.tables.occupy(table, order._id);
        for (const item of dto.items ?? []) {
          await this.addLine(order, item);
        }
        if (dto.items?.length) await this.bill.recalc(order);
        await this.audit.log({
          organizationId: user.organizationId,
          restaurantId: tenant.restaurantId,
          userId: user.userId,
          action: 'ORDER_CREATE',
          entityType: 'Order',
          entityId: String(order._id),
          meta: { table: table.name },
        });
        return { order, created: true };
      },
    );

    const full = await this.getById(user, String(result.order._id));
    if (result.created) {
      this.events.emitToRestaurant(
        String(tenant.restaurantId),
        'ORDER_CREATED',
        full,
      );
    }
    return full;
  }

  private findOpen(restaurantId: Types.ObjectId, tableId: Types.ObjectId) {
    return this.orderModel
      .findOne({
        restaurantId,
        tableId,
        status: { $in: OPEN_ORDER_STATUSES },
      })
      .sort({ createdAt: -1 })
      .exec();
  }

  async addItem(user: JwtPayload, orderId: string, dto: AddOrderItemDto) {
    return this.change(user, orderId, async (order) => {
      OrdersService.assertOpen(order);
      if (dto.clientRequestId) {
        const same = await this.itemModel
          .findOne({
            orderId: order._id,
            clientRequestId: dto.clientRequestId,
          })
          .exec();
        if (same) return same;
      }
      const item = await this.addLine(order, dto);
      await this.bill.recalc(order);
      this.events.emitToRestaurant(
        String(order.restaurantId),
        'ORDER_ITEM_ADDED',
        { orderId, item, order },
      );
      return item;
    });
  }

  private async addLine(
    order: OrderDocument,
    dto: AddOrderItemDto,
  ): Promise<OrderItemDocument> {
    const product = await this.productModel
      .findOne({
        _id: toObjectId(dto.productId, 'productId'),
        restaurantId: order.restaurantId,
      })
      .exec();
    if (!product) throw new NotFoundException('Блюдо не найдено');
    if (product.availability !== ProductAvailability.AVAILABLE) {
      throw new BadRequestException(`«${product.name}» сейчас в стоп-листе`);
    }
    const line = await this.pricing.computeItemLine({
      productId: dto.productId,
      quantity: dto.quantity,
      modifierIds: dto.modifierIds,
      restaurantId: String(order.restaurantId),
      hallId: String(order.hallId),
    });
    return this.itemModel.create({
      orderId: order._id,
      subOrderId: null,
      productId: line.productId,
      nameSnapshot: line.nameSnapshot,
      priceSnapshot: line.priceSnapshot,
      quantity: line.quantity,
      lineTotalTiyns: line.lineTotalTiyns,
      modifiers: line.modifiers,
      productionCenter: normalizeProductionCenter(line.productionCenter),
      status: OrderItemStatus.NEW,
      note: dto.note?.trim().slice(0, 200) || undefined,
      clientRequestId: dto.clientRequestId ?? null,
      organizationId: order.organizationId,
      restaurantId: order.restaurantId,
    });
  }

  async cancelItem(user: JwtPayload, orderId: string, itemId: string) {
    return this.change(user, orderId, async (order) => {
      OrdersService.assertOpen(order);
      const item = await this.itemModel
        .findOne({ _id: toObjectId(itemId), orderId: order._id })
        .exec();
      if (!item) throw new NotFoundException('Блюдо не найдено в заказе');
      if (item.status === OrderItemStatus.CANCELLED) return item;
      if (item.status === OrderItemStatus.SERVED) {
        throw new BadRequestException('Поданное блюдо нельзя отменить');
      }
      // Regular waiter: only unsent (NEW) items; after punch — transfer only.
      if (
        item.status !== OrderItemStatus.NEW &&
        !canManageSentItems(user.role)
      ) {
        throw new ForbiddenException(
          'Блюдо уже на кухне. Отменить его может старший официант или менеджер, вы можете перенести его на свободный стол.',
        );
      }
      await this.bill.assertMayReduce(user, order);

      await this.voidItems([item], user);
      await this.tickets.withdraw(order, [item], user);
      await this.bill.recalc(order);
      this.events.emitToRestaurant(
        String(order.restaurantId),
        'ORDER_ITEM_CANCELLED',
        { orderId, itemId, order },
      );
      await this.audit.log({
        organizationId: user.organizationId,
        restaurantId: item.restaurantId,
        userId: user.userId,
        action: 'ORDER_ITEM_CANCEL',
        entityType: 'OrderItem',
        entityId: itemId,
        meta: {
          orderId,
          name: item.nameSnapshot,
          quantity: item.quantity,
          lineTotalTiyns: item.lineTotalTiyns,
          fromStatus: item.cancelledFromStatus,
          precheckPrinted: Boolean(order.precheckPrintedAt),
        },
      });
      return item;
    });
  }

  /** Stamp who voided the lines and from which status, and give stock back. */
  private async voidItems(
    items: OrderItemDocument[],
    user: JwtPayload,
  ): Promise<void> {
    for (const item of items) {
      await this.stock.giveBack(item);
      item.cancelledFromStatus = item.status;
      item.status = OrderItemStatus.CANCELLED;
      item.cancelledBy = toObjectId(user.userId);
      item.cancelledAt = new Date();
      await item.save();
    }
  }

  async cancelOrder(user: JwtPayload, orderId: string) {
    const restaurantId = await this.change(user, orderId, async (order) => {
      if (order.status === OrderStatus.PAID) {
        throw new BadRequestException(
          'Счёт оплачен. Чтобы вернуть деньги, оформите возврат.',
        );
      }
      if (order.status === OrderStatus.CANCELLED) return order.restaurantId;

      const items = await this.itemModel
        .find({
          orderId: order._id,
          status: { $ne: OrderItemStatus.CANCELLED },
        })
        .exec();
      if (items.some((i) => i.status === OrderItemStatus.SERVED)) {
        throw new BadRequestException(
          'В заказе есть поданные блюда, отменить его целиком нельзя',
        );
      }
      if (
        !canManageSentItems(user.role) &&
        items.some((i) => i.status !== OrderItemStatus.NEW)
      ) {
        throw new ForbiddenException(
          'Блюда уже на кухне. Отменить заказ может старший официант или менеджер.',
        );
      }
      await this.bill.assertMayReduce(user, order);

      // The deposit goes back first: if it cannot, nothing has changed yet.
      const returned = await this.deposits.refundAll(
        user,
        order,
        'Отмена заказа',
      );
      await this.voidItems(items, user);
      await this.tickets.withdraw(order, items, user);
      await this.kitchenModel
        .updateMany(
          { orderId: order._id, status: { $in: ACTIVE_KITCHEN_STATUSES } },
          { $set: { status: KitchenStatus.CANCELLED } },
        )
        .exec();

      // Keep the amounts that were on the bill: zeroing them would erase the
      // only record of what was voided and on how much, which is what the
      // cancellations report is for.
      order.status = OrderStatus.CANCELLED;
      order.cancelledAt = new Date();
      order.cancelledBy = toObjectId(user.userId);
      order.cancelledTotalTiyns = order.totalTiyns;
      await order.save();
      await this.tables.release(order.tableId, order._id);

      const rid = String(order.restaurantId);
      this.events.emitToRestaurant(rid, 'ORDER_CANCELLED', { orderId, order });
      this.events.emitToKitchen(rid, 'KITCHEN_ORDER_UPDATED', { orderId });
      await this.audit.log({
        organizationId: user.organizationId,
        restaurantId: order.restaurantId,
        userId: user.userId,
        action: 'ORDER_CANCEL',
        entityType: 'Order',
        entityId: orderId,
        meta: {
          totalTiyns: order.cancelledTotalTiyns,
          items: items.length,
          precheckPrinted: Boolean(order.precheckPrintedAt),
          depositReturnedTiyns: returned,
        },
      });
      return order.restaurantId;
    });
    this.fiscal.kick(restaurantId);
    return this.getById(user, orderId);
  }

  async list(
    user: JwtPayload,
    restaurantId?: string,
    status?: string,
    limit = 200,
  ) {
    const tenant = tenantFilter(user, restaurantId);
    const q: Record<string, unknown> = { ...tenant };
    const known = Object.values(OrderStatus) as string[];
    const wanted = (status ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => known.includes(s));
    if (wanted.length) q.status = { $in: wanted };
    const rows = await this.orderModel
      .find(q)
      .sort({ createdAt: -1 })
      .limit(Math.min(Math.max(1, Math.trunc(limit) || 200), 500))
      .exec();
    const [tables, waiters] = await Promise.all([
      this.tableModel
        .find({ _id: { $in: rows.map((o) => o.tableId) } })
        .select('name')
        .exec(),
      this.userModel
        .find({ _id: { $in: rows.map((o) => o.waiterId) } })
        .select('name')
        .exec(),
    ]);
    const tableName = new Map(tables.map((t) => [String(t._id), t.name]));
    const waiterName = new Map(waiters.map((w) => [String(w._id), w.name]));
    return rows.map((o) => ({
      ...o.toObject(),
      _id: String(o._id),
      tableId: String(o.tableId),
      tableName: tableName.get(String(o.tableId)),
      waiterName: waiterName.get(String(o.waiterId)),
      number: orderNumber(o._id),
    }));
  }

  async getOpenByTable(
    user: JwtPayload,
    tableId: string,
    restaurantId?: string,
  ) {
    const tenant = tenantFilter(user, restaurantId);
    const tid = toObjectId(tableId, 'tableId');
    const order = await this.findOpen(tenant.restaurantId, tid);
    if (!order) throw new NotFoundException('За этим столом нет заказа');
    await this.tables.occupy(tid, order._id);
    return this.getById(user, String(order._id));
  }

  async getById(user: JwtPayload, id: string) {
    const order = await this.orderModel.findOne(docFilter(user, id)).exec();
    if (!order) throw new NotFoundException('Заказ не найден');
    const [items, subOrders, table, waiter] = await Promise.all([
      this.itemModel.find({ orderId: order._id }).sort({ createdAt: 1 }).exec(),
      this.subOrderModel.find({ orderId: order._id }).exec(),
      this.tableModel.findById(order.tableId).select('name').exec(),
      this.userModel.findById(order.waiterId).select('name').exec(),
    ]);
    return {
      order,
      items,
      subOrders,
      tableName: table?.name ?? null,
      waiterName: waiter?.name ?? null,
      number: orderNumber(order._id),
    };
  }
}
