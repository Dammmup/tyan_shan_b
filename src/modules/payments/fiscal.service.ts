import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  OrderItemStatus,
  PaymentMethod,
  PrintJobStatus,
  ProductionCenter,
} from '../../common/enums';
import { tiynsToTengeDisplay } from '../../common/utils/money';
import {
  allocateProportionally,
  totalsByMethod,
} from '../../common/utils/payments';
import { EventsGateway } from '../events/events.gateway';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
} from '../orders/order.schemas';
import {
  Printer,
  PrinterDocument,
  PrintJob,
  PrintJobDocument,
} from '../printers/printer.schemas';
import {
  Restaurant,
  RestaurantDocument,
} from '../restaurants/restaurant.schema';
import { Payment, PaymentDocument } from './payment.schemas';
import {
  WEBKASSA_MONEY_DEPOSIT,
  WEBKASSA_MONEY_WITHDRAWAL,
  WebkassaConfig,
  WebkassaPosition,
  webkassaAuthorize,
  webkassaCheck,
  webkassaMoneyOperation,
  webkassaXReport,
  webkassaZReport,
} from './webkassa.client';

export const FISCAL_STATUS = {
  NONE: 'NONE',
  MOCK: 'MOCK',
  SENT: 'SENT',
  ERROR: 'ERROR',
} as const;

type FiscalMode = 'off' | 'mock' | 'webkassa';

@Injectable()
export class FiscalService {
  private readonly log = new Logger(FiscalService.name);

  constructor(
    @InjectModel(Printer.name)
    private readonly printerModel: Model<PrinterDocument>,
    @InjectModel(PrintJob.name)
    private readonly printJobModel: Model<PrintJobDocument>,
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Restaurant.name)
    private readonly restaurantModel: Model<RestaurantDocument>,
    private readonly events: EventsGateway,
  ) {}

  private modeOf(restaurant: RestaurantDocument | null): FiscalMode {
    const raw = (restaurant?.fiscal?.mode || process.env.FISCAL_MODE || 'mock')
      .toString()
      .toLowerCase();
    if (raw === 'off' || raw === 'disabled' || raw === 'none') return 'off';
    if (raw === 'webkassa') return 'webkassa';
    return 'mock';
  }

  private configOf(restaurant: RestaurantDocument | null): WebkassaConfig {
    const f = restaurant?.fiscal;
    return {
      apiUrl:
        f?.apiUrl ||
        process.env.WEBKASSA_API_URL ||
        'https://devwkassa.webkassa.kz/api',
      login: f?.login || process.env.WEBKASSA_LOGIN || '',
      password: f?.password || process.env.WEBKASSA_PASSWORD || '',
      cashboxUniqueNumber:
        f?.cashboxUniqueNumber || process.env.WEBKASSA_CASHBOX || '',
      apiKey: f?.apiKey || process.env.WEBKASSA_API_KEY || '',
      checkPath: f?.checkPath || undefined,
      zReportPath: f?.zReportPath || undefined,
      xReportPath: f?.xReportPath || undefined,
      moneyOperationPath: f?.moneyOperationPath || undefined,
    };
  }

  private assertConfigured(cfg: WebkassaConfig): void {
    if (!cfg.login || !cfg.password || !cfg.cashboxUniqueNumber) {
      throw new Error(
        'Webkassa: задайте login, password и cashboxUniqueNumber',
      );
    }
  }

  private tenge(tiyns: number): number {
    return tiynsToTengeDisplay(Math.trunc(tiyns) || 0);
  }

  private money(tiyns: number): string {
    const [intPart, frac = '00'] = this.tenge(tiyns).toFixed(2).split('.');
    const spaced = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return frac === '00' ? `${spaced} ₸` : `${spaced},${frac} ₸`;
  }

  /**
   * Build the fiscal positions for an order.
   *
   * Two rules keep the receipt acceptable to the OFD: cancelled lines never
   * appear, and the order-level discount and service charge are represented
   * explicitly — the discount allocated across lines, the service charge as its
   * own position. Without that the positions total misses both and the provider
   * rejects the check for not matching the payments total.
   */
  private buildPositions(
    order: OrderDocument,
    items: OrderItemDocument[],
    restaurant: RestaurantDocument | null,
  ): { positions: WebkassaPosition[]; totalTiyns: number } {
    const f = restaurant?.fiscal;
    const vatEnabled = Boolean(f?.vatEnabled);
    const taxPercent = vatEnabled ? Number(f?.taxPercent ?? 12) : 0;
    const taxType = Number(f?.taxType ?? 100);

    const weights = items.map((i) => Math.trunc(i.lineTotalTiyns) || 0);
    const discountShares = allocateProportionally(
      order.discountTiyns || 0,
      weights,
    );

    const positions: WebkassaPosition[] = items.map((item, idx) => ({
      Count: item.quantity,
      Price: this.tenge(item.priceSnapshot || 0),
      Discount: this.tenge(discountShares[idx] || 0),
      TaxPercent: taxPercent,
      TaxType: taxType,
      PositionName: item.nameSnapshot.slice(0, 256),
      PositionType: 1,
      UnitCode: 796,
    }));

    let totalTiyns = weights.reduce(
      (s, w, i) => s + w - (discountShares[i] || 0),
      0,
    );

    const service = Math.trunc(order.serviceChargeTiyns || 0);
    if (service > 0) {
      positions.push({
        Count: 1,
        Price: this.tenge(service),
        TaxPercent: taxPercent,
        TaxType: taxType,
        PositionName: 'Обслуживание',
        PositionType: 1,
        UnitCode: 796,
      });
      totalTiyns += service;
    }

    return { positions, totalTiyns };
  }

  /** Every payment on the order — deposit included — as OFD tender lines. */
  private buildPayments(payments: PaymentDocument[]) {
    const byMethod = totalsByMethod(payments);
    const out: Array<{ PaymentType: number; Sum: number }> = [];
    for (const [method, row] of Object.entries(byMethod)) {
      if (!row.amountTiyns) continue;
      out.push({
        PaymentType: method === PaymentMethod.CARD ? 1 : 0,
        Sum: this.tenge(row.amountTiyns),
      });
    }
    return out;
  }

  /** Persist requisites we learn from the provider so receipts can print them. */
  private async rememberRequisites(
    restaurant: RestaurantDocument | null,
    data: {
      cashboxRegistrationNumber?: string;
      taxPayerBin?: string;
      taxPayerName?: string;
      ofdName?: string;
    },
  ) {
    if (!restaurant) return;
    const f = restaurant.fiscal;
    let changed = false;
    const set = (
      key:
        | 'cashboxRegistrationNumber'
        | 'taxPayerBin'
        | 'taxPayerName'
        | 'ofdName',
    ) => {
      const value = data[key];
      if (value && f[key] !== value) {
        f[key] = value;
        changed = true;
      }
    };
    set('cashboxRegistrationNumber');
    set('taxPayerBin');
    set('taxPayerName');
    set('ofdName');
    if (changed) {
      restaurant.markModified('fiscal');
      await restaurant.save();
    }
  }

  /**
   * Fiscalise a settled check and print it.
   *
   * A provider failure never rolls the payment back — the guest has already
   * paid. It marks the payment ERROR so it shows up as owed to the OFD and
   * blocks the shift close until it is re-sent.
   */
  async issueReceipt(payment: PaymentDocument, orderId: Types.ObjectId) {
    const restaurant = await this.restaurantModel
      .findById(payment.restaurantId)
      .exec();
    const mode = this.modeOf(restaurant);

    if (mode === 'off') {
      payment.fiscalStatus = FISCAL_STATUS.NONE;
      payment.fiscalError = null;
      await payment.save();
      return payment;
    }

    const order = await this.orderModel.findById(orderId).exec();
    const items = await this.itemModel
      .find({ orderId, status: { $ne: OrderItemStatus.CANCELLED } })
      .sort({ createdAt: 1 })
      .exec();
    // Deposits are part of the same check and must appear in its tender lines.
    const orderPayments = await this.paymentModel.find({ orderId }).exec();

    const fallbackNo = `FS-${String(payment._id).slice(-8).toUpperCase()}`;
    let receiptNo = fallbackNo;
    let requisites: Record<string, unknown> = {};
    let ofdError: string | undefined;
    let sent = false;

    if (mode === 'webkassa' && order) {
      try {
        const cfg = this.configOf(restaurant);
        this.assertConfigured(cfg);

        const { positions, totalTiyns } = this.buildPositions(
          order,
          items,
          restaurant,
        );
        const tenderLines = this.buildPayments(orderPayments);
        const tenderTiyns = orderPayments.reduce(
          (s, p) => s + (p.amountTiyns || 0),
          0,
        );

        // Catch our own arithmetic before the provider does: a mismatch here is
        // a bug in totals, not a network problem, and must not look like one.
        if (totalTiyns !== tenderTiyns) {
          throw new Error(
            `Сумма позиций ${totalTiyns} ≠ сумме оплат ${tenderTiyns} — чек не отправлен`,
          );
        }

        const token = await webkassaAuthorize(cfg);
        const result = await webkassaCheck({
          cfg,
          token,
          positions: positions.length
            ? positions
            : [
                {
                  Count: 1,
                  Price: this.tenge(tenderTiyns),
                  TaxPercent: 0,
                  TaxType: Number(restaurant?.fiscal?.taxType ?? 100),
                  PositionName: 'Заказ',
                  PositionType: 1,
                  UnitCode: 796,
                },
              ],
          payments: tenderLines,
          change: this.tenge(payment.changeTiyns || 0),
          externalCheckNumber: String(payment._id),
          externalOrderNumber: String(orderId),
        });
        if (!result.ok)
          throw new Error(result.error || 'Webkassa check failed');

        receiptNo = result.checkNumber || fallbackNo;
        requisites = {
          ticketUrl: result.ticketUrl,
          ticketPrintUrl: result.ticketPrintUrl,
          shiftNumber: result.shiftNumber,
          dateTime: result.dateTime,
          fiscalSign: result.fiscalSign,
          cashboxRegistrationNumber: result.cashboxRegistrationNumber,
          cashboxIdentityNumber: result.cashboxIdentityNumber,
          ofdName: result.ofdName,
          taxPayerName: result.taxPayerName,
          taxPayerBin: result.taxPayerBin,
        };
        await this.rememberRequisites(restaurant, result);
        sent = true;
      } catch (e) {
        ofdError = e instanceof Error ? e.message : String(e);
        this.log.warn(
          `Webkassa failed for payment ${String(payment._id)}: ${ofdError}`,
        );
      }
    }

    payment.fiscalStatus =
      mode === 'mock'
        ? FISCAL_STATUS.MOCK
        : sent
          ? FISCAL_STATUS.SENT
          : FISCAL_STATUS.ERROR;
    payment.fiscalReceiptNo = receiptNo;
    payment.fiscalAt = new Date();
    payment.fiscalError = ofdError ?? null;
    payment.fiscalAttempts = (payment.fiscalAttempts || 0) + 1;
    payment.fiscalData = Object.keys(requisites).length ? requisites : null;
    await payment.save();

    await this.printReceipt({
      payment,
      order,
      items,
      orderPayments,
      restaurant,
      mode,
      receiptNo,
      requisites,
      ofdError,
    });

    if (!sent && mode === 'webkassa') {
      this.events.emitToRestaurant(
        String(payment.restaurantId),
        'FISCAL_FAILED',
        {
          paymentId: String(payment._id),
          orderId: String(orderId),
          error: ofdError,
        },
      );
    }

    return payment;
  }

  /** Re-send a check the OFD never accepted. */
  async retryReceipt(paymentId: string) {
    const payment = await this.paymentModel.findById(paymentId).exec();
    if (!payment) return null;
    if (payment.fiscalStatus === FISCAL_STATUS.SENT) return payment;
    return this.issueReceipt(payment, payment.orderId);
  }

  /** Checks still owed to the OFD for a restaurant (optionally one shift). */
  async unsentReceipts(
    restaurantId: Types.ObjectId | string,
    shiftId?: Types.ObjectId | string,
  ) {
    return this.paymentModel
      .find({
        restaurantId,
        ...(shiftId ? { shiftId } : {}),
        fiscalStatus: FISCAL_STATUS.ERROR,
      })
      .sort({ createdAt: 1 })
      .exec();
  }

  private async printReceipt(ctx: {
    payment: PaymentDocument;
    order: OrderDocument | null;
    items: OrderItemDocument[];
    orderPayments: PaymentDocument[];
    restaurant: RestaurantDocument | null;
    mode: FiscalMode;
    receiptNo: string;
    requisites: Record<string, unknown>;
    ofdError?: string;
  }) {
    const {
      payment,
      order,
      items,
      orderPayments,
      restaurant,
      mode,
      receiptNo,
      requisites,
      ofdError,
    } = ctx;
    const cafeName = restaurant?.name || 'Кафе';
    const r = requisites as Record<string, string | undefined>;
    const f = restaurant?.fiscal;

    const header =
      mode === 'mock'
        ? [
            '*** НЕ ЯВЛЯЕТСЯ ФИСКАЛЬНЫМ ЧЕКОМ ***',
            'Тестовый режим — в ОФД не передан',
          ]
        : ofdError
          ? ['*** ЧЕК НЕ ПЕРЕДАН В ОФД ***', `Ошибка: ${ofdError}`]
          : ['=== ФИСКАЛЬНЫЙ ЧЕК ==='];

    const tender = totalsByMethod(orderPayments);
    const prepaid = Math.trunc(order?.prepaidTiyns || 0);

    const lines = [
      cafeName,
      ...(f?.taxPayerName ? [f.taxPayerName] : []),
      ...(f?.taxPayerBin ? [`БИН/ИИН: ${f.taxPayerBin}`] : []),
      ...(r.cashboxRegistrationNumber || f?.cashboxRegistrationNumber
        ? [
            `РНМ ККМ: ${r.cashboxRegistrationNumber || f?.cashboxRegistrationNumber}`,
          ]
        : []),
      ...(r.cashboxIdentityNumber ? [`ЗНМ: ${r.cashboxIdentityNumber}`] : []),
      ...header,
      `Чек № ${receiptNo}`,
      ...(r.shiftNumber ? [`Смена № ${r.shiftNumber}`] : []),
      ...(r.dateTime ? [r.dateTime] : []),
      '--------------------------------',
      ...items.map(
        (i) =>
          `${i.quantity}× ${i.nameSnapshot}  ${this.money(i.lineTotalTiyns)}`,
      ),
      '--------------------------------',
      ...(order
        ? [
            `Сумма: ${this.money(order.subtotalTiyns || 0)}`,
            ...(order.discountTiyns
              ? [`Скидка: −${this.money(order.discountTiyns)}`]
              : []),
            ...(order.serviceChargeTiyns
              ? [`Обслуживание: ${this.money(order.serviceChargeTiyns)}`]
              : []),
            `Итого: ${this.money(order.totalTiyns || 0)}`,
            ...(prepaid > 0 ? [`Предоплата: −${this.money(prepaid)}`] : []),
          ]
        : [`Итого: ${this.money(payment.amountTiyns)}`]),
      ...Object.entries(tender).map(
        ([method, row]) =>
          `${method === PaymentMethod.CARD ? 'Карта' : 'Наличные'}: ${this.money(row.amountTiyns)}`,
      ),
      ...(payment.receivedCashTiyns
        ? [`Получено: ${this.money(payment.receivedCashTiyns)}`]
        : []),
      ...(payment.changeTiyns
        ? [`Сдача: ${this.money(payment.changeTiyns)}`]
        : []),
      ...(f?.vatEnabled ? [`в т.ч. НДС ${f.taxPercent}%`] : ['Без НДС']),
      ...(r.ofdName ? [`ОФД: ${r.ofdName}`] : []),
      ...(r.fiscalSign ? [`ФП: ${r.fiscalSign}`] : []),
      ...(r.ticketUrl ? [`Проверка чека: ${r.ticketUrl}`] : []),
    ].filter(Boolean) as string[];

    const printer = await this.printerModel
      .findOne({ restaurantId: payment.restaurantId, isActive: true })
      .sort({ updatedAt: -1 })
      .exec();

    try {
      // Keyed on the payment, plus the attempt, so a re-send prints a new slip
      // instead of silently reusing the failed one.
      const idempotencyKey = `fiscal:${String(payment._id)}:${payment.fiscalAttempts}`;
      const agent = {
        ticketType: 'fiscal' as const,
        productionCenter: ProductionCenter.OTHER,
        printer: {
          ip: printer?.ip || '127.0.0.1',
          port: printer?.port || 9100,
          name: printer?.name || 'Термопринтер',
        },
        cafeName,
        centerLabel: 'Чек',
        lines,
        orderNumber: String(payment.orderId).slice(-6).toUpperCase(),
      };

      let printJob = await this.printJobModel
        .findOne({ idempotencyKey })
        .exec();
      if (!printJob) {
        printJob = await this.printJobModel.create({
          organizationId: payment.organizationId,
          restaurantId: payment.restaurantId,
          printerId: printer?._id ?? null,
          orderId: payment.orderId,
          kitchenOrderId: null,
          productionCenter: ProductionCenter.OTHER,
          status: PrintJobStatus.PENDING,
          idempotencyKey,
          payload: {
            type: 'fiscal',
            receiptNo,
            requisites,
            lines,
            mode,
            agent,
          },
          attempts: 0,
        });
      }

      this.events.emitToAgent(String(payment.restaurantId), 'PRINT_JOB', {
        jobId: String(printJob._id),
        ...agent,
      });
    } catch (e) {
      this.log.warn(
        `Fiscal print failed: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  /**
   * Close the fiscal shift on the register (Z-report). This is the step that
   * hands the shift totals to the OFD, and through it to the tax authority.
   * Returns a result rather than throwing so the caller decides whether a
   * failure should block the POS shift from closing.
   */
  async closeFiscalShift(restaurantId: Types.ObjectId | string) {
    const restaurant = await this.restaurantModel.findById(restaurantId).exec();
    const mode = this.modeOf(restaurant);
    if (mode !== 'webkassa') {
      return { ok: true, skipped: true as const, mode };
    }
    try {
      const cfg = this.configOf(restaurant);
      this.assertConfigured(cfg);
      const token = await webkassaAuthorize(cfg);
      const result = await webkassaZReport({ cfg, token });
      if (!result.ok) throw new Error(result.error || 'ZReport failed');
      return {
        ok: true,
        skipped: false as const,
        mode,
        reportNumber: result.reportNumber,
        shiftNumber: result.shiftNumber,
        ticketUrl: result.ticketUrl,
      };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.log.error(
        `Z-report failed for restaurant ${String(restaurantId)}: ${error}`,
      );
      return { ok: false, skipped: false as const, mode, error };
    }
  }

  /** Interim totals straight from the register; does not close the shift. */
  async xReport(restaurantId: Types.ObjectId | string) {
    const restaurant = await this.restaurantModel.findById(restaurantId).exec();
    const mode = this.modeOf(restaurant);
    if (mode !== 'webkassa') return { ok: true, skipped: true as const, mode };
    try {
      const cfg = this.configOf(restaurant);
      this.assertConfigured(cfg);
      const token = await webkassaAuthorize(cfg);
      const result = await webkassaXReport({ cfg, token });
      if (!result.ok) throw new Error(result.error || 'XReport failed');
      return {
        ok: true,
        skipped: false as const,
        mode,
        reportNumber: result.reportNumber,
        shiftNumber: result.shiftNumber,
        ticketUrl: result.ticketUrl,
      };
    } catch (e) {
      return {
        ok: false,
        skipped: false as const,
        mode,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }

  /**
   * Mirror a drawer deposit/withdrawal to the register, so the cash line of the
   * Z-report matches what the POS counted.
   */
  async registerCashOperation(
    restaurantId: Types.ObjectId | string,
    direction: 'IN' | 'OUT',
    amountTiyns: number,
  ) {
    const restaurant = await this.restaurantModel.findById(restaurantId).exec();
    const mode = this.modeOf(restaurant);
    if (mode !== 'webkassa') return { ok: true, skipped: true as const, mode };
    try {
      const cfg = this.configOf(restaurant);
      this.assertConfigured(cfg);
      const token = await webkassaAuthorize(cfg);
      const result = await webkassaMoneyOperation({
        cfg,
        token,
        operationType:
          direction === 'IN'
            ? WEBKASSA_MONEY_DEPOSIT
            : WEBKASSA_MONEY_WITHDRAWAL,
        sum: this.tenge(amountTiyns),
      });
      if (!result.ok) throw new Error(result.error || 'MoneyOperation failed');
      return { ok: true, skipped: false as const, mode };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.log.warn(`Cash operation not mirrored to the register: ${error}`);
      return { ok: false, skipped: false as const, mode, error };
    }
  }
}
