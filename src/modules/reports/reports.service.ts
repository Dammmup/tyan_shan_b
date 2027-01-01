import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  OPEN_ORDER_STATUSES,
  OrderItemStatus,
  OrderStatus,
  PaymentKind,
} from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { roundToTenge } from '../../common/utils/money';
import { docFilter, tenantFilter, toObjectId } from '../../common/utils/tenant';
import {
  allocateProportionally,
  MethodTotal,
  totalsByMethod,
} from '../../common/utils/payments';
import { orderNumber } from '../../common/utils/ticket';
import {
  localDay,
  nextDay,
  safeTimeZone,
  startOfDay,
} from '../../common/utils/time';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
} from '../orders/order.schemas';
import { DrawerService } from '../payments/drawer.service';
import {
  Payment,
  PaymentDocument,
  Refund,
  RefundDocument,
} from '../payments/payment.schemas';
import {
  Restaurant,
  RestaurantDocument,
} from '../restaurants/restaurant.schema';
import { Shift, ShiftDocument } from '../shifts/shift.schemas';
import { Table, TableDocument } from '../halls/hall-table.schema';
import { User, UserDocument } from '../users/user.schema';

/** Query shape every report accepts: a single day, a range, or one shift. */
export interface ReportScopeQuery {
  restaurantId?: string;
  date?: string;
  dateFrom?: string;
  dateTo?: string;
  shiftId?: string;
  /** How many closed checks to list; the totals always cover all of them. */
  limit?: string;
}

const LIST_LIMIT = 100;
const LIST_MAX = 1000;

/**
 * Every report reads the same three numbers off an order — subtotal, discount,
 * service — and derives revenue as `total`. Nothing sums line totals directly,
 * so the per-product, per-waiter and payment reports always reconcile.
 */
export interface RevenueSummary {
  ordersCount: number;
  guestsCount: number;
  subtotalTiyns: number;
  discountTiyns: number;
  serviceChargeTiyns: number;
  /** Checks closed in this period, as they were closed. */
  revenueTiyns: number;
  /** Given back in this period on paid checks, whenever those were closed. */
  refundsTiyns: number;
  netRevenueTiyns: number;
  averageCheckTiyns: number;
  prepaidTiyns: number;
  paymentsTiyns: number;
  changeTiyns: number;
  /** revenue − payments. Anything other than 0 means the data is inconsistent. */
  reconciliationDeltaTiyns: number;
}

/** Payments of some checks, and deposits returned before those were paid. */
type Money = { payments: PaymentDocument[]; depositReturns: RefundDocument[] };

type Scope = {
  tenant: { organizationId: Types.ObjectId; restaurantId: Types.ObjectId };
  timezone: string;
  mode: 'shift' | 'range';
  shift: ShiftDocument | null;
  start: Date;
  end: Date;
  dateFrom: string | null;
  dateTo: string | null;
};

@Injectable()
export class ReportsService {
  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Refund.name)
    private readonly refundModel: Model<RefundDocument>,
    @InjectModel(Shift.name) private readonly shiftModel: Model<ShiftDocument>,
    @InjectModel(Restaurant.name)
    private readonly restaurantModel: Model<RestaurantDocument>,
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly drawer: DrawerService,
  ) {}

  private async timezoneFor(restaurantId: Types.ObjectId): Promise<string> {
    const restaurant = await this.restaurantModel
      .findById(restaurantId)
      .select('timezone')
      .lean()
      .exec();
    return safeTimeZone(restaurant?.timezone);
  }

  /**
   * Resolve a request into a concrete window.
   *
   * A shift is the precise scope: it survives a service that runs past midnight,
   * which a calendar day does not. When only a date is given we fall back to the
   * restaurant's local day.
   */
  private async resolveScope(
    user: JwtPayload,
    q: ReportScopeQuery,
  ): Promise<Scope> {
    const tenant = tenantFilter(user, q.restaurantId);
    const timezone = await this.timezoneFor(tenant.restaurantId);

    if (q.shiftId) {
      const shift = await this.shiftModel
        .findOne({ _id: toObjectId(q.shiftId, 'shiftId'), ...tenant })
        .exec();
      if (!shift) throw new NotFoundException('Смена не найдена');
      return {
        tenant,
        timezone,
        mode: 'shift',
        shift,
        start: shift.openedAt,
        end: shift.closedAt ?? new Date(),
        dateFrom: null,
        dateTo: null,
      };
    }

    const isDay = (v?: string) => Boolean(v && /^\d{4}-\d{2}-\d{2}$/.test(v));
    const today = localDay(new Date(), timezone);

    const from = isDay(q.dateFrom)
      ? String(q.dateFrom)
      : isDay(q.date)
        ? String(q.date)
        : today;
    const last = isDay(q.dateTo) ? String(q.dateTo) : from;
    const to = last < from ? from : last;

    return {
      tenant,
      timezone,
      mode: 'range',
      shift: null,
      start: startOfDay(from, timezone),
      end: new Date(startOfDay(nextDay(to), timezone).getTime() - 1),
      dateFrom: from,
      dateTo: to,
    };
  }

  /** Filter selecting the paid orders that belong to a scope. */
  private paidOrderFilter(scope: Scope): Record<string, unknown> {
    if (scope.mode === 'shift' && scope.shift) {
      return {
        ...scope.tenant,
        shiftId: scope.shift._id,
        status: OrderStatus.PAID,
      };
    }
    return {
      ...scope.tenant,
      status: OrderStatus.PAID,
      $or: [
        { paidAt: { $gte: scope.start, $lte: scope.end } },
        // Orders closed before paidAt existed.
        { paidAt: null, updatedAt: { $gte: scope.start, $lte: scope.end } },
      ],
    };
  }

  private paidOrders(scope: Scope): Promise<OrderDocument[]> {
    return this.orderModel
      .find(this.paidOrderFilter(scope))
      .sort({ paidAt: -1, updatedAt: -1 })
      .exec();
  }

  /**
   * Money behind a set of closed checks, deposits included.
   *
   * It is selected by order, not by its own timestamp, so a deposit taken
   * yesterday is reported on the day its check actually closed. For "what is in
   * the drawer right now" use the shift report, which scopes by shiftId.
   */
  private async moneyFor(orders: OrderDocument[]): Promise<Money> {
    const orderId = { $in: orders.map((o) => o._id) };
    const [payments, depositReturns] = await Promise.all([
      this.paymentModel.find({ orderId }).exec(),
      this.refundModel.find({ orderId, afterSale: { $ne: true } }).exec(),
    ]);
    return { payments, depositReturns };
  }

  /** Paid checks given back within the scope, by the moment of the refund. */
  private refundsIn(scope: Scope): Promise<RefundDocument[]> {
    return this.refundModel
      .find({
        ...scope.tenant,
        afterSale: true,
        ...(scope.shift
          ? { shiftId: scope.shift._id }
          : { createdAt: { $gte: scope.start, $lte: scope.end } }),
      })
      .exec();
  }

  private summarise(
    orders: OrderDocument[],
    { payments, depositReturns }: Money,
    refunds: RefundDocument[],
  ): RevenueSummary {
    const sum = <T>(rows: T[], value: (row: T) => number | undefined) =>
      rows.reduce((s, row) => s + (value(row) || 0), 0);
    const returned = sum(depositReturns, (r) => r.amountTiyns);
    const deposits = payments.filter((p) => p.kind === PaymentKind.PREPAY);
    const revenueTiyns = sum(orders, (o) => o.totalTiyns);
    const refundsTiyns = sum(refunds, (r) => r.amountTiyns);
    const paymentsTiyns = sum(payments, (p) => p.amountTiyns) - returned;

    return {
      ordersCount: orders.length,
      guestsCount: sum(orders, (o) => o.guests),
      subtotalTiyns: sum(orders, (o) => o.subtotalTiyns),
      discountTiyns: sum(orders, (o) => o.discountTiyns),
      serviceChargeTiyns: sum(orders, (o) => o.serviceChargeTiyns),
      revenueTiyns,
      refundsTiyns,
      netRevenueTiyns: revenueTiyns - refundsTiyns,
      averageCheckTiyns: average(revenueTiyns, orders.length),
      prepaidTiyns: sum(deposits, (p) => p.amountTiyns) - returned,
      paymentsTiyns,
      changeTiyns: sum(payments, (p) => p.changeTiyns),
      reconciliationDeltaTiyns: revenueTiyns - paymentsTiyns,
    };
  }

  async dashboardToday(user: JwtPayload, q: ReportScopeQuery = {}) {
    const scope = await this.resolveScope(user, q);
    const orders = await this.paidOrders(scope);
    const [money, refunds, openOrders, stuck] = await Promise.all([
      this.moneyFor(orders),
      this.refundsIn(scope),
      this.orderModel
        .find({ ...scope.tenant, status: { $in: OPEN_ORDER_STATUSES } })
        .sort({ createdAt: -1 })
        .exec(),
      // Cancelled orders whose deposit never went back to the guest.
      this.orderModel
        .find({
          ...scope.tenant,
          status: OrderStatus.CANCELLED,
          prepaidTiyns: { $gt: 0 },
        })
        .select('prepaidTiyns')
        .exec(),
    ]);
    const { payments } = money;
    const summary = this.summarise(orders, money, refunds);
    const limit = Math.min(
      Math.max(1, Math.trunc(Number(q.limit)) || LIST_LIMIT),
      LIST_MAX,
    );

    const tableIds = [
      ...new Set(
        [...orders, ...openOrders]
          .map((o) => String(o.tableId))
          .filter(Boolean),
      ),
    ];
    const waiterIds = [
      ...new Set(
        [...orders, ...openOrders]
          .map((o) => String(o.waiterId))
          .filter(Boolean),
      ),
    ];
    const [tables, waiters] = await Promise.all([
      this.tableModel
        .find({ _id: { $in: tableIds } })
        .select('name')
        .exec(),
      this.userModel
        .find({ _id: { $in: waiterIds } })
        .select('name')
        .exec(),
    ]);
    const tableName = new Map(tables.map((t) => [String(t._id), t.name]));
    const waiterName = new Map(waiters.map((w) => [String(w._id), w.name]));

    const paymentsByOrder = new Map<string, PaymentDocument[]>();
    for (const p of payments) {
      const key = String(p.orderId);
      paymentsByOrder.set(key, [...(paymentsByOrder.get(key) ?? []), p]);
    }

    const mapOrder = (o: OrderDocument) => ({
      _id: String(o._id),
      status: o.status,
      subtotalTiyns: o.subtotalTiyns || 0,
      discountTiyns: o.discountTiyns || 0,
      serviceChargeTiyns: o.serviceChargeTiyns || 0,
      totalTiyns: o.totalTiyns,
      refundedTiyns: o.refundedTiyns || 0,
      prepaidTiyns: o.prepaidTiyns || 0,
      guests: o.guests || 0,
      tableId: String(o.tableId),
      tableName: tableName.get(String(o.tableId)) || undefined,
      waiterId: String(o.waiterId),
      waiterName: waiterName.get(String(o.waiterId)) || undefined,
      createdAt: (o as unknown as { createdAt?: Date }).createdAt,
      paidAt:
        o.paidAt || (o as unknown as { updatedAt?: Date }).updatedAt || null,
      precheckPrintedAt: o.precheckPrintedAt || null,
      methods: Object.keys(
        totalsByMethod(paymentsByOrder.get(String(o._id)) ?? []),
      ),
      number: orderNumber(o._id),
    });

    return {
      scope: {
        mode: scope.mode,
        timezone: scope.timezone,
        dateFrom: scope.dateFrom,
        dateTo: scope.dateTo,
        shiftId: scope.shift ? String(scope.shift._id) : null,
      },
      summary,
      ordersTotal: orders.length + openOrders.length,
      ordersPaid: orders.length,
      ordersOpen: openOrders.length,
      openTotalTiyns: openOrders.reduce((s, o) => s + (o.totalTiyns || 0), 0),
      unreturnedDepositsTiyns: stuck.reduce((s, o) => s + o.prepaidTiyns, 0),
      // Legacy field names, kept so existing screens keep working.
      revenueTiyns: summary.revenueTiyns,
      revenueTodayTiyns: summary.revenueTiyns,
      ordersCount: summary.ordersCount,
      guestsCount: summary.guestsCount,
      averageCheckTiyns: summary.averageCheckTiyns,
      avgCheckTiyns: summary.averageCheckTiyns,
      paidOrders: orders.slice(0, limit).map(mapOrder),
      openOrders: openOrders.map(mapOrder),
    };
  }

  async byWaiters(user: JwtPayload, q: ReportScopeQuery = {}) {
    const scope = await this.resolveScope(user, q);
    const orders = await this.paidOrders(scope);

    const empty = {
      orders: 0,
      guests: 0,
      revenueTiyns: 0,
      discountTiyns: 0,
      refundsTiyns: 0,
    };
    const acc = new Map<string, typeof empty>();
    for (const o of orders) {
      const key = String(o.waiterId);
      const row = acc.get(key) ?? { ...empty };
      row.orders += 1;
      row.guests += o.guests || 0;
      row.revenueTiyns += o.totalTiyns || 0;
      row.discountTiyns += o.discountTiyns || 0;
      acc.set(key, row);
    }

    const refunds = await this.refundsIn(scope);
    const refunded = await this.orderModel
      .find({ _id: { $in: refunds.map((r) => r.orderId) } })
      .select('waiterId')
      .exec();
    const waiterOf = new Map(
      refunded.map((o) => [String(o._id), String(o.waiterId)]),
    );
    for (const r of refunds) {
      const key = waiterOf.get(String(r.orderId)) ?? '';
      const row = acc.get(key) ?? { ...empty };
      row.refundsTiyns += r.amountTiyns;
      acc.set(key, row);
    }

    const waiters = await this.userModel
      .find({ _id: { $in: [...acc.keys()].filter(Boolean) } })
      .select('name')
      .exec();
    const nameById = new Map(waiters.map((w) => [String(w._id), w.name]));

    const rows = [...acc.entries()]
      .map(([id, row]) => ({
        ...row,
        waiterId: id,
        _id: nameById.get(id) || '—',
        netTiyns: row.revenueTiyns - row.refundsTiyns,
        averageCheckTiyns: average(row.revenueTiyns, row.orders),
      }))
      .sort((a, b) => b.revenueTiyns - a.revenueTiyns);

    const total = this.totalRow(rows);
    // An average of averages means nothing: work it out from the sums.
    total.averageCheckTiyns = average(total.revenueTiyns, total.orders);
    return { rows, total, scope: this.scopeInfo(scope) };
  }

  /**
   * Per-dish revenue. The order-level discount and service charge are spread
   * across lines in proportion to their value, so the net column adds up to the
   * same revenue the dashboard shows.
   */
  async byProducts(user: JwtPayload, q: ReportScopeQuery = {}) {
    const scope = await this.resolveScope(user, q);
    const [orders, refunds] = await Promise.all([
      this.paidOrders(scope),
      this.refundsIn(scope),
    ]);
    const items = await this.itemModel
      .find({
        orderId: { $in: orders.map((o) => o._id) },
        status: { $ne: OrderItemStatus.CANCELLED },
      })
      .exec();

    const itemsByOrder = new Map<string, OrderItemDocument[]>();
    for (const i of items) {
      const key = String(i.orderId);
      itemsByOrder.set(key, [...(itemsByOrder.get(key) ?? []), i]);
    }

    type ProductRow = {
      productId: string;
      name: string;
      qty: number;
      grossTiyns: number;
      discountTiyns: number;
      serviceTiyns: number;
      refundedQty: number;
      refundsTiyns: number;
      netTiyns: number;
    };
    const acc = new Map<string, ProductRow>();
    const rowFor = (productId: string, name: string): ProductRow => {
      const key = `${productId}|${name}`;
      const known = acc.get(key);
      if (known) return known;
      const row: ProductRow = {
        productId,
        name,
        qty: 0,
        grossTiyns: 0,
        discountTiyns: 0,
        serviceTiyns: 0,
        refundedQty: 0,
        refundsTiyns: 0,
        netTiyns: 0,
      };
      acc.set(key, row);
      return row;
    };

    for (const order of orders) {
      const lines = itemsByOrder.get(String(order._id)) ?? [];
      if (!lines.length) continue;
      const weights = lines.map((l) => Math.trunc(l.lineTotalTiyns) || 0);
      const discountShares = allocateProportionally(
        order.discountTiyns || 0,
        weights,
      );
      const serviceShares = allocateProportionally(
        order.serviceChargeTiyns || 0,
        weights,
      );

      lines.forEach((line, idx) => {
        const row = rowFor(String(line.productId), line.nameSnapshot);
        const gross = weights[idx] || 0;
        const disc = discountShares[idx] || 0;
        const svc = serviceShares[idx] || 0;
        row.qty += line.quantity;
        row.grossTiyns += gross;
        row.discountTiyns += disc;
        row.serviceTiyns += svc;
        row.netTiyns += gross - disc + svc;
      });
    }

    const back = refunds.flatMap((r) => r.items);
    const backItems = await this.itemModel
      .find({ _id: { $in: back.map((i) => i.itemId) } })
      .select('productId')
      .exec();
    const productOf = new Map(
      backItems.map((i) => [String(i._id), String(i.productId)]),
    );
    for (const i of back) {
      const row = rowFor(productOf.get(String(i.itemId)) ?? '', i.nameSnapshot);
      row.refundedQty += i.quantity;
      row.refundsTiyns += i.amountTiyns;
      row.netTiyns -= i.amountTiyns;
    }

    const rows = [...acc.values()]
      .map((r) => ({
        ...r,
        // Kept for older clients that read revenueTiyns.
        revenueTiyns: r.netTiyns,
        _id: { productId: r.productId, name: r.name },
      }))
      .sort((a, b) => b.netTiyns - a.netTiyns);

    return { rows, total: this.totalRow(rows), scope: this.scopeInfo(scope) };
  }

  /** Revenue split by the tender actually used; SPLIT rows are broken apart. */
  async byPaymentMethods(user: JwtPayload, q: ReportScopeQuery = {}) {
    const scope = await this.resolveScope(user, q);
    const orders = await this.paidOrders(scope);
    const [money, refunds] = await Promise.all([
      this.moneyFor(orders),
      this.refundsIn(scope),
    ]);
    const all = totalsByMethod(money.payments);
    const deposits = totalsByMethod(
      money.payments.filter((p) => p.kind === PaymentKind.PREPAY),
    );
    const returned = totalsByMethod(money.depositReturns);
    const back = totalsByMethod(refunds);
    const of = (totals: Record<string, MethodTotal>, method: string) =>
      totals[method]?.amountTiyns ?? 0;

    const rows = [...new Set([...Object.keys(all), ...Object.keys(back)])]
      .map((method) => {
        const amountTiyns = of(all, method) - of(returned, method);
        const refundsTiyns = of(back, method);
        return {
          _id: method,
          method,
          count: all[method]?.count ?? 0,
          amountTiyns,
          prepaidTiyns: of(deposits, method) - of(returned, method),
          refundsTiyns,
          netTiyns: amountTiyns - refundsTiyns,
          revenueTiyns: amountTiyns,
        };
      })
      .sort((a, b) => b.amountTiyns - a.amountTiyns);

    return {
      rows,
      total: this.totalRow(rows),
      summary: this.summarise(orders, money, refunds),
      scope: this.scopeInfo(scope),
    };
  }

  /** Voided lines and cancelled checks — the control report against abuse. */
  async cancellations(user: JwtPayload, q: ReportScopeQuery = {}) {
    const scope = await this.resolveScope(user, q);
    const window = { $gte: scope.start, $lte: scope.end };

    const [items, orders] = await Promise.all([
      this.itemModel
        .find({ ...scope.tenant, cancelledAt: window })
        .sort({ cancelledAt: -1 })
        .exec(),
      this.orderModel
        .find({
          ...scope.tenant,
          status: OrderStatus.CANCELLED,
          cancelledAt: window,
          // Joined to another table's bill: nothing was voided.
          mergedIntoOrderId: null,
        })
        .sort({ cancelledAt: -1 })
        .exec(),
    ]);

    const userIds = [
      ...new Set(
        [
          ...items.map((i) => String(i.cancelledBy)),
          ...orders.map((o) => String(o.cancelledBy)),
        ].filter((v) => v && v !== 'null' && v !== 'undefined'),
      ),
    ];
    const tableIds = [...new Set(orders.map((o) => String(o.tableId)))];
    const [users, tables] = await Promise.all([
      this.userModel
        .find({ _id: { $in: userIds } })
        .select('name')
        .exec(),
      this.tableModel
        .find({ _id: { $in: tableIds } })
        .select('name')
        .exec(),
    ]);
    const userName = new Map(users.map((u) => [String(u._id), u.name]));
    const tableName = new Map(tables.map((t) => [String(t._id), t.name]));

    // A line voided after it went to the kitchen is the one worth looking at.
    const afterSend = (status?: string | null) =>
      Boolean(status && (status as OrderItemStatus) !== OrderItemStatus.NEW);

    const byUser = new Map<
      string,
      { name: string; items: number; amountTiyns: number; afterSend: number }
    >();
    for (const i of items) {
      const key = String(i.cancelledBy);
      const row = byUser.get(key) ?? {
        name: userName.get(key) || '—',
        items: 0,
        amountTiyns: 0,
        afterSend: 0,
      };
      row.items += 1;
      row.amountTiyns += i.lineTotalTiyns || 0;
      if (afterSend(i.cancelledFromStatus)) row.afterSend += 1;
      byUser.set(key, row);
    }

    return {
      scope: this.scopeInfo(scope),
      summary: {
        itemsCancelled: items.length,
        itemsAmountTiyns: items.reduce(
          (s, i) => s + (i.lineTotalTiyns || 0),
          0,
        ),
        itemsAfterSend: items.filter((i) => afterSend(i.cancelledFromStatus))
          .length,
        ordersCancelled: orders.length,
        ordersAmountTiyns: orders.reduce(
          (s, o) => s + (o.cancelledTotalTiyns ?? o.totalTiyns ?? 0),
          0,
        ),
      },
      byUser: [...byUser.entries()]
        .map(([userId, row]) => ({ userId, ...row }))
        .sort((a, b) => b.amountTiyns - a.amountTiyns),
      items: items.map((i) => ({
        _id: String(i._id),
        orderId: String(i.orderId),
        name: i.nameSnapshot,
        quantity: i.quantity,
        lineTotalTiyns: i.lineTotalTiyns,
        fromStatus: i.cancelledFromStatus,
        cancelledAt: i.cancelledAt,
        cancelledBy: userName.get(String(i.cancelledBy)) || '—',
      })),
      orders: orders.map((o) => ({
        _id: String(o._id),
        number: orderNumber(o._id),
        tableName: tableName.get(String(o.tableId)) || '—',
        totalTiyns: o.cancelledTotalTiyns ?? o.totalTiyns ?? 0,
        cancelledAt: o.cancelledAt,
        cancelledBy: userName.get(String(o.cancelledBy)) || '—',
        precheckPrinted: Boolean(o.precheckPrintedAt),
      })),
    };
  }

  /**
   * One shift from two sides: what was sold, and what moved through the drawer.
   * The second is scoped by shiftId, so it matches what was counted at close.
   */
  async shiftReport(user: JwtPayload, shiftId: string) {
    const shift = await this.shiftModel
      .findOne(docFilter(user, shiftId))
      .exec();
    if (!shift) throw new NotFoundException('Смена не найдена');

    const [payments, refunds, orders, drawer] = await Promise.all([
      this.paymentModel.find({ shiftId: shift._id }).exec(),
      this.refundModel.find({ shiftId: shift._id }).exec(),
      this.orderModel.find({ shiftId: shift._id }).exec(),
      this.drawer.state(shift),
    ]);
    const paid = orders.filter((o) => o.status === OrderStatus.PAID);
    const cancelled = orders.filter(
      (o) => o.status === OrderStatus.CANCELLED && !o.mergedIntoOrderId,
    );
    const summary = this.summarise(
      paid,
      await this.moneyFor(paid),
      refunds.filter((r) => r.afterSale),
    );
    const total = (rows: Array<{ amountTiyns: number }>) =>
      rows.reduce((s, r) => s + r.amountTiyns, 0);

    return {
      shift,
      summary,
      drawer,
      byMethod: totalsByMethod(payments),
      refundsByMethod: totalsByMethod(refunds),
      paymentsCount: payments.length,
      paymentsTotalTiyns: total(payments),
      refundsTotalTiyns: total(refunds),
      prepaidTotalTiyns: total(
        payments.filter((p) => p.kind === PaymentKind.PREPAY),
      ),
      changeTotalTiyns: payments.reduce((s, p) => s + (p.changeTiyns || 0), 0),
      ordersCount: orders.length,
      paidOrders: paid.length,
      openOrders: orders.filter((o) => OPEN_ORDER_STATUSES.includes(o.status))
        .length,
      cancelledOrders: cancelled.length,
      cancelledTotalTiyns: cancelled.reduce(
        (s, o) => s + (o.cancelledTotalTiyns ?? o.totalTiyns ?? 0),
        0,
      ),
      openingCashTiyns: shift.openingCashTiyns,
      // Until the shift is closed, this is what should be in the drawer now.
      expectedCashTiyns: shift.expectedCashTiyns ?? drawer.expectedTiyns,
      actualCashTiyns: shift.actualCashTiyns,
      discrepancyTiyns: shift.discrepancyTiyns,
    };
  }

  private scopeInfo(scope: Scope) {
    return {
      mode: scope.mode,
      timezone: scope.timezone,
      dateFrom: scope.dateFrom,
      dateTo: scope.dateTo,
      shiftId: scope.shift ? String(scope.shift._id) : null,
    };
  }

  /** Sum every numeric column of a report so the UI can show a totals row. */
  private totalRow(
    rows: Array<Record<string, unknown>>,
  ): Record<string, number> {
    const out: Record<string, number> = {};
    for (const row of rows) {
      for (const [key, value] of Object.entries(row)) {
        if (typeof value !== 'number') continue;
        out[key] = (out[key] ?? 0) + value;
      }
    }
    return out;
  }
}

/** In whole tenge: a figure to read, nobody pays it. */
function average(totalTiyns = 0, count = 0): number {
  return count ? roundToTenge(totalTiyns / count) : 0;
}
