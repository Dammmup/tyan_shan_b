import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { OrderItemStatus, OrderStatus } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import {
  HouseRules,
  mayEditPrintedBill,
  RestaurantPolicyService,
} from '../restaurants/restaurant-policy.service';
import { OrderTotals, PricingService } from '../pricing/pricing.service';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
} from './order.schemas';

/** Where an open order stands, read off its dishes. */
export function orderStatusFromItems(
  items: Array<Pick<OrderItem, 'status'>>,
): OrderStatus {
  const active = items.filter((i) => i.status !== OrderItemStatus.CANCELLED);
  const has = (...statuses: OrderItemStatus[]) =>
    active.some((i) => statuses.includes(i.status));

  if (has(OrderItemStatus.SENT, OrderItemStatus.COOKING)) {
    return OrderStatus.IN_PROGRESS;
  }
  if (has(OrderItemStatus.READY)) return OrderStatus.READY;
  if (!active.length || has(OrderItemStatus.NEW)) return OrderStatus.OPEN;
  return OrderStatus.SERVED;
}

/**
 * The one place a bill is computed and written back. Callers hold the
 * restaurant lock, so the lines read here are the lines the totals are for.
 */
@Injectable()
export class BillService {
  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    private readonly pricing: PricingService,
    private readonly policy: RestaurantPolicyService,
  ) {}

  rulesFor(order: Pick<Order, 'restaurantId'>): Promise<HouseRules> {
    return this.policy.rulesFor(order.restaurantId);
  }

  /** Current totals for these lines under the restaurant's rules. */
  async totalsFor(
    order: OrderDocument,
    items: OrderItemDocument[],
    rules: HouseRules,
  ): Promise<OrderTotals> {
    const { subtotalTiyns } = this.pricing.computeOrderTotals(items, 0, 0);
    const discountTiyns = await this.discountFor(order, subtotalTiyns);
    return this.pricing.computeOrderTotals(
      items,
      discountTiyns,
      rules.servicePercent,
      rules.roundToTenge,
    );
  }

  /**
   * A percent discount has to follow the bill, so it is re-derived from its
   * definition every time. A manual amount, or a discount that was switched off
   * after the guest got it, stays as granted.
   */
  private async discountFor(
    order: OrderDocument,
    subtotalTiyns: number,
  ): Promise<number> {
    const granted = Math.trunc(order.discountTiyns ?? 0);
    if (!order.discountId) return granted;
    try {
      const { discountTiyns } = await this.pricing.computeDiscountAmount(
        String(order.discountId),
        subtotalTiyns,
        String(order.restaurantId),
      );
      return discountTiyns;
    } catch {
      return granted;
    }
  }

  /** Re-read the lines and store totals and status on the order. */
  async recalc(order: OrderDocument): Promise<OrderDocument> {
    const [items, rules] = await Promise.all([
      this.itemModel.find({ orderId: order._id }).exec(),
      this.rulesFor(order),
    ]);
    const totals = await this.totalsFor(order, items, rules);
    order.set(totals);
    if (
      order.status !== OrderStatus.PAID &&
      order.status !== OrderStatus.CANCELLED
    ) {
      order.status = orderStatusFromItems(items);
    }
    await this.orderModel
      .updateOne(
        { _id: order._id },
        { $set: { ...totals, status: order.status } },
      )
      .exec();
    return order;
  }

  /**
   * Once the guest has seen the bill, making it smaller is how cash goes
   * missing — so that needs the role the owner chose.
   */
  async assertMayReduce(user: JwtPayload, order: OrderDocument): Promise<void> {
    if (!order.precheckPrintedAt) return;
    const rules = await this.rulesFor(order);
    if (mayEditPrintedBill(user.role, rules)) return;
    throw new ForbiddenException(
      'Гостю уже напечатан предчек. Изменить или отменить счёт может только старший по правам, заданным в настройках.',
    );
  }
}
