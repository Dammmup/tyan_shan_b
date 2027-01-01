import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  OrderItemStatus,
  OrderStatus,
  PaymentKind,
  PaymentMethod,
  Tender,
  TENDERS,
} from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { restaurantLock } from '../../common/utils/keyed-lock';
import { formatTenge, roundToTenge } from '../../common/utils/money';
import {
  allocateWholeTenge,
  tenderParts,
  totalsByMethod,
} from '../../common/utils/payments';
import { docFilter, toObjectId } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
} from '../orders/order.schemas';
import { DrawerService } from './drawer.service';
import { FiscalService } from './fiscal.service';
import {
  FISCAL_STATUS,
  Payment,
  PaymentDocument,
  Refund,
  RefundDocument,
  RefundedItem,
} from './payment.schemas';
import { RefundOrderDto } from './payments.dto';

/**
 * What the guest actually paid for each line once the discount and the service
 * charge are spread over the bill. The shares add up to the total exactly.
 */
export function paidPerLine(
  order: Pick<Order, 'discountTiyns' | 'serviceChargeTiyns'>,
  items: Array<Pick<OrderItem, 'lineTotalTiyns'>>,
): number[] {
  const gross = items.map((i) => Math.trunc(i.lineTotalTiyns) || 0);
  const discount = allocateWholeTenge(order.discountTiyns || 0, gross);
  const service = allocateWholeTenge(order.serviceChargeTiyns || 0, gross);
  return gross.map((g, i) => g - discount[i] + service[i]);
}

/** Share of a line for its first `count` portions, in whole tenge. */
export function portionShare(
  lineTiyns: number,
  quantity: number,
  count: number,
): number {
  if (count >= quantity) return lineTiyns;
  return Math.min(lineTiyns, roundToTenge((lineTiyns * count) / quantity));
}

const IN_WORDS: Record<Tender, string> = {
  [PaymentMethod.CASH]: 'Наличными',
  [PaymentMethod.CARD]: 'Картой',
  [PaymentMethod.QR]: 'Мобильным платежом',
};

@Injectable()
export class RefundsService {
  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Refund.name)
    private readonly refundModel: Model<RefundDocument>,
    private readonly drawer: DrawerService,
    private readonly fiscal: FiscalService,
    private readonly events: EventsGateway,
    private readonly audit: AuditService,
  ) {}

  async list(user: JwtPayload, orderId: string): Promise<RefundDocument[]> {
    const order = await this.orderModel
      .findOne(docFilter(user, orderId))
      .exec();
    if (!order) throw new NotFoundException('Заказ не найден');
    return this.refundModel
      .find({ orderId: order._id })
      .sort({ createdAt: 1 })
      .exec();
  }

  /** Give back a paid bill, whole or by dish, out of the current shift. */
  async refundOrder(user: JwtPayload, orderId: string, dto: RefundOrderDto) {
    const found = await this.orderModel
      .findOne(docFilter(user, orderId))
      .exec();
    if (!found) throw new NotFoundException('Заказ не найден');
    const result = await restaurantLock.run(String(found.restaurantId), () =>
      this.refundLocked(user, found, dto),
    );
    this.fiscal.kick(found.restaurantId);
    return result;
  }

  private async refundLocked(
    user: JwtPayload,
    found: OrderDocument,
    dto: RefundOrderDto,
  ) {
    const order = await this.orderModel.findById(found._id).exec();
    if (!order || order.status !== OrderStatus.PAID) {
      throw new BadRequestException(
        'Вернуть деньги можно только по оплаченному счёту',
      );
    }
    const shift = await this.drawer.requireOpenShift(
      order.restaurantId,
      'вернуть деньги',
    );

    const items = await this.itemModel
      .find({ orderId: order._id, status: { $ne: OrderItemStatus.CANCELLED } })
      .sort({ createdAt: 1 })
      .exec();
    const { lines, amountTiyns } = this.pick(order, items, dto);
    if (amountTiyns <= 0) {
      throw new BadRequestException('По этому счёту возвращать нечего');
    }

    const plan = await this.plan(order, amountTiyns, dto.method);
    const cash = plan.reduce((sum, p) => sum + p.take.CASH, 0);
    await this.drawer.assertEnoughCash(shift, cash);

    const sale = await this.paymentModel
      .findOne({ orderId: order._id, kind: PaymentKind.SALE })
      .exec();
    // A deposit without a receipt of its own was printed on the final one, so
    // that is the receipt being reversed: once, for all the money on it.
    const receiptOf = (payment: PaymentDocument) =>
      payment.kind === PaymentKind.PREPAY &&
      sale &&
      !this.fiscal.hasOwnReceipt(payment)
        ? sale
        : payment;
    const refunds: RefundDocument[] = [];
    const reversed = new Set<string>();
    order.moneyPending = true;
    await order.save();
    for (const { payment, take } of plan) {
      const original = receiptOf(payment);
      const together = plan.filter((p) =>
        receiptOf(p.payment)._id.equals(original._id),
      );
      const first = !reversed.has(String(original._id));
      reversed.add(String(original._id));
      const splits = TENDERS.filter((m) => take[m] > 0).map((m) => ({
        method: m,
        amountTiyns: take[m],
      }));
      const amount = sumOf(take);
      const refund = await this.refundModel.create({
        paymentId: payment._id,
        orderId: order._id,
        organizationId: order.organizationId,
        restaurantId: order.restaurantId,
        shiftId: shift._id,
        kind: payment.kind,
        afterSale: true,
        method: splits.length > 1 ? PaymentMethod.SPLIT : splits[0].method,
        splits,
        amountTiyns: amount,
        receiptPaymentId: original._id,
        receiptBasis:
          first && together.length > 1
            ? {
                cashTiyns: sumBy(together, PaymentMethod.CASH),
                cardTiyns: sumBy(together, PaymentMethod.CARD),
                qrTiyns: sumBy(together, PaymentMethod.QR),
              }
            : null,
        // The dishes are listed once, on the first document.
        items: refunds.length ? [] : lines,
        reason: dto.reason.trim(),
        createdBy: toObjectId(user.userId),
        fiscalStatus: first
          ? this.fiscal.refundStatusFor(original)
          : FISCAL_STATUS.NONE,
      });
      payment.refundedTiyns = (payment.refundedTiyns || 0) + amount;
      payment.isRefunded = payment.refundedTiyns >= payment.amountTiyns;
      await payment.save();
      refunds.push(refund);
      await this.fiscal.printIfMock(refund);
    }

    for (const line of lines) {
      await this.itemModel
        .updateOne(
          { _id: line.itemId },
          { $inc: { refundedQuantity: line.quantity } },
        )
        .exec();
    }
    order.refundedTiyns = (order.refundedTiyns || 0) + amountTiyns;
    order.moneyPending = false;
    await order.save();

    this.events.emitToRestaurant(String(order.restaurantId), 'ORDER_REFUNDED', {
      orderId: String(order._id),
      amountTiyns,
      refundedTiyns: order.refundedTiyns,
    });
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: order.restaurantId,
      userId: user.userId,
      action: 'PAYMENT_REFUND',
      entityType: 'Order',
      entityId: String(order._id),
      meta: {
        amountTiyns,
        cashTiyns: cash,
        reason: dto.reason.trim(),
        items: lines.map((l) => `${l.quantity}× ${l.nameSnapshot}`),
      },
    });
    return { order, refunds, amountTiyns };
  }

  /** Which portions are coming back and how much was paid for them. */
  private pick(
    order: OrderDocument,
    items: OrderItemDocument[],
    dto: RefundOrderDto,
  ): { lines: RefundedItem[]; amountTiyns: number } {
    const paid = paidPerLine(order, items);
    const wanted = new Map<string, number>();
    for (const { itemId, quantity } of dto.items ?? []) {
      wanted.set(itemId, (wanted.get(itemId) ?? 0) + quantity);
    }
    const unknown = [...wanted.keys()].filter(
      (id) => !items.some((i) => String(i._id) === id),
    );
    if (unknown.length) {
      throw new BadRequestException('Такого блюда нет в этом счёте');
    }

    const lines: RefundedItem[] = [];
    items.forEach((item, idx) => {
      const done = item.refundedQuantity || 0;
      const left = item.quantity - done;
      const quantity = dto.items?.length
        ? (wanted.get(String(item._id)) ?? 0)
        : left;
      if (quantity <= 0) return;
      if (quantity > left) {
        throw new BadRequestException(
          `«${item.nameSnapshot}»: можно вернуть не больше ${left}`,
        );
      }
      const amountTiyns =
        portionShare(paid[idx], item.quantity, done + quantity) -
        portionShare(paid[idx], item.quantity, done);
      lines.push({
        itemId: item._id,
        nameSnapshot: item.nameSnapshot,
        quantity,
        amountTiyns,
      });
    });
    return {
      lines,
      amountTiyns: lines.reduce((sum, l) => sum + l.amountTiyns, 0),
    };
  }

  /**
   * Which payments the money comes back from. Money returns the way it was paid;
   * when the bill was split and only part is returned, the cashier chooses.
   */
  private async plan(
    order: OrderDocument,
    amountTiyns: number,
    method?: Tender,
  ): Promise<
    Array<{ payment: PaymentDocument; take: Record<Tender, number> }>
  > {
    const payments = await this.paymentModel
      .find({ orderId: order._id })
      .exec();
    payments.sort(
      (a, b) =>
        Number(a.kind === PaymentKind.PREPAY) -
        Number(b.kind === PaymentKind.PREPAY),
    );
    const earlier = await this.refundModel.find({ orderId: order._id }).exec();
    const available = payments.map((payment) => {
      const paid = totalsByMethod([payment]);
      const back = totalsByMethod(
        earlier.filter((r) => String(r.paymentId) === String(payment._id)),
      );
      const left = (m: Tender) =>
        Math.max(0, (paid[m]?.amountTiyns ?? 0) - (back[m]?.amountTiyns ?? 0));
      return {
        payment,
        left: {
          CASH: left(PaymentMethod.CASH),
          CARD: left(PaymentMethod.CARD),
          QR: left(PaymentMethod.QR),
        },
      };
    });
    const total = (m: Tender) =>
      available.reduce((sum, a) => sum + a.left[m], 0);
    const paidBy = TENDERS.filter((m) => total(m) > 0);
    const all = paidBy.reduce((sum, m) => sum + total(m), 0);
    if (amountTiyns > all) {
      throw new BadRequestException(
        `По счёту осталось вернуть ${formatTenge(all)}`,
      );
    }

    let tenders: Tender[] = paidBy;
    if (amountTiyns < all && paidBy.length > 1) {
      if (!method) {
        throw new BadRequestException(
          'Гость платил разными способами. Укажите, как вернуть деньги.',
        );
      }
      if (amountTiyns > total(method)) {
        throw new BadRequestException(
          `${IN_WORDS[method]} можно вернуть не больше ${formatTenge(total(method))}`,
        );
      }
      tenders = [method];
    }

    const plan: Array<{
      payment: PaymentDocument;
      take: Record<Tender, number>;
    }> = [];
    let rest = amountTiyns;
    for (const { payment, left } of available) {
      const take: Record<Tender, number> = { CASH: 0, CARD: 0, QR: 0 };
      for (const m of tenders) {
        take[m] = Math.min(rest, left[m]);
        rest -= take[m];
      }
      if (sumOf(take) > 0) plan.push({ payment, take });
    }
    return plan;
  }

  /** How much can still be returned, and how the guest paid it. */
  async refundable(user: JwtPayload, orderId: string) {
    const order = await this.orderModel
      .findOne(docFilter(user, orderId))
      .exec();
    if (!order) throw new NotFoundException('Заказ не найден');
    const [items, payments, refunds] = await Promise.all([
      this.itemModel
        .find({
          orderId: order._id,
          status: { $ne: OrderItemStatus.CANCELLED },
        })
        .sort({ createdAt: 1 })
        .exec(),
      this.paymentModel.find({ orderId: order._id }).exec(),
      this.refundModel.find({ orderId: order._id }).exec(),
    ]);
    const paid = paidPerLine(order, items);
    const back = totalsByMethod(refunds);
    return {
      orderId: String(order._id),
      totalTiyns: order.totalTiyns,
      refundedTiyns: order.refundedTiyns || 0,
      methods: tenderParts(payments).map((p) => ({
        method: p.method,
        amountTiyns: p.amountTiyns - (back[p.method]?.amountTiyns ?? 0),
      })),
      items: items.map((item, idx) => ({
        itemId: String(item._id),
        name: item.nameSnapshot,
        quantity: item.quantity,
        refundedQuantity: item.refundedQuantity || 0,
        paidTiyns: paid[idx],
      })),
      refunds,
    };
  }
}

function sumOf(take: Record<Tender, number>): number {
  return TENDERS.reduce((sum, m) => sum + take[m], 0);
}

function sumBy(
  rows: Array<{ take: Record<Tender, number> }>,
  method: Tender,
): number {
  return rows.reduce((sum, r) => sum + r.take[method], 0);
}
