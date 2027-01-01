import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { OrderItemStatus, OrderStatus, PaymentKind } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { tenantFilter, toObjectId } from '../../common/utils/tenant';
import {
  allocateProportionally,
  totalsByMethod,
} from '../../common/utils/payments';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
} from '../orders/order.schemas';
import { Payment, PaymentDocument } from '../payments/payment.schemas';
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
}

const OPEN_STATUSES = [
  OrderStatus.OPEN,
  OrderStatus.IN_PROGRESS,
  OrderStatus.READY,
  OrderStatus.SERVED,
];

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
  revenueTiyns: number;
  averageCheckTiyns: number;
  prepaidTiyns: number;
  paymentsTiyns: number;
  changeTiyns: number;
  /** revenue − payments. Anything other than 0 means the data is inconsistent. */
  reconciliationDeltaTiyns: number;
}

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
    @InjectModel(Shift.name) private readonly shiftModel: Model<ShiftDocument>,
    @InjectModel(Restaurant.name)
    private readonly restaurantModel: Model<RestaurantDocument>,
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
  ) {}

  private async timezoneFor(restaurantId: unknown): Promise<string> {
    if (!restaurantId) return 'Asia/Almaty';
    const r = await this.restaurantModel
      .findById(restaurantId)
      .select('timezone')
      .lean()
      .exec();
    return r?.timezone || 'Asia/Almaty';
  }

  /** Start of a local calendar day, expressed as a UTC instant. */
  private dayStartUtc(day: string, tz: string): Date {
    const probe = new Date(day + 'T12:00:00.000Z');
    const localHour = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hour: 'numeric',
        hour12: false,
        hourCycle: 'h23',
      }).format(probe),
    );
    let offsetHours = localHour - probe.getUTCHours();
    if (offsetHours > 14) offsetHours -= 24;
    if (offsetHours < -14) offsetHours += 24;

    const start = new Date(day + 'T00:00:00.000Z');
    start.setUTCHours(start.getUTCHours() - offsetHours);
    return start;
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
      if (shift) {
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
    }

    const isDay = (v?: string) => Boolean(v && /^\d{4}-\d{2}-\d{2}$/.test(v));
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    const from = isDay(q.dateFrom)
      ? String(q.dateFrom)
      : isDay(q.date)
        ? String(q.date)
        : today;
    const to = isDay(q.dateTo) ? String(q.dateTo) : from;

    return {
      tenant,
      timezone,
      mode: 'range',
      shift: null,
      start: this.dayStartUtc(from, timezone),
      end: new Date(
        this.dayStartUtc(to, timezone).getTime() + 24 * 60 * 60 * 1000 - 1,
      ),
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
   * Payments backing a set of closed checks, deposits included.
   *
   * They are selected by order, not by their own timestamp, so a deposit taken
   * yesterday is reported on the day its check actually closed. For "what is in
   * the drawer right now" use the shift report, which scopes by shiftId.
   */
  private async paymentsForOrders(
    orderIds: Types.ObjectId[],
  ): Promise<PaymentDocument[]> {
    if (!orderIds.length) return [];
    return this.paymentModel.find({ orderId: { $in: orderIds } }).exec();
  }

  private summarise(
    orders: OrderDocument[],
    payments: PaymentDocument[],
  ): RevenueSummary {
    const subtotalTiyns = orders.reduce(
      (s, o) => s + (o.subtotalTiyns || 0),
      0,
    );
    const discountTiyns = orders.reduce(
      (s, o) => s + (o.discountTiyns || 0),
      0,
    );
    const serviceChargeTiyns = orders.reduce(
      (s, o) => s + (o.serviceChargeTiyns || 0),
      0,
    );
    const revenueTiyns = orders.reduce((s, o) => s + (o.totalTiyns || 0), 0);
    const guestsCount = orders.reduce((s, o) => s + (o.guests || 0), 0);
    const prepaidTiyns = payments
      .filter((p) => p.kind === PaymentKind.PREPAY)
      .reduce((s, p) => s + (p.amountTiyns || 0), 0);
    const paymentsTiyns = payments.reduce(
      (s, p) => s + (p.amountTiyns || 0),
      0,
    );
    const changeTiyns = payments.reduce((s, p) => s + (p.changeTiyns || 0), 0);

    return {
      ordersCount: orders.length,
      guestsCount,
      subtotalTiyns,
      discountTiyns,
      serviceChargeTiyns,
      revenueTiyns,
      averageCheckTiyns: orders.length
        ? Math.trunc(revenueTiyns / orders.length)
        : 0,
      prepaidTiyns,
      paymentsTiyns,
      changeTiyns,
      reconciliationDeltaTiyns: revenueTiyns - paymentsTiyns,
    };
  }

  async dashboardToday(user: JwtPayload, q: ReportScopeQuery = {}) {
    const scope = await this.resolveScope(user, q);
    const orders = await this.paidOrders(scope);
    const payments = await this.paymentsForOrders(
      orders.map((o) => o._id as Types.ObjectId),
    );
    const summary = this.summarise(orders, payments);

    const openOrders = await this.orderModel
      .find({ ...scope.tenant, status: { $in: OPEN_STATUSES } })
      .sort({ createdAt: -1 })
      .exec();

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
      number: String(o._id).slice(-4).toUpperCase(),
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
      // Legacy field names, kept so existing screens keep working.
      revenueTiyns: summary.revenueTiyns,
      revenueTodayTiyns: summary.revenueTiyns,
      ordersCount: summary.ordersCount,
      guestsCount: summary.guestsCount,
      averageCheckTiyns: summary.averageCheckTiyns,
      avgCheckTiyns: summary.averageCheckTiyns,
      paidOrders: orders.map(mapOrder),
      openOrders: openOrders.map(mapOrder),
    };
  }

  async byWaiters(user: JwtPayload, q: ReportScopeQuery = {}) {
    const scope = await this.resolveScope(user, q);
    const orders = await this.paidOrders(scope);

    const acc = new Map<
      string,
      {
        orders: number;
        guests: number;
        revenueTiyns: number;
        discountTiyns: number;
      }
    >();
    for (const o of orders) {
      const key = String(o.waiterId);
      const row = acc.get(key) ?? {
        orders: 0,
        guests: 0,
        revenueTiyns: 0,
        discountTiyns: 0,
      };
      row.orders += 1;
      row.guests += o.guests || 0;
      row.revenueTiyns += o.totalTiyns || 0;
      row.discountTiyns += o.discountTiyns || 0;
      acc.set(key, row);
    }

    const waiters = await this.userModel
      .find({ _id: { $in: [...acc.keys()] } })
      .select('name')
      .exec();
    const nameById = new Map(waiters.map((w) => [String(w._id), w.name]));

    const rows = [...acc.entries()]
      .map(([id, row]) => ({
        ...row,
        waiterId: id,
        _id: nameById.get(id) || id.slice(-4),
        averageCheckTiyns: row.orders
          ? Math.trunc(row.revenueTiyns / row.orders)
          : 0,
      }))
      .sort((a, b) => b.revenueTiyns - a.revenueTiyns);

    return { rows, total: this.totalRow(rows), scope: this.scopeInfo(scope) };
  }

  /**
   * Per-dish revenue. The order-level discount and service charge are spread
   * across lines in proportion to their value, so the net column adds up to the
   * same revenue the dashboard shows.
   */
  async byProducts(user: JwtPayload, q: ReportScopeQuery = {}) {
    const scope = await this.resolveScope(user, q);
    const orders = await this.paidOrders(scope);
    if (!orders.length) {
      return {
        rows: [],
        total: this.totalRow([]),
        scope: this.scopeInfo(scope),
      };
    }

    const items = await this.itemModel
      .find({
        orderId: { $in: orders.map((o) => o._id as Types.ObjectId) },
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
      netTiyns: number;
    };
    const acc = new Map<string, ProductRow>();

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
        const key = String(line.productId) + '|' + line.nameSnapshot;
        const row: ProductRow = acc.get(key) ?? {
          productId: String(line.productId),
          name: line.nameSnapshot,
          qty: 0,
          grossTiyns: 0,
          discountTiyns: 0,
          serviceTiyns: 0,
          netTiyns: 0,
        };
        const gross = weights[idx] || 0;
        const disc = discountShares[idx] || 0;
        const svc = serviceShares[idx] || 0;
        row.qty += line.quantity;
        row.grossTiyns += gross;
        row.discountTiyns += disc;
        row.serviceTiyns += svc;
        row.netTiyns += gross - disc + svc;
        acc.set(key, row);
      });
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
    const payments = await this.paymentsForOrders(
      orders.map((o) => o._id as Types.ObjectId),
    );

    const all = totalsByMethod(payments);
    const deposits = totalsByMethod(
      payments.filter((p) => p.kind === PaymentKind.PREPAY),
    );

    const rows = Object.entries(all)
      .map(([method, row]) => ({
        _id: method,
        method,
        count: row.count,
        amountTiyns: row.amountTiyns,
        prepaidTiyns: deposits[method]?.amountTiyns ?? 0,
        revenueTiyns: row.amountTiyns,
      }))
      .sort((a, b) => b.amountTiyns - a.amountTiyns);

    return {
      rows,
      total: this.totalRow(rows),
      summary: this.summarise(orders, payments),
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
      Boolean(status && status !== OrderItemStatus.NEW);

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
        number: String(o._id).slice(-4).toUpperCase(),
        tableName: tableName.get(String(o.tableId)) || '—',
        totalTiyns: o.cancelledTotalTiyns ?? o.totalTiyns ?? 0,
        cancelledAt: o.cancelledAt,
        cancelledBy: userName.get(String(o.cancelledBy)) || '—',
        precheckPrinted: Boolean(o.precheckPrintedAt),
      })),
    };
  }

  async shiftReport(user: JwtPayload, shiftId: string) {
    const shift = await this.shiftModel
      .findOne({
        _id: toObjectId(shiftId),
        organizationId: toObjectId(user.organizationId),
      })
      .exec();
    if (!shift) return null;

    // Scoped by shiftId on both sides: this is the cash-drawer view, so it must
    // match exactly what ShiftsService counted when the shift was closed.
    const [payments, orders] = await Promise.all([
      this.paymentModel.find({ shiftId: shift._id }).exec(),
      this.orderModel.find({ shiftId: shift._id }).exec(),
    ]);
    const paid = orders.filter((o) => o.status === OrderStatus.PAID);
    const cancelled = orders.filter((o) => o.status === OrderStatus.CANCELLED);
    const summary = this.summarise(paid, payments);

    return {
      shift,
      summary,
      byMethod: totalsByMethod(payments),
      paymentsCount: payments.length,
      paymentsTotalTiyns: summary.paymentsTiyns,
      prepaidTotalTiyns: summary.prepaidTiyns,
      changeTotalTiyns: summary.changeTiyns,
      ordersCount: orders.length,
      paidOrders: paid.length,
      openOrders: orders.filter((o) => OPEN_STATUSES.includes(o.status)).length,
      cancelledOrders: cancelled.length,
      cancelledTotalTiyns: cancelled.reduce(
        (s, o) => s + (o.cancelledTotalTiyns ?? o.totalTiyns ?? 0),
        0,
      ),
      openingCashTiyns: shift.openingCashTiyns,
      expectedCashTiyns: shift.expectedCashTiyns,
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
