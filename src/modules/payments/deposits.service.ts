import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  OrderStatus,
  PaymentKind,
  PaymentMethod,
  Permission,
} from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { hasPermission } from '../../common/role-permissions';
import { restaurantLock } from '../../common/utils/keyed-lock';
import { formatTenge } from '../../common/utils/money';
import { docFilter, toObjectId } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { Order, OrderDocument } from '../orders/order.schemas';
import { SetPrepaidDto } from '../orders/orders.dto';
import { ShiftDocument } from '../shifts/shift.schemas';
import { DrawerService } from './drawer.service';
import { FiscalService } from './fiscal.service';
import {
  Payment,
  PaymentDocument,
  Refund,
  RefundDocument,
} from './payment.schemas';

/**
 * Guest deposits.
 *
 * A deposit is money in the drawer, so it is written like any other money: a
 * payment row when it is taken and a refund row when it is given back, each in
 * the shift it happened in. Rows are never edited, which is what keeps a closed
 * shift closed. `order.prepaidTiyns` is the running balance of those rows.
 */
@Injectable()
export class DepositsService {
  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Refund.name)
    private readonly refundModel: Model<RefundDocument>,
    private readonly drawer: DrawerService,
    private readonly fiscal: FiscalService,
    private readonly events: EventsGateway,
    private readonly audit: AuditService,
  ) {}

  /** Set the deposit to an absolute amount; 0 gives all of it back. */
  async setDeposit(
    user: JwtPayload,
    orderId: string,
    dto: SetPrepaidDto,
  ): Promise<OrderDocument> {
    const found = await this.orderModel
      .findOne(docFilter(user, orderId))
      .exec();
    if (!found) throw new NotFoundException('Заказ не найден');

    const order = await restaurantLock.run(
      String(found.restaurantId),
      async () => {
        const fresh = await this.orderModel.findById(found._id).exec();
        if (!fresh) throw new NotFoundException('Заказ не найден');
        if (
          fresh.status === OrderStatus.PAID ||
          fresh.status === OrderStatus.CANCELLED
        ) {
          throw new BadRequestException('Счёт уже закрыт');
        }
        await this.change(user, fresh, dto);
        return fresh;
      },
    );
    this.fiscal.kick(order.restaurantId);
    return order;
  }

  private async change(
    user: JwtPayload,
    order: OrderDocument,
    dto: SetPrepaidDto,
  ): Promise<void> {
    const next = Math.trunc(dto.amountTiyns);
    const current = Math.trunc(order.prepaidTiyns || 0);
    const method = dto.method ?? order.prepaidMethod ?? PaymentMethod.CASH;
    const methodChanged =
      current > 0 && next > 0 && method !== order.prepaidMethod;

    if (next === current && !methodChanged) {
      if (dto.note !== undefined) {
        order.prepaidNote = dto.note;
        await order.save();
      }
      return;
    }

    const shift = await this.drawer.requireOpenShift(
      order.restaurantId,
      'принять или вернуть предоплату',
    );

    // Any change other than adding money on top takes money back first.
    const giveBack = methodChanged ? current : Math.max(0, current - next);
    if (giveBack > 0) {
      await this.refund(user, order, shift, giveBack, 'Изменение предоплаты');
    }
    const take = methodChanged ? next : Math.max(0, next - current);
    if (take > 0) await this.take(user, order, shift, take, method);

    order.prepaidTiyns = next;
    order.prepaidMethod = next > 0 ? method : null;
    order.prepaidNote = next > 0 ? (dto.note ?? order.prepaidNote) : undefined;
    order.prepaidAt = next > 0 ? new Date() : null;
    order.moneyPending = false;
    await order.save();

    this.events.emitToRestaurant(String(order.restaurantId), 'ORDER_PREPAID', {
      orderId: String(order._id),
      prepaidTiyns: next,
      prepaidMethod: order.prepaidMethod,
    });
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: order.restaurantId,
      userId: user.userId,
      action: 'ORDER_PREPAID',
      entityType: 'Order',
      entityId: String(order._id),
      meta: {
        prepaidTiyns: next,
        prepaidMethod: order.prepaidMethod,
        previousTiyns: current,
        returnedTiyns: giveBack,
        note: dto.note,
      },
    });
  }

  /** The order is being cancelled: hand the whole deposit back. */
  async refundAll(
    user: JwtPayload,
    order: OrderDocument,
    reason: string,
  ): Promise<number> {
    const amount = Math.trunc(order.prepaidTiyns || 0);
    if (amount <= 0) return 0;
    const shift = await this.drawer.requireOpenShift(
      order.restaurantId,
      'вернуть предоплату',
    );
    await this.refund(user, order, shift, amount, reason);
    order.prepaidTiyns = 0;
    order.prepaidMethod = null;
    order.prepaidAt = null;
    order.moneyPending = false;
    return amount;
  }

  /** Two bills become one: the deposit follows the dishes. */
  async moveTo(source: OrderDocument, target: OrderDocument): Promise<void> {
    const amount = Math.trunc(source.prepaidTiyns || 0);
    const filter = { orderId: source._id, kind: PaymentKind.PREPAY };
    await this.markPending(source, target);
    await this.paymentModel
      .updateMany(filter, { $set: { orderId: target._id } })
      .exec();
    await this.refundModel
      .updateMany(filter, { $set: { orderId: target._id } })
      .exec();
    source.moneyPending = false;
    target.moneyPending = false;
    if (amount <= 0) return;
    target.prepaidTiyns = Math.trunc(target.prepaidTiyns || 0) + amount;
    target.prepaidMethod = target.prepaidMethod ?? source.prepaidMethod;
    target.prepaidNote = target.prepaidNote ?? source.prepaidNote;
    target.prepaidAt = target.prepaidAt ?? source.prepaidAt;
    source.prepaidTiyns = 0;
    source.prepaidMethod = null;
    source.prepaidNote = undefined;
    source.prepaidAt = null;
  }

  private async markPending(...orders: OrderDocument[]): Promise<void> {
    await this.orderModel
      .updateMany(
        { _id: { $in: orders.map((o) => o._id) } },
        { $set: { moneyPending: true } },
      )
      .exec();
    // Makes the next save of these documents write the flag back down.
    for (const order of orders) order.moneyPending = true;
  }

  private async take(
    user: JwtPayload,
    order: OrderDocument,
    shift: ShiftDocument,
    amountTiyns: number,
    method: PaymentMethod,
  ): Promise<void> {
    await this.markPending(order);
    const payment = await this.paymentModel.create({
      orderId: order._id,
      organizationId: order.organizationId,
      restaurantId: order.restaurantId,
      shiftId: shift._id,
      kind: PaymentKind.PREPAY,
      method,
      amountTiyns,
      splits: [{ method, amountTiyns }],
      receivedCashTiyns: method === PaymentMethod.CASH ? amountTiyns : null,
      changeTiyns: 0,
      createdBy: toObjectId(user.userId),
      fiscalStatus: await this.fiscal.initialStatus(order.restaurantId, {
        amountTiyns,
        kind: PaymentKind.PREPAY,
      }),
    });
    await this.fiscal.printIfMock(payment);
  }

  /** Newest rows first, each returned the way it was paid. */
  private async refund(
    user: JwtPayload,
    order: OrderDocument,
    shift: ShiftDocument,
    amountTiyns: number,
    reason: string,
  ): Promise<void> {
    if (!hasPermission(user, Permission.PAYMENT_REFUND)) {
      throw new ForbiddenException(
        `На заказе предоплата ${formatTenge(order.prepaidTiyns || 0)}. Уменьшить или вернуть её может сотрудник с правом возврата.`,
      );
    }
    const rows = await this.paymentModel
      .find({ orderId: order._id, kind: PaymentKind.PREPAY })
      .sort({ createdAt: -1 })
      .exec();
    const plan: Array<{ row: PaymentDocument; amount: number }> = [];
    let left = amountTiyns;
    for (const row of rows) {
      const available = row.amountTiyns - (row.refundedTiyns || 0);
      const amount = Math.min(left, available);
      if (amount > 0) plan.push({ row, amount });
      left -= amount;
      if (left <= 0) break;
    }
    if (left > 0) {
      throw new BadRequestException(
        'Предоплата на заказе не совпадает с принятыми деньгами. Проверьте оплаты этого заказа в отчёте.',
      );
    }
    const cash = plan
      .filter((p) => p.row.method === PaymentMethod.CASH)
      .reduce((sum, p) => sum + p.amount, 0);
    await this.drawer.assertEnoughCash(shift, cash);

    await this.markPending(order);
    for (const { row, amount } of plan) {
      const refund = await this.refundModel.create({
        paymentId: row._id,
        receiptPaymentId: row._id,
        orderId: order._id,
        organizationId: order.organizationId,
        restaurantId: order.restaurantId,
        shiftId: shift._id,
        kind: PaymentKind.PREPAY,
        method: row.method,
        splits: [{ method: row.method, amountTiyns: amount }],
        amountTiyns: amount,
        reason,
        createdBy: toObjectId(user.userId),
        fiscalStatus: this.fiscal.refundStatusFor(row),
      });
      row.refundedTiyns = (row.refundedTiyns || 0) + amount;
      row.isRefunded = row.refundedTiyns >= row.amountTiyns;
      await row.save();
      await this.fiscal.printIfMock(refund);
    }
  }
}
