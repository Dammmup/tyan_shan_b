import {
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  CashOpType,
  OrderItemStatus,
  PaymentKind,
  ProductionCenter,
  ShiftStatus,
} from '../../common/enums';
import { registerLock } from '../../common/utils/keyed-lock';
import { formatTenge, tiynsToTengeDisplay } from '../../common/utils/money';
import { tenderSums, tenderTotal } from '../../common/utils/payments';
import { cafeTitle, dishLabel, orderNumber } from '../../common/utils/ticket';
import { safeTimeZone } from '../../common/utils/time';
import { EventsGateway } from '../events/events.gateway';
import { Table, TableDocument } from '../halls/hall-table.schema';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
} from '../orders/order.schemas';
import { PrintQueueService, RichLine } from '../printers/print-queue.service';
import {
  DEFAULT_VAT_PERCENT,
  Restaurant,
  RestaurantDocument,
} from '../restaurants/restaurant.schema';
import {
  CashOperation,
  CashOperationDocument,
  Shift,
  ShiftDocument,
} from '../shifts/shift.schemas';
import {
  FISCAL_STATUS,
  FiscalStatus,
  Payment,
  PaymentDocument,
  Refund,
  RefundDocument,
} from './payment.schemas';
import {
  layoutReceipt,
  plainLines,
  Receipt,
  ReceiptLine,
  receiptTotal,
  toWebkassa,
  VatRule,
} from './receipt';
import {
  ReturnBasis,
  WEBKASSA_ERROR,
  WEBKASSA_MONEY_DEPOSIT,
  WEBKASSA_MONEY_WITHDRAWAL,
  WEBKASSA_OPERATION_REFUND,
  WEBKASSA_OPERATION_SALE,
  WebkassaClient,
  WebkassaConfig,
  WebkassaError,
  WebkassaTicket,
} from './webkassa.client';

type FiscalMode = 'off' | 'mock' | 'webkassa';

/** Something the tax register has to be told about, oldest first. */
type Due =
  | { type: 'payment'; at: Date; doc: PaymentDocument }
  | { type: 'refund'; at: Date; doc: RefundDocument }
  | { type: 'cash'; at: Date; doc: CashOperationDocument }
  | { type: 'shift'; at: Date; doc: ShiftDocument };

export interface UnsentDocument {
  type: 'payment' | 'refund' | 'cash' | 'shift';
  id: string;
  orderId: string | null;
  amountTiyns: number;
  status: FiscalStatus;
  error: string | null;
  attempts: number;
  createdAt: Date;
}

/** How often the queue is looked at when nothing else wakes it. */
const SWEEP_MS = 20_000;
/** Pause after a failed connection, growing up to this. */
const MAX_BACKOFF_MS = 5 * 60_000;
/** A receipt that arrives later than this is not printed by itself. */
const LATE_PRINT_MS = 15 * 60_000;

const DEFAULT_HOST = 'https://devkkm.webkassa.kz';

/**
 * Everything owed to the tax register goes through one queue per restaurant.
 *
 * The queue is the documents themselves: a payment, refund, cash operation or
 * closed shift marked PENDING is sent in the order it happened, one at a time,
 * and stays PENDING until the register answers. Nothing is lost to a crash, a
 * dead connection or a closed laptop lid — the next start picks it up.
 */
@Injectable()
export class FiscalService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly log = new Logger(FiscalService.name);
  private readonly clients = new Map<string, WebkassaClient>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private readonly backoff = new Map<string, { ms: number; until: number }>();
  private sweeper: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Refund.name)
    private readonly refundModel: Model<RefundDocument>,
    @InjectModel(CashOperation.name)
    private readonly cashModel: Model<CashOperationDocument>,
    @InjectModel(Shift.name) private readonly shiftModel: Model<ShiftDocument>,
    @InjectModel(Restaurant.name)
    private readonly restaurantModel: Model<RestaurantDocument>,
    private readonly print: PrintQueueService,
    private readonly events: EventsGateway,
  ) {}

  onApplicationBootstrap(): void {
    void this.sweep();
    this.sweeper = setInterval(() => void this.sweep(), SWEEP_MS);
    this.sweeper.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.sweeper) clearInterval(this.sweeper);
    await Promise.allSettled(this.running.values());
  }

  // ---------------------------------------------------------------- settings

  private modeOf(restaurant: Restaurant | null): FiscalMode {
    const raw = (restaurant?.fiscal?.mode || process.env.FISCAL_MODE || 'mock')
      .toString()
      .toLowerCase();
    if (raw === 'off' || raw === 'disabled' || raw === 'none') return 'off';
    return raw === 'webkassa' ? 'webkassa' : 'mock';
  }

  private vatOf(restaurant: Restaurant | null): VatRule {
    return {
      enabled: Boolean(restaurant?.fiscal?.vatEnabled),
      percent: Number(restaurant?.fiscal?.taxPercent ?? DEFAULT_VAT_PERCENT),
    };
  }

  private clientFor(restaurant: RestaurantDocument): WebkassaClient {
    const f = restaurant.fiscal;
    const cfg: WebkassaConfig = {
      apiUrl: f?.apiUrl || process.env.WEBKASSA_API_URL || DEFAULT_HOST,
      login: f?.login || process.env.WEBKASSA_LOGIN || '',
      password: f?.password || process.env.WEBKASSA_PASSWORD || '',
      cashboxUniqueNumber:
        f?.cashboxUniqueNumber || process.env.WEBKASSA_CASHBOX || '',
      apiKey: f?.apiKey || process.env.WEBKASSA_API_KEY || '',
      checkPath: f?.checkPath || undefined,
      zReportPath: f?.zReportPath || undefined,
      xReportPath: f?.xReportPath || undefined,
      moneyOperationPath: f?.moneyOperationPath || undefined,
      timeoutMs: Number(process.env.WEBKASSA_TIMEOUT_MS) || undefined,
    };
    if (
      !cfg.login ||
      !cfg.password ||
      !cfg.cashboxUniqueNumber ||
      !cfg.apiKey
    ) {
      throw new WebkassaError(
        'Касса не настроена: нужны логин, пароль, заводской номер кассы и ключ API',
        'rejected',
      );
    }
    // Keyed on the whole configuration, so changed settings get a new session.
    const key = JSON.stringify(cfg);
    let client = this.clients.get(key);
    if (!client) {
      client = new WebkassaClient(cfg);
      this.clients.set(key, client);
    }
    return client;
  }

  // ------------------------------------------------- statuses of new documents

  async initialStatus(
    restaurantId: Types.ObjectId,
    doc: { kind: PaymentKind; amountTiyns: number },
  ): Promise<FiscalStatus> {
    const restaurant = await this.restaurantModel.findById(restaurantId).exec();
    const mode = this.modeOf(restaurant);
    // The register rejects a zero receipt, and there is nothing to report.
    if (mode === 'off' || doc.amountTiyns <= 0) return FISCAL_STATUS.NONE;
    if (
      doc.kind === PaymentKind.PREPAY &&
      restaurant?.fiscal?.prepaymentReceipt === 'WITH_FINAL'
    ) {
      return FISCAL_STATUS.NONE;
    }
    return mode === 'mock' ? FISCAL_STATUS.MOCK : FISCAL_STATUS.PENDING;
  }

  /** Cash moved by hand is mirrored only to a real register. */
  async cashOperationStatus(
    restaurantId: Types.ObjectId,
  ): Promise<FiscalStatus> {
    const restaurant = await this.restaurantModel.findById(restaurantId).exec();
    return this.modeOf(restaurant) === 'webkassa'
      ? FISCAL_STATUS.PENDING
      : FISCAL_STATUS.NONE;
  }

  /** A refund is reported exactly when the receipt it reverses was. */
  refundStatusFor(receiptPayment: PaymentDocument): FiscalStatus {
    const status = receiptPayment.fiscalStatus;
    if (status === FISCAL_STATUS.NONE || status === FISCAL_STATUS.MOCK) {
      return status;
    }
    return FISCAL_STATUS.PENDING;
  }

  hasOwnReceipt(payment: Pick<Payment, 'fiscalStatus'>): boolean {
    return payment.fiscalStatus !== FISCAL_STATUS.NONE;
  }

  // ------------------------------------------------------------------- queue

  /** Start sending whatever is waiting; returns at once. */
  kick(restaurantId: Types.ObjectId): void {
    void this.drain(String(restaurantId));
  }

  /** Print or send a new receipt, waiting for the register only so long. */
  async sendSoon(payment: PaymentDocument, waitMs: number): Promise<void> {
    if (payment.fiscalStatus === FISCAL_STATUS.MOCK) {
      await this.printIfMock(payment);
      return;
    }
    if (payment.fiscalStatus !== FISCAL_STATUS.PENDING) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.drain(String(payment.restaurantId)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
    clearTimeout(timer);

    const now = await this.paymentModel.findById(payment._id).exec();
    if (now && now.fiscalStatus !== FISCAL_STATUS.SENT) {
      // The guest should not leave empty-handed while the register is away.
      await this.printDocument(now, {
        key: `slip:${String(now._id)}`,
        notice: [
          'ФИСКАЛДЫ ЧЕК ЕМЕС / НЕ ФИСКАЛЬНЫЙ ЧЕК',
          'Чек ОФД-ға кейінірек жіберіледі / Чек уйдёт в ОФД позже',
        ],
      });
    }
  }

  private async sweep(): Promise<void> {
    if (this.stopped) return;
    try {
      const pending = { fiscalStatus: FISCAL_STATUS.PENDING };
      const ids = await Promise.all([
        this.paymentModel.distinct('restaurantId', pending).exec(),
        this.refundModel.distinct('restaurantId', pending).exec(),
        this.cashModel.distinct('restaurantId', pending).exec(),
        this.shiftModel.distinct('restaurantId', pending).exec(),
      ]);
      const now = Date.now();
      for (const id of new Set(ids.flat().map(String))) {
        if ((this.backoff.get(id)?.until ?? 0) <= now) void this.drain(id);
      }
    } catch (e) {
      this.log.warn(`Receipt queue check failed: ${(e as Error).message}`);
    }
  }

  private drain(restaurantId: string): Promise<void> {
    const current = this.running.get(restaurantId);
    if (current) {
      this.again.add(restaurantId);
      return current;
    }
    const run = registerLock
      .run(restaurantId, async () => {
        do {
          this.again.delete(restaurantId);
          await this.sendAll(restaurantId);
        } while (this.again.has(restaurantId) && !this.stopped);
      })
      .catch((e: unknown) => {
        this.log.error(`Receipt queue stopped: ${(e as Error).message}`);
      })
      .finally(() => this.running.delete(restaurantId));
    this.running.set(restaurantId, run);
    return run;
  }

  private async sendAll(restaurantId: string): Promise<void> {
    const restaurant = await this.restaurantModel.findById(restaurantId).exec();
    if (!restaurant || this.modeOf(restaurant) !== 'webkassa') return;

    while (!this.stopped) {
      const due = await this.nextDue(restaurantId);
      if (!due) return;
      try {
        const client = this.clientFor(restaurant);
        await this.send(client, restaurant, due);
        this.backoff.delete(restaurantId);
      } catch (e) {
        const error = this.toError(e);
        await this.recordFailure(due, error);
        if (error.kind === 'offline') {
          const ms = Math.min(
            (this.backoff.get(restaurantId)?.ms ?? 10_000) * 2,
            MAX_BACKOFF_MS,
          );
          this.backoff.set(restaurantId, { ms, until: Date.now() + ms });
          return;
        }
      }
    }
  }

  private async nextDue(restaurantId: string): Promise<Due | null> {
    const filter = {
      restaurantId: new Types.ObjectId(restaurantId),
      fiscalStatus: FISCAL_STATUS.PENDING,
    };
    const [payment, refund, cash, shift] = await Promise.all([
      this.paymentModel.findOne(filter).sort({ createdAt: 1 }).exec(),
      this.refundModel.findOne(filter).sort({ createdAt: 1 }).exec(),
      this.cashModel.findOne(filter).sort({ createdAt: 1 }).exec(),
      this.shiftModel
        .findOne({ ...filter, status: ShiftStatus.CLOSED })
        .sort({ closedAt: 1 })
        .exec(),
    ]);
    const due: Due[] = [];
    if (payment) {
      due.push({ type: 'payment', at: createdAt(payment), doc: payment });
    }
    if (refund)
      due.push({ type: 'refund', at: createdAt(refund), doc: refund });
    if (cash) due.push({ type: 'cash', at: createdAt(cash), doc: cash });
    if (shift) {
      due.push({ type: 'shift', at: shift.closedAt ?? new Date(), doc: shift });
    }
    due.sort((a, b) => a.at.getTime() - b.at.getTime());
    return due[0] ?? null;
  }

  private toError(e: unknown): WebkassaError {
    if (e instanceof WebkassaError) return e;
    this.log.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    return new WebkassaError(
      e instanceof Error ? e.message : String(e),
      'rejected',
    );
  }

  private async recordFailure(due: Due, error: WebkassaError): Promise<void> {
    const rejected = error.kind === 'rejected';
    const { doc } = due;
    doc.fiscalError = error.message;
    if (rejected) doc.fiscalStatus = FISCAL_STATUS.ERROR;
    if (due.type !== 'shift') {
      due.doc.fiscalAttempts = (due.doc.fiscalAttempts || 0) + 1;
    }
    await doc.save();
    this.log.warn(
      `Register ${rejected ? 'rejected' : 'is unreachable for'} ${due.type} ${String(doc._id)}: ${error.message}`,
    );
    this.events.emitToRestaurant(String(doc.restaurantId), 'FISCAL_FAILED', {
      type: due.type,
      id: String(doc._id),
      paymentId: due.type === 'payment' ? String(doc._id) : undefined,
      error: error.message,
      willRetry: !rejected,
    });
  }

  private async send(
    client: WebkassaClient,
    restaurant: RestaurantDocument,
    due: Due,
  ): Promise<void> {
    try {
      await this.sendOnce(client, restaurant, due);
    } catch (e) {
      // A fiscal shift may not run over 24 hours. Close it and go on: refusing
      // to sell until someone finds the button would be worse.
      if (
        !(e instanceof WebkassaError) ||
        e.code !== WEBKASSA_ERROR.SHIFT_OVER_24H ||
        due.type === 'shift'
      ) {
        throw e;
      }
      await this.closeRegisterShift(client);
      this.log.log('Register shift was over 24 hours old and has been closed');
      await this.sendOnce(client, restaurant, due);
    }
  }

  private async sendOnce(
    client: WebkassaClient,
    restaurant: RestaurantDocument,
    due: Due,
  ): Promise<void> {
    const externalCheckNumber = String(due.doc._id);

    if (due.type === 'shift') {
      const report = await this.closeRegisterShift(client);
      due.doc.fiscalStatus = FISCAL_STATUS.SENT;
      due.doc.fiscalError = null;
      due.doc.fiscalClosedAt = new Date();
      due.doc.fiscalZReportNumber = report?.reportNumber ?? null;
      due.doc.fiscalShiftNumber = report?.shiftNumber ?? null;
      await due.doc.save();
      this.announceSent(due);
      return;
    }

    if (due.type === 'cash') {
      await ignoring(WEBKASSA_ERROR.DUPLICATE_EXTERNAL_NUMBER, () =>
        client.moneyOperation({
          operationType:
            due.doc.type === CashOpType.CASH_IN
              ? WEBKASSA_MONEY_DEPOSIT
              : WEBKASSA_MONEY_WITHDRAWAL,
          sum: tiynsToTengeDisplay(due.doc.amountTiyns),
          externalCheckNumber,
        }),
      );
      await this.markSent(due);
      return;
    }

    const receipt =
      due.type === 'payment'
        ? await this.receiptForPayment(due.doc, restaurant)
        : await this.receiptForRefund(due.doc);
    const expected =
      due.type === 'payment' ? tenderTotal(receipt) : refundTotal(due.doc);
    // Catch our own arithmetic before the provider does: a mismatch here is a
    // bug in totals, not a connection problem, and must not look like one.
    if (receiptTotal(receipt) !== expected) {
      throw new WebkassaError(
        `Позиции чека дают ${formatTenge(receiptTotal(receipt))}, а оплачено ${formatTenge(expected)}. Чек не отправлен.`,
        'rejected',
      );
    }

    const body = toWebkassa(receipt, this.vatOf(restaurant));
    let ticket: WebkassaTicket;
    try {
      ticket = await client.check({
        operationType:
          due.type === 'refund'
            ? WEBKASSA_OPERATION_REFUND
            : WEBKASSA_OPERATION_SALE,
        ...body,
        externalCheckNumber,
        externalOrderNumber: String(due.doc.orderId),
        returnBasis:
          due.type === 'refund' ? await this.returnBasis(due.doc) : undefined,
      });
    } catch (e) {
      if (
        !(e instanceof WebkassaError) ||
        e.code !== WEBKASSA_ERROR.DUPLICATE_EXTERNAL_NUMBER
      ) {
        throw e;
      }
      // It did get through last time; only the answer was lost.
      ticket = await client.ticketByExternalNumber(externalCheckNumber);
    }

    if (!ticket.printLines.length) {
      ticket.printLines = await client
        .printFormat(externalCheckNumber)
        .catch(() => []);
    }
    due.doc.fiscalReceiptNo = ticket.checkNumber;
    due.doc.fiscalData = { ...ticket };
    await this.markSent(due);
    await this.rememberRequisites(restaurant, ticket);
    if (Date.now() - due.at.getTime() < LATE_PRINT_MS) {
      await this.printDocument(due.doc);
    }
  }

  private async markSent(
    due: Extract<Due, { type: 'payment' | 'refund' | 'cash' }>,
  ): Promise<void> {
    due.doc.fiscalStatus = FISCAL_STATUS.SENT;
    due.doc.fiscalAt = new Date();
    due.doc.fiscalError = null;
    due.doc.fiscalAttempts = (due.doc.fiscalAttempts || 0) + 1;
    await due.doc.save();
    this.announceSent(due);
  }

  private announceSent(due: Due): void {
    this.events.emitToRestaurant(String(due.doc.restaurantId), 'FISCAL_SENT', {
      type: due.type,
      id: String(due.doc._id),
    });
  }

  private async closeRegisterShift(client: WebkassaClient) {
    // Already closed, or never opened because nothing was sold: same outcome.
    return ignoring(
      WEBKASSA_ERROR.SHIFT_ALREADY_CLOSED,
      () => client.zReport(),
      WEBKASSA_ERROR.NO_OPEN_SHIFT,
    );
  }

  // ---------------------------------------------------------------- receipts

  private orderItems(orderId: Types.ObjectId): Promise<OrderItemDocument[]> {
    return this.itemModel
      .find({ orderId, status: { $ne: OrderItemStatus.CANCELLED } })
      .sort({ createdAt: 1 })
      .exec();
  }

  private async receiptForPayment(
    payment: PaymentDocument,
    restaurant: RestaurantDocument | null,
  ): Promise<Receipt> {
    if (payment.kind === PaymentKind.PREPAY) {
      return {
        refund: false,
        lines: [
          {
            name: depositLabel(payment.orderId),
            quantity: 1,
            priceTiyns: payment.amountTiyns,
          },
        ],
        modifiers: [],
        ...tenderSums([payment]),
      };
    }
    const [order, items, basis] = await Promise.all([
      this.orderModel.findById(payment.orderId).exec(),
      this.orderItems(payment.orderId),
      this.basisOf(payment),
    ]);
    const lines: ReceiptLine[] = items.map((i) => ({
      name: dishLabel({ nameSnapshot: i.nameSnapshot, modifiers: i.modifiers }),
      quantity: i.quantity,
      priceTiyns: i.priceSnapshot,
    }));
    const service = restaurant?.serviceChargePercent ?? 10;
    const receipt: Receipt = {
      refund: false,
      lines,
      modifiers: [
        {
          kind: 'discount' as const,
          text: 'Скидка',
          textKz: 'Жеңілдік',
          amountTiyns: order?.discountTiyns ?? 0,
        },
        {
          kind: 'markup' as const,
          text: `Обслуживание ${service}%`,
          textKz: `Қызмет көрсету ${service}%`,
          amountTiyns: order?.serviceChargeTiyns ?? 0,
        },
        {
          kind: 'discount' as const,
          text: 'Зачёт предоплаты',
          textKz: 'Алдын ала төлем есебі',
          amountTiyns: basis.advanceTiyns,
        },
      ].filter((m) => m.amountTiyns > 0),
      cashTiyns: basis.cashTiyns,
      cardTiyns: basis.cardTiyns,
      qrTiyns: basis.qrTiyns,
    };
    return receipt;
  }

  /** Payments made before the basis was stored: one receipt covered it all. */
  private async basisOf(payment: PaymentDocument) {
    if (payment.receiptBasis) return payment.receiptBasis;
    const all = await this.paymentModel
      .find({ orderId: payment.orderId })
      .exec();
    return { ...tenderSums(all), advanceTiyns: 0 };
  }

  private async receiptForRefund(refund: RefundDocument): Promise<Receipt> {
    const sums = refund.receiptBasis ?? tenderSums([refund]);
    const ofDeposit =
      refund.kind === PaymentKind.PREPAY &&
      String(refund.receiptPaymentId ?? refund.paymentId) ===
        String(refund.paymentId);
    if (ofDeposit || !refund.items?.length) {
      return {
        refund: true,
        lines: [
          {
            name: ofDeposit
              ? depositLabel(refund.orderId)
              : `Возврат по заказу ${orderNumber(refund.orderId)}`,
            quantity: 1,
            priceTiyns: refundTotal(refund),
          },
        ],
        modifiers: [],
        ...sums,
      };
    }
    const items = await this.itemModel
      .find({ _id: { $in: refund.items.map((i) => i.itemId) } })
      .exec();
    const byId = new Map(items.map((i) => [String(i._id), i]));
    const lines = refund.items.map((r): ReceiptLine => {
      const price = byId.get(String(r.itemId))?.priceSnapshot ?? 0;
      const diff = r.amountTiyns - price * r.quantity;
      return {
        name: r.nameSnapshot,
        quantity: r.quantity,
        priceTiyns: price,
        discountTiyns: Math.max(0, -diff),
        markupTiyns: Math.max(0, diff),
      };
    });
    const elsewhere =
      refund.items.reduce((sum, r) => sum + r.amountTiyns, 0) -
      refundTotal(refund);
    return {
      refund: true,
      lines,
      modifiers:
        elsewhere > 0
          ? [
              {
                kind: 'discount',
                text: 'Возвращено по чеку предоплаты',
                textKz: 'Алдын ала төлем чегі бойынша қайтарылды',
                amountTiyns: elsewhere,
              },
            ]
          : [],
      ...sums,
    };
  }

  private async returnBasis(refund: RefundDocument): Promise<ReturnBasis> {
    const original = await this.paymentModel
      .findById(refund.receiptPaymentId ?? refund.paymentId)
      .exec();
    if (original?.fiscalStatus !== FISCAL_STATUS.SENT) {
      throw new WebkassaError(
        'Сначала отправьте исходный чек: он ещё не принят ОФД',
        'rejected',
      );
    }
    const t = (original.fiscalData ?? {}) as Partial<WebkassaTicket> & {
      cashboxRegistrationNumber?: string;
    };
    const basis =
      original.kind === PaymentKind.SALE ? await this.basisOf(original) : null;
    return {
      dateTime: isoDateTime(t.dateTime) ?? isoNow(original.fiscalAt),
      total:
        t.total ??
        tiynsToTengeDisplay(basis ? tenderTotal(basis) : original.amountTiyns),
      checkNumber: t.checkNumber ?? original.fiscalReceiptNo ?? '',
      registrationNumber:
        t.registrationNumber ?? t.cashboxRegistrationNumber ?? '',
      isOffline: Boolean(t.offline),
    };
  }

  /** Keep requisites we learn from the provider; slips print them too. */
  private async rememberRequisites(
    restaurant: RestaurantDocument,
    t: WebkassaTicket,
  ): Promise<void> {
    const learned = {
      cashboxRegistrationNumber: t.registrationNumber,
      taxPayerBin: t.taxPayerBin,
      taxPayerName: t.taxPayerName,
      ofdName: t.ofdName,
    };
    const $set: Record<string, string> = {};
    for (const [key, value] of Object.entries(learned)) {
      const known = restaurant.fiscal?.[key as keyof typeof learned];
      if (value && value !== known) $set[`fiscal.${key}`] = value;
    }
    if (!Object.keys($set).length) return;
    await this.restaurantModel
      .updateOne({ _id: restaurant._id }, { $set })
      .exec();
    restaurant.set($set);
  }

  // ---------------------------------------------------------------- printing

  /** In test mode every receipt is a slip that says it is not fiscal. */
  async printIfMock(doc: PaymentDocument | RefundDocument): Promise<void> {
    if (doc.fiscalStatus !== FISCAL_STATUS.MOCK) return;
    doc.fiscalReceiptNo = `FS-${String(doc._id).slice(-8).toUpperCase()}`;
    doc.fiscalAt = new Date();
    await doc.save();
    await this.printDocument(doc);
  }

  /** Receipts of one bill, oldest first, for printing again. */
  async receiptsOf(
    filter: { orderId: Types.ObjectId } & Record<string, unknown>,
  ) {
    const issued = { ...filter, fiscalStatus: { $ne: FISCAL_STATUS.NONE } };
    const [payments, refunds] = await Promise.all([
      this.paymentModel.find(issued).exec(),
      this.refundModel.find(issued).exec(),
    ]);
    const row = (
      type: 'payment' | 'refund',
      doc: PaymentDocument | RefundDocument,
    ) => ({
      id: String(doc._id),
      type,
      amountTiyns: isRefund(doc)
        ? refundTotal(doc)
        : doc.receiptBasis
          ? tenderTotal(doc.receiptBasis)
          : doc.amountTiyns,
      status: doc.fiscalStatus,
      number: doc.fiscalReceiptNo ?? null,
      createdAt: createdAt(doc),
    });
    return [
      ...payments.map((d) => row('payment', d)),
      ...refunds.map((d) => row('refund', d)),
    ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  /** Print a receipt again, by the payment or refund it belongs to. */
  async reprint(
    filter: { _id: Types.ObjectId } & Record<string, unknown>,
  ): Promise<{ ok: true }> {
    const doc =
      (await this.paymentModel.findOne(filter).exec()) ??
      (await this.refundModel.findOne(filter).exec());
    if (!doc || doc.fiscalStatus === FISCAL_STATUS.NONE) {
      throw new NotFoundException('Чека для печати нет');
    }
    await this.printDocument(doc, {
      key: `fiscal:${String(doc._id)}:copy:${Date.now()}`,
    });
    return { ok: true };
  }

  private async printDocument(
    doc: PaymentDocument | RefundDocument,
    options: { key?: string; notice?: string[] } = {},
  ): Promise<void> {
    try {
      const restaurant = await this.restaurantModel
        .findById(doc.restaurantId)
        .exec();
      const cafeName = cafeTitle(restaurant?.name);
      const sent = doc.fiscalStatus === FISCAL_STATUS.SENT;
      const ticket = sent
        ? ((doc.fiscalData ?? {}) as Partial<WebkassaTicket>)
        : undefined;
      const provided = (ticket?.printLines ?? []).filter(
        (l) => l.kind !== 'image',
      );
      const rich: RichLine[] = provided.length
        ? provided.map((l) => ({
            kind: l.kind === 'qr' ? 'qr' : 'text',
            value: l.value,
            bold: l.bold,
          }))
        : await this.ownLayout(doc, restaurant, ticket, options.notice);

      await this.print.enqueue({
        organizationId: doc.organizationId,
        restaurantId: doc.restaurantId,
        orderId: doc.orderId,
        center: ProductionCenter.OTHER,
        key: options.key ?? `fiscal:${String(doc._id)}`,
        ticket: {
          ticketType: 'fiscal',
          cafeName,
          centerLabel: isRefund(doc) ? 'Чек возврата' : 'Чек',
          lines: plainLines(rich),
          richLines: rich,
          orderNumber: orderNumber(doc.orderId),
        },
        payload: { type: 'fiscal', receiptNo: doc.fiscalReceiptNo },
      });
    } catch (e) {
      // A printer problem must never undo a payment.
      this.log.warn(`Receipt was not printed: ${(e as Error).message}`);
    }
  }

  private async ownLayout(
    doc: PaymentDocument | RefundDocument,
    restaurant: RestaurantDocument | null,
    ticket?: Partial<WebkassaTicket>,
    notice?: string[],
  ): Promise<RichLine[]> {
    const order = await this.orderModel.findById(doc.orderId).exec();
    const table = order
      ? await this.tableModel.findById(order.tableId).select('name').exec()
      : null;
    const receipt = isRefund(doc)
      ? await this.receiptForRefund(doc)
      : await this.receiptForPayment(doc, restaurant);
    return layoutReceipt({
      receipt,
      vat: this.vatOf(restaurant),
      cafeName: cafeTitle(restaurant?.name),
      address: restaurant?.address,
      orderNumber: orderNumber(doc.orderId),
      tableName: table?.name,
      ticket,
      notice:
        notice ??
        (ticket
          ? undefined
          : [
              'ФИСКАЛДЫ ЧЕК ЕМЕС / НЕ ФИСКАЛЬНЫЙ ЧЕК',
              'Сынақ режимі / Тестовый режим',
            ]),
      depositTiyns:
        isRefund(doc) || !doc.receiptBasis
          ? 0
          : tenderTotal(doc.receiptBasis) - doc.amountTiyns,
      receivedCashTiyns: isRefund(doc) ? null : doc.receivedCashTiyns,
      changeTiyns: isRefund(doc) ? 0 : doc.changeTiyns,
      printedAt: localTime(createdAt(doc), safeTimeZone(restaurant?.timezone)),
    });
  }

  // -------------------------------------------------------- what is still owed

  /** Documents the register has not accepted, oldest first. */
  async unsent(
    restaurantId: Types.ObjectId,
    shiftId?: Types.ObjectId,
  ): Promise<UnsentDocument[]> {
    const restaurant = await this.restaurantModel.findById(restaurantId).exec();
    if (this.modeOf(restaurant) !== 'webkassa') return [];
    const filter = {
      restaurantId,
      ...(shiftId ? { shiftId } : {}),
      fiscalStatus: { $in: [FISCAL_STATUS.PENDING, FISCAL_STATUS.ERROR] },
    };
    const [payments, refunds, ops, shifts] = await Promise.all([
      this.paymentModel.find(filter).exec(),
      this.refundModel.find(filter).exec(),
      this.cashModel.find(filter).exec(),
      shiftId
        ? []
        : this.shiftModel
            .find({
              restaurantId,
              status: ShiftStatus.CLOSED,
              fiscalStatus: filter.fiscalStatus,
            })
            .exec(),
    ]);
    const money = (
      type: 'payment' | 'refund' | 'cash',
      doc: PaymentDocument | RefundDocument | CashOperationDocument,
    ): UnsentDocument => ({
      type,
      id: String(doc._id),
      orderId: 'orderId' in doc ? String(doc.orderId) : null,
      amountTiyns: doc.amountTiyns,
      status: doc.fiscalStatus,
      error: doc.fiscalError,
      attempts: doc.fiscalAttempts || 0,
      createdAt: createdAt(doc),
    });
    return [
      ...payments.map((d) => money('payment', d)),
      ...refunds.map((d) => money('refund', d)),
      ...ops.map((d) => money('cash', d)),
      ...shifts.map((s): UnsentDocument => ({
        type: 'shift',
        id: String(s._id),
        orderId: null,
        amountTiyns: 0,
        status: s.fiscalStatus,
        error: s.fiscalError,
        attempts: 0,
        createdAt: s.closedAt ?? createdAt(s),
      })),
    ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  /** Put rejected documents back in the queue and try right away. */
  async retry(
    filter: { _id?: Types.ObjectId } & Record<string, unknown>,
    restaurantId: Types.ObjectId,
  ): Promise<UnsentDocument[]> {
    const rejected = { ...filter, fiscalStatus: FISCAL_STATUS.ERROR };
    const back = { $set: { fiscalStatus: FISCAL_STATUS.PENDING } };
    await Promise.all([
      this.paymentModel.updateMany(rejected, back).exec(),
      this.refundModel.updateMany(rejected, back).exec(),
      this.cashModel.updateMany(rejected, back).exec(),
      this.shiftModel.updateMany(rejected, back).exec(),
    ]);
    await this.drain(String(restaurantId));
    return this.unsent(restaurantId);
  }

  /** Wait for the queue to finish its current run. Used when a shift closes. */
  async settle(restaurantId: Types.ObjectId, waitMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.drain(String(restaurantId)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
    clearTimeout(timer);
  }

  /** Interim totals straight from the register; does not close the shift. */
  async xReport(restaurantId: Types.ObjectId) {
    const restaurant = await this.restaurantModel.findById(restaurantId).exec();
    const mode = this.modeOf(restaurant);
    if (mode !== 'webkassa' || !restaurant) {
      return { ok: true, skipped: true as const, mode };
    }
    try {
      const report = await registerLock.run(String(restaurantId), () =>
        this.clientFor(restaurant).xReport(),
      );
      return { ok: true, skipped: false as const, mode, ...report };
    } catch (e) {
      const error = this.toError(e).message;
      return { ok: false, skipped: false as const, mode, error };
    }
  }
}

function isRefund(
  doc: PaymentDocument | RefundDocument,
): doc is RefundDocument {
  return (doc as RefundDocument).paymentId !== undefined;
}

function createdAt(doc: unknown): Date {
  return (doc as { createdAt?: Date }).createdAt ?? new Date();
}

/** A deposit has no dishes yet, so its receipt has the one line. */
const depositLabel = (orderId: Types.ObjectId): string =>
  `Алдын ала төлем / Предоплата по заказу ${orderNumber(orderId)}`;

/** What the refund receipt is for: this row, or all the rows sharing it. */
const refundTotal = (refund: RefundDocument): number =>
  refund.receiptBasis ? tenderTotal(refund.receiptBasis) : refund.amountTiyns;

/** Run a call and accept an answer that means "already done". */
async function ignoring<T>(
  code: number,
  call: () => Promise<T>,
  orCode?: number,
): Promise<T | undefined> {
  try {
    return await call();
  } catch (e) {
    if (
      e instanceof WebkassaError &&
      e.code !== undefined &&
      (e.code === code || e.code === orCode)
    ) {
      return undefined;
    }
    throw e;
  }
}

/** «09.12.2026 17:10:27» → «2026-12-09 17:10:27», as a refund wants it. */
function isoDateTime(value?: string): string | undefined {
  const m = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}:\d{2}:\d{2})/.exec(value ?? '');
  return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}` : undefined;
}

function isoNow(date: Date | null): string {
  return (date ?? new Date()).toISOString().slice(0, 19).replace('T', ' ');
}

function localTime(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}
