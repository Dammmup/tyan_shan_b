import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { PaymentMethod, PrintJobStatus, ProductionCenter } from '../../common/enums';
import { tiynsToTengeDisplay } from '../../common/utils/money';
import { EventsGateway } from '../events/events.gateway';
import { OrderItem, OrderItemDocument } from '../orders/order.schemas';
import {
  Printer,
  PrinterDocument,
  PrintJob,
  PrintJobDocument,
} from '../printers/printer.schemas';
import { Restaurant, RestaurantDocument } from '../restaurants/restaurant.schema';
import { PaymentDocument } from './payment.schemas';
import { webkassaAuthorize, webkassaCheck } from './webkassa.client';

@Injectable()
export class FiscalService {
  private readonly log = new Logger(FiscalService.name);

  constructor(
    @InjectModel(Printer.name) private readonly printerModel: Model<PrinterDocument>,
    @InjectModel(PrintJob.name) private readonly printJobModel: Model<PrintJobDocument>,
    @InjectModel(OrderItem.name) private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(Restaurant.name) private readonly restaurantModel: Model<RestaurantDocument>,
    private readonly events: EventsGateway,
  ) {}

  async issueReceipt(payment: PaymentDocument, orderId: Types.ObjectId) {
    const restaurant = await this.restaurantModel.findById(payment.restaurantId).exec();
    const fiscal = restaurant?.fiscal;
    const mode = (
      fiscal?.mode ||
      process.env.FISCAL_MODE ||
      'mock'
    ).toLowerCase();

    if (mode === 'off' || mode === 'disabled' || mode === 'none') {
      payment.fiscalStatus = 'NONE';
      await payment.save();
      return payment;
    }

    const items = await this.itemModel.find({ orderId }).exec();
    const cafeName = restaurant?.name || 'Кафе';
    const money = (tiyns: number) =>
      `${tiynsToTengeDisplay(tiyns).toLocaleString('ru-RU')} ₸`;
    const fallbackNo = `FS-${String(payment._id).slice(-8).toUpperCase()}`;

    let receiptNo = fallbackNo;
    let ticketUrl: string | undefined;
    let ofdOk = mode === 'mock';
    let ofdError: string | undefined;

    if (mode === 'webkassa') {
      try {
        const cfg = {
          apiUrl:
            fiscal?.apiUrl ||
            process.env.WEBKASSA_API_URL ||
            'https://devwkassa.webkassa.kz/api',
          login: fiscal?.login || process.env.WEBKASSA_LOGIN || '',
          password: fiscal?.password || process.env.WEBKASSA_PASSWORD || '',
          cashboxUniqueNumber:
            fiscal?.cashboxUniqueNumber || process.env.WEBKASSA_CASHBOX || '',
          apiKey: fiscal?.apiKey || process.env.WEBKASSA_API_KEY || '',
        };
        if (!cfg.login || !cfg.password || !cfg.cashboxUniqueNumber) {
          throw new Error('Webkassa: задайте login, password и cashboxUniqueNumber');
        }
        const token = await webkassaAuthorize(cfg);
        const positions = items.map((i) => {
          const unitPrice = tiynsToTengeDisplay(Math.trunc(i.priceSnapshot || 0));
          return {
            Count: i.quantity,
            Price: unitPrice,
            TaxPercent: 12,
            TaxType: 100,
            PositionName: i.nameSnapshot.slice(0, 256),
            PositionType: 1,
            UnitCode: 796,
          };
        });
        const payType =
          payment.method === PaymentMethod.CARD
            ? 1
            : payment.method === PaymentMethod.CASH
              ? 0
              : 0;
        const sumTenge = tiynsToTengeDisplay(payment.amountTiyns);
        const result = await webkassaCheck({
          cfg,
          token,
          positions:
            positions.length > 0
              ? positions
              : [
                  {
                    Count: 1,
                    Price: sumTenge,
                    TaxPercent: 12,
                    TaxType: 100,
                    PositionName: 'Заказ',
                    PositionType: 1,
                    UnitCode: 796,
                  },
                ],
          payments: [{ PaymentType: payType, Sum: sumTenge }],
          externalCheckNumber: String(payment._id),
          externalOrderNumber: String(orderId),
        });
        if (!result.ok) throw new Error(result.error || 'Webkassa check failed');
        receiptNo = result.checkNumber || fallbackNo;
        ticketUrl = result.ticketUrl;
        ofdOk = true;
      } catch (e) {
        ofdOk = false;
        ofdError = e instanceof Error ? e.message : String(e);
        this.log.warn(`Webkassa failed: ${ofdError}`);
      }
    }

    const lines = [
      cafeName,
      '=== ФИСКАЛЬНЫЙ ЧЕК ===',
      `№ ${receiptNo}`,
      ticketUrl ? `URL: ${ticketUrl}` : '',
      '--------------------------------',
      ...items.map((i) => `${i.quantity}× ${i.nameSnapshot}`),
      '--------------------------------',
      `Итого: ${money(payment.amountTiyns)}`,
      `Оплата: ${payment.method}`,
      mode === 'mock' ? '(MOCK — без ОФД)' : '',
      mode === 'webkassa' && ofdOk ? '(Webkassa ОФД)' : '',
      ofdError ? `ОФД ошибка: ${ofdError}` : '',
    ].filter(Boolean);

    const printer = await this.printerModel
      .findOne({ restaurantId: payment.restaurantId, isActive: true })
      .sort({ updatedAt: -1 })
      .exec();

    try {
      const idempotencyKey = `fiscal:${String(payment._id)}`;
      let printJob = await this.printJobModel.findOne({ idempotencyKey }).exec();
      if (!printJob) {
        printJob = await this.printJobModel.create({
          organizationId: payment.organizationId,
          restaurantId: payment.restaurantId,
          printerId: printer?._id ?? null,
          orderId,
          kitchenOrderId: null,
          productionCenter: ProductionCenter.OTHER,
          status: PrintJobStatus.PENDING,
          idempotencyKey,
          payload: { type: 'fiscal', receiptNo, ticketUrl, lines, mode },
          attempts: 0,
        });
      }

      this.events.emitToAgent(String(payment.restaurantId), 'PRINT_JOB', {
        jobId: String(printJob._id),
        ticketType: 'fiscal',
        productionCenter: ProductionCenter.OTHER,
        printer: {
          ip: printer?.ip || '127.0.0.1',
          port: printer?.port || 9100,
          name: printer?.name || 'Термопринтер',
        },
        cafeName,
        centerLabel: 'Чек',
        lines,
        orderNumber: String(orderId).slice(-6).toUpperCase(),
      });

      payment.fiscalStatus = ofdOk ? (mode === 'mock' ? 'MOCK' : 'PRINTED') : 'ERROR';
      payment.fiscalReceiptNo = receiptNo;
      payment.fiscalAt = new Date();
      await payment.save();
    } catch (e) {
      payment.fiscalStatus = 'ERROR';
      payment.fiscalReceiptNo = receiptNo;
      payment.fiscalAt = new Date();
      await payment.save();
      this.log.warn(`Fiscal print failed: ${e instanceof Error ? e.message : e}`);
    }

    return payment;
  }
}
