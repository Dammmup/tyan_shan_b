import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { OPEN_ORDER_STATUSES, PaymentKind, Tender } from '../../common/enums';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
} from '../orders/order.schemas';
import {
  Payment,
  PaymentDocument,
  Refund,
  RefundDocument,
} from './payment.schemas';

/**
 * A deposit or a refund touches several documents. When the power goes out
 * between them the order keeps its `moneyPending` flag, and on the next start
 * its totals are worked out again from the payments and refunds on record.
 */
@Injectable()
export class MoneyRecoveryService implements OnApplicationBootstrap {
  private readonly log = new Logger(MoneyRecoveryService.name);

  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Refund.name)
    private readonly refundModel: Model<RefundDocument>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const orders = await this.orderModel.find({ moneyPending: true }).exec();
    for (const order of orders) {
      await this.reconcile(order);
      this.log.warn(`Finished interrupted money for ${String(order._id)}`);
    }
  }

  private async reconcile(order: OrderDocument): Promise<void> {
    const payments = await this.paymentModel
      .find({ orderId: order._id })
      .sort({ createdAt: 1 })
      .exec();
    const refunds = await this.refundModel
      .find({ paymentId: { $in: payments.map((p) => p._id) } })
      .exec();

    for (const payment of payments) {
      payment.refundedTiyns = sumOf(
        refunds.filter((r) => r.paymentId.equals(payment._id)),
      );
      payment.isRefunded = payment.refundedTiyns >= payment.amountTiyns;
      await payment.save();
    }
    // A deposit on its way to another bill takes its refunds along.
    for (const refund of refunds) {
      refund.orderId = order._id;
      await refund.save();
    }

    if (OPEN_ORDER_STATUSES.includes(order.status)) {
      this.setDeposit(order, payments);
    } else {
      await this.setRefunded(
        order,
        refunds.filter((r) => r.afterSale),
      );
    }
    order.moneyPending = false;
    await order.save();
  }

  private setDeposit(order: OrderDocument, payments: PaymentDocument[]): void {
    const kept = payments.filter(
      (p) => p.kind === PaymentKind.PREPAY && !p.isRefunded,
    );
    const last = kept.at(-1);
    order.prepaidTiyns = sumOf(kept) - sumRefunded(kept);
    // A deposit is always taken one way, never split.
    order.prepaidMethod = (last?.method as Tender | undefined) ?? null;
    order.prepaidAt = last ? (order.prepaidAt ?? new Date()) : null;
  }

  private async setRefunded(
    order: OrderDocument,
    refunds: RefundDocument[],
  ): Promise<void> {
    const portions = new Map<string, number>();
    for (const line of refunds.flatMap((r) => r.items)) {
      const id = String(line.itemId);
      portions.set(id, (portions.get(id) ?? 0) + line.quantity);
    }
    for (const [id, refundedQuantity] of portions) {
      await this.itemModel
        .updateOne({ _id: id }, { $set: { refundedQuantity } })
        .exec();
    }
    order.refundedTiyns = sumOf(refunds);
  }
}

const sumOf = (rows: Array<{ amountTiyns: number }>): number =>
  rows.reduce((sum, r) => sum + r.amountTiyns, 0);

const sumRefunded = (rows: Array<{ refundedTiyns: number }>): number =>
  rows.reduce((sum, r) => sum + (r.refundedTiyns || 0), 0);
