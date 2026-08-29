import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { PrintJobStatus, ProductionCenter } from '../../common/enums';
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

/**
 * Cafe fiscal MVP: mock receipt number + print to the single thermal printer.
 * Ready to swap MOCK for a real OFD/Webkassa adapter later.
 */
@Injectable()
export class FiscalService {
  constructor(
    @InjectModel(Printer.name) private readonly printerModel: Model<PrinterDocument>,
    @InjectModel(PrintJob.name) private readonly printJobModel: Model<PrintJobDocument>,
    @InjectModel(OrderItem.name) private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(Restaurant.name) private readonly restaurantModel: Model<RestaurantDocument>,
    private readonly events: EventsGateway,
  ) {}

  async issueReceipt(payment: PaymentDocument, orderId: Types.ObjectId) {
    const mode = (process.env.FISCAL_MODE || 'mock').toLowerCase();
    if (mode === 'off' || mode === 'disabled') {
      payment.fiscalStatus = 'NONE';
      await payment.save();
      return payment;
    }

    const receiptNo = `FS-${String(payment._id).slice(-8).toUpperCase()}`;
    const items = await this.itemModel.find({ orderId }).exec();
    const restaurant = await this.restaurantModel.findById(payment.restaurantId).select('name').exec();
    const cafeName = restaurant?.name || 'Кафе';
    const money = (tiyns: number) => `${tiynsToTengeDisplay(tiyns).toLocaleString('ru-RU')} ₸`;

    const lines = [
      cafeName,
      '=== ФИСКАЛЬНЫЙ ЧЕК ===',
      `№ ${receiptNo}`,
      '--------------------------------',
      ...items.map((i) => `${i.quantity}× ${i.nameSnapshot}`),
      '--------------------------------',
      `Итого: ${money(payment.amountTiyns)}`,
      `Оплата: ${payment.method}`,
      mode === 'mock' ? '(MOCK — без ОФД)' : '',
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
          payload: { type: 'fiscal', receiptNo, lines },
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

      payment.fiscalStatus = 'PRINTED';
      payment.fiscalReceiptNo = receiptNo;
      payment.fiscalAt = new Date();
      await payment.save();
    } catch {
      payment.fiscalStatus = 'ERROR';
      payment.fiscalReceiptNo = receiptNo;
      payment.fiscalAt = new Date();
      await payment.save();
    }

    return payment;
  }
}
