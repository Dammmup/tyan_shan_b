import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  OrderStatus,
  PaymentKind,
  PaymentMethod,
  ShiftStatus,
  TableStatus,
} from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { toObjectId } from '../../common/utils/tenant';
import { totalsByMethod } from '../../common/utils/payments';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { Table, TableDocument } from '../halls/hall-table.schema';
import { Order, OrderDocument } from '../orders/order.schemas';
import { Shift, ShiftDocument } from '../shifts/shift.schemas';
import { FiscalService } from './fiscal.service';
import { Payment, PaymentDocument } from './payment.schemas';
import { CreatePaymentDto } from './payments.dto';

@Injectable()
export class PaymentsService {
  constructor(
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
    @InjectModel(Shift.name) private readonly shiftModel: Model<ShiftDocument>,
    private readonly events: EventsGateway,
    private readonly audit: AuditService,
    private readonly fiscal: FiscalService,
  ) {}

  async create(user: JwtPayload, dto: CreatePaymentDto) {
    const order = await this.orderModel
      .findOne({
        _id: toObjectId(dto.orderId),
        organizationId: toObjectId(user.organizationId),
      })
      .exec();
    if (!order) throw new NotFoundException('Order not found');
    if (order.status === OrderStatus.PAID) {
      throw new BadRequestException('Order already paid');
    }
    if (order.status === OrderStatus.CANCELLED) {
      throw new BadRequestException('Order cancelled');
    }

    const amount = Math.trunc(dto.amountTiyns);
    const prepaid = Math.trunc(order.prepaidTiyns || 0);
    const dueTiyns = Math.max(0, Math.trunc(order.totalTiyns) - prepaid);

    // The guest left a bigger deposit than the final bill. There is no refund
    // flow, and settling anyway would book more tender than the check is worth
    // and have the OFD reject it, so say plainly what has to happen instead.
    if (prepaid > Math.trunc(order.totalTiyns)) {
      throw new BadRequestException(
        `Предоплата ${prepaid} больше итога ${order.totalTiyns}. Уменьшите предоплату до итога и верните разницу гостю.`,
      );
    }

    let splits = dto.splits ?? [];
    if (dto.method === PaymentMethod.SPLIT) {
      if (!splits.length) {
        throw new BadRequestException('splits required for SPLIT payment');
      }
      splits = splits.map((s) => ({
        method: s.method,
        amountTiyns: Math.trunc(s.amountTiyns),
      }));
      const splitSum = splits.reduce((s, p) => s + p.amountTiyns, 0);
      if (splitSum !== amount) {
        throw new BadRequestException(
          `Сумма частей ${splitSum} не равна сумме платежа ${amount}`,
        );
      }
    } else {
      splits = [{ method: dto.method, amountTiyns: amount }];
    }

    // The payment row carries what the check is settled for, never the cash the
    // guest handed over — otherwise the change inflates revenue and the drawer.
    if (amount !== dueTiyns) {
      throw new BadRequestException(
        `Сумма оплаты ${amount} не равна остатку к оплате ${dueTiyns} (итог ${order.totalTiyns} − предоплата ${prepaid})`,
      );
    }

    const shift = await this.shiftModel
      .findOne({
        organizationId: order.organizationId,
        restaurantId: order.restaurantId,
        status: ShiftStatus.OPEN,
      })
      .exec();
    if (!shift) {
      throw new BadRequestException(
        'Смена не открыта — провести оплату нельзя. Откройте смену на кассе.',
      );
    }

    const cashPart =
      totalsByMethod([{ method: dto.method, amountTiyns: amount, splits }])[
        PaymentMethod.CASH
      ]?.amountTiyns ?? 0;
    const received =
      dto.receivedCashTiyns == null ? null : Math.trunc(dto.receivedCashTiyns);
    if (received != null && received < cashPart) {
      throw new BadRequestException(
        `Получено наличными ${received} меньше наличной части ${cashPart}`,
      );
    }
    const changeTiyns = received == null ? 0 : received - cashPart;

    // Claim the order atomically so two terminals cannot both settle it.
    const claimed = await this.orderModel
      .findOneAndUpdate(
        {
          _id: order._id,
          status: { $nin: [OrderStatus.PAID, OrderStatus.CANCELLED] },
        },
        {
          $set: {
            status: OrderStatus.PAID,
            paidAt: new Date(),
            shiftId: shift._id,
          },
        },
        { new: true },
      )
      .exec();
    if (!claimed) throw new BadRequestException('Order already paid');

    let payment: PaymentDocument;
    try {
      payment = await this.paymentModel.create({
        orderId: order._id,
        organizationId: order.organizationId,
        restaurantId: order.restaurantId,
        shiftId: shift._id,
        kind: PaymentKind.SALE,
        method: dto.method,
        amountTiyns: amount,
        splits,
        receivedCashTiyns: received,
        changeTiyns,
        createdBy: toObjectId(user.userId),
        isRefunded: false,
        fiscalStatus: 'NONE',
      });
    } catch (err) {
      // Give the table back rather than stranding a paid order with no payment.
      await this.orderModel
        .updateOne(
          { _id: order._id },
          { $set: { status: order.status, paidAt: null } },
        )
        .exec();
      throw err;
    }

    await this.fiscal.issueReceipt(payment, order._id as Types.ObjectId);

    const table = await this.tableModel.findById(order.tableId).exec();
    // Only release the table if it is still showing this order; a transfer may
    // have moved another party onto it in the meantime.
    if (
      table &&
      (!table.currentOrderId ||
        String(table.currentOrderId) === String(order._id))
    ) {
      table.status = TableStatus.FREE;
      table.currentOrderId = null;
      await table.save();
      this.events.emitToRestaurant(
        String(order.restaurantId),
        'TABLE_UPDATED',
        {
          tableId: String(table._id),
          status: TableStatus.FREE,
          currentOrderId: null,
        },
      );
    }

    this.events.emitToRestaurant(
      String(order.restaurantId),
      'PAYMENT_CREATED',
      {
        payment,
        orderId: String(order._id),
      },
    );
    this.events.emitToRestaurant(String(order.restaurantId), 'ORDER_PAID', {
      orderId: String(order._id),
    });

    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: order.restaurantId,
      userId: user.userId,
      action: 'PAYMENT_CREATE',
      entityType: 'Payment',
      entityId: String(payment._id),
      meta: {
        amountTiyns: amount,
        changeTiyns,
        method: dto.method,
        orderId: String(order._id),
        shiftId: String(shift._id),
      },
    });

    return { payment, order: claimed };
  }
}
