import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  KitchenStatus,
  OPEN_ORDER_STATUSES,
  OrderItemStatus,
  OrderStatus,
  PaymentKind,
  PaymentMethod,
} from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { restaurantLock } from '../../common/utils/keyed-lock';
import { formatTenge } from '../../common/utils/money';
import { totalsByMethod } from '../../common/utils/payments';
import { docFilter, toObjectId } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import {
  KitchenOrder,
  KitchenOrderDocument,
} from '../kitchen/kitchen-order.schema';
import { BillService } from '../orders/bill.service';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
} from '../orders/order.schemas';
import { TableStateService } from '../orders/table-state.service';
import { DrawerService } from './drawer.service';
import { FiscalService } from './fiscal.service';
import {
  FISCAL_STATUS,
  Payment,
  PaymentDocument,
  PaymentSplitPart,
  ReceiptBasis,
  Refund,
  RefundDocument,
} from './payment.schemas';
import { CreatePaymentDto } from './payments.dto';

/** How long the cashier's screen waits for the OFD before moving on. */
const RECEIPT_WAIT_MS = 6000;

@Injectable()
export class PaymentsService implements OnApplicationBootstrap {
  private readonly log = new Logger(PaymentsService.name);

  constructor(
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Refund.name)
    private readonly refundModel: Model<RefundDocument>,
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(KitchenOrder.name)
    private readonly kitchenModel: Model<KitchenOrderDocument>,
    private readonly bill: BillService,
    private readonly tables: TableStateService,
    private readonly drawer: DrawerService,
    private readonly events: EventsGateway,
    private readonly audit: AuditService,
    private readonly fiscal: FiscalService,
  ) {}

  /**
   * A power cut between "money recorded" and "table freed" leaves a paid bill
   * looking open. Finish those on start-up so nobody charges the guest twice.
   */
  async onApplicationBootstrap(): Promise<void> {
    const open = await this.orderModel
      .find({ status: { $in: OPEN_ORDER_STATUSES } })
      .select('_id')
      .exec();
    if (!open.length) return;
    const settled = await this.paymentModel
      .find({
        orderId: { $in: open.map((o) => o._id) },
        kind: PaymentKind.SALE,
      })
      .exec();
    for (const payment of settled) {
      const order = await this.orderModel.findById(payment.orderId).exec();
      if (!order) continue;
      await this.finish(order, payment);
      this.log.warn(`Finished an interrupted payment for ${String(order._id)}`);
    }
  }

  async create(user: JwtPayload, dto: CreatePaymentDto) {
    const found = await this.orderModel
      .findOne(docFilter(user, dto.orderId))
      .exec();
    if (!found) throw new NotFoundException('Заказ не найден');

    const { payment, order } = await restaurantLock.run(
      String(found.restaurantId),
      () => this.settle(user, found, dto),
    );

    // The table is already free; the register answers in its own time. If it is
    // offline the receipt stays in the queue and goes out by itself.
    await this.fiscal.sendSoon(payment, RECEIPT_WAIT_MS);
    return { payment: await this.reload(payment), order };
  }

  private async reload(payment: PaymentDocument): Promise<PaymentDocument> {
    return (await this.paymentModel.findById(payment._id).exec()) ?? payment;
  }

  private async settle(
    user: JwtPayload,
    found: OrderDocument,
    dto: CreatePaymentDto,
  ): Promise<{ payment: PaymentDocument; order: OrderDocument }> {
    const order = await this.orderModel.findById(found._id).exec();
    if (!order) throw new NotFoundException('Заказ не найден');
    if (order.status === OrderStatus.PAID) {
      throw new BadRequestException('Счёт уже оплачен');
    }
    if (order.status === OrderStatus.CANCELLED) {
      throw new BadRequestException('Заказ отменён');
    }

    await this.assertBillIsCurrent(order);

    const total = Math.trunc(order.totalTiyns);
    const prepaid = Math.trunc(order.prepaidTiyns || 0);
    if (prepaid > total) {
      throw new BadRequestException(
        `Предоплата ${formatTenge(prepaid)} больше счёта ${formatTenge(total)}. Сначала верните гостю ${formatTenge(prepaid - total)}: уменьшите предоплату до суммы счёта.`,
      );
    }
    const due = total - prepaid;
    const amount = Math.trunc(dto.amountTiyns);
    // The payment row carries what the check is settled for, never the cash the
    // guest handed over — otherwise the change inflates revenue and the drawer.
    if (amount !== due) {
      throw new ConflictException(
        `К оплате ${formatTenge(due)}, а не ${formatTenge(amount)}. Проверьте сумму: счёт мог измениться.`,
      );
    }
    const splits = this.splitsOf(dto, amount);
    const shift = await this.drawer.requireOpenShift(
      order.restaurantId,
      'принять оплату',
    );

    const cashPart =
      totalsByMethod([{ method: dto.method, amountTiyns: amount, splits }])[
        PaymentMethod.CASH
      ]?.amountTiyns ?? 0;
    const received =
      dto.receivedCashTiyns == null ? null : Math.trunc(dto.receivedCashTiyns);
    if (received != null && received < cashPart) {
      throw new BadRequestException(
        `Гость дал ${formatTenge(received)}, а наличными нужно ${formatTenge(cashPart)}`,
      );
    }

    const payment = await this.paymentModel.create({
      orderId: order._id,
      organizationId: order.organizationId,
      restaurantId: order.restaurantId,
      shiftId: shift._id,
      kind: PaymentKind.SALE,
      method: dto.method,
      amountTiyns: amount,
      splits,
      receivedCashTiyns: received,
      changeTiyns: received == null ? 0 : received - cashPart,
      createdBy: toObjectId(user.userId),
      receiptBasis: await this.receiptBasis(order, splits),
      fiscalStatus: FISCAL_STATUS.NONE,
    });
    payment.fiscalStatus = await this.fiscal.initialStatus(order.restaurantId, {
      kind: PaymentKind.SALE,
      amountTiyns:
        (payment.receiptBasis?.cashTiyns ?? 0) +
        (payment.receiptBasis?.cardTiyns ?? 0),
    });
    await payment.save();

    await this.finish(order, payment);
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: order.restaurantId,
      userId: user.userId,
      action: 'PAYMENT_CREATE',
      entityType: 'Payment',
      entityId: String(payment._id),
      meta: {
        amountTiyns: amount,
        changeTiyns: payment.changeTiyns,
        method: dto.method,
        orderId: String(order._id),
        shiftId: String(shift._id),
      },
    });
    return { payment, order };
  }

  /** Never settle a total that no longer matches the dishes behind it. */
  private async assertBillIsCurrent(order: OrderDocument): Promise<void> {
    const before = order.totalTiyns;
    await this.bill.recalc(order);
    if (order.totalTiyns !== before) {
      this.events.emitToRestaurant(
        String(order.restaurantId),
        'ORDER_UPDATED',
        { orderId: String(order._id), order },
      );
      throw new ConflictException(
        `Счёт обновился: было ${formatTenge(before)}, стало ${formatTenge(order.totalTiyns)}. Проверьте сумму и проведите оплату ещё раз.`,
      );
    }
  }

  private splitsOf(dto: CreatePaymentDto, amount: number): PaymentSplitPart[] {
    if (dto.method !== PaymentMethod.SPLIT) {
      return [{ method: dto.method, amountTiyns: amount }];
    }
    const splits = (dto.splits ?? [])
      .map((s) => ({
        method: s.method,
        amountTiyns: Math.trunc(s.amountTiyns),
      }))
      .filter((s) => s.amountTiyns > 0);
    if (!splits.length) {
      throw new BadRequestException(
        'Укажите, сколько наличными и сколько картой',
      );
    }
    const sum = splits.reduce((s, p) => s + p.amountTiyns, 0);
    if (sum !== amount) {
      throw new BadRequestException(
        `Части оплаты дают ${formatTenge(sum)}, а нужно ${formatTenge(amount)}`,
      );
    }
    return splits;
  }

  /**
   * What the final receipt covers: this payment, plus deposits that never had a
   * receipt of their own. Deposits that did are credited as an advance.
   */
  private async receiptBasis(
    order: OrderDocument,
    splits: PaymentSplitPart[],
  ): Promise<ReceiptBasis> {
    const deposits = await this.paymentModel
      .find({ orderId: order._id, kind: PaymentKind.PREPAY })
      .exec();
    const tenders = totalsByMethod([
      { method: PaymentMethod.SPLIT, amountTiyns: 0, splits },
    ]);
    const basis: ReceiptBasis = {
      cashTiyns: tenders[PaymentMethod.CASH]?.amountTiyns ?? 0,
      cardTiyns: tenders[PaymentMethod.CARD]?.amountTiyns ?? 0,
      advanceTiyns: 0,
    };
    for (const d of deposits) {
      const net = d.amountTiyns - (d.refundedTiyns || 0);
      if (this.fiscal.hasOwnReceipt(d)) basis.advanceTiyns += net;
      else if (d.method === PaymentMethod.CARD) basis.cardTiyns += net;
      else basis.cashTiyns += net;
    }
    return basis;
  }

  /** Close the order the payment belongs to. Repeating it changes nothing. */
  private async finish(
    order: OrderDocument,
    payment: PaymentDocument,
  ): Promise<void> {
    order.status = OrderStatus.PAID;
    order.paidAt = order.paidAt ?? new Date();
    order.shiftId = payment.shiftId;
    await order.save();

    // Food that was ready has left the pass by now. Anything still cooking
    // stays on the kitchen screen: a guest may pay before the meal arrives.
    await this.kitchenModel
      .updateMany(
        { orderId: order._id, status: KitchenStatus.READY },
        { $set: { status: KitchenStatus.SERVED, servedAt: new Date() } },
      )
      .exec();
    await this.itemModel
      .updateMany(
        { orderId: order._id, status: OrderItemStatus.READY },
        { $set: { status: OrderItemStatus.SERVED } },
      )
      .exec();

    await this.tables.release(order.tableId, order._id);
    const rid = String(order.restaurantId);
    this.events.emitToRestaurant(rid, 'PAYMENT_CREATED', {
      payment,
      orderId: String(order._id),
    });
    this.events.emitToRestaurant(rid, 'ORDER_PAID', {
      orderId: String(order._id),
    });
    this.events.emitToKitchen(rid, 'KITCHEN_ORDER_UPDATED', {
      orderId: String(order._id),
    });
  }
}
