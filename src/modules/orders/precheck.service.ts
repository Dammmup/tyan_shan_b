import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { OrderItemStatus, ProductionCenter } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { roleRank } from '../../common/role-permissions';
import { formatTenge } from '../../common/utils/money';
import { PAPER_COLUMNS, spread } from '../../common/utils/paper';
import { dishLabel } from '../../common/utils/ticket';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { PrintQueueService } from '../printers/print-queue.service';
import { BillService } from './bill.service';
import { KitchenTicketService } from './kitchen-ticket.service';
import { OrderDocument, OrderItem, OrderItemDocument } from './order.schemas';
import { OrdersService } from './orders.service';

/** The guest bill (предчек) printed before payment. */
@Injectable()
export class PrecheckService {
  constructor(
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    private readonly orders: OrdersService,
    private readonly bill: BillService,
    private readonly tickets: KitchenTicketService,
    private readonly print: PrintQueueService,
    private readonly events: EventsGateway,
    private readonly audit: AuditService,
  ) {}

  printFor(user: JwtPayload, orderId: string) {
    return this.orders.change(user, orderId, async (order) => {
      OrdersService.assertOpen(order);
      const items = await this.itemModel
        .find({
          orderId: order._id,
          status: { $ne: OrderItemStatus.CANCELLED },
        })
        .sort({ createdAt: 1 })
        .exec();
      if (!items.length) {
        throw new BadRequestException('В заказе нет блюд для предчека');
      }
      await this.bill.recalc(order);

      const due = Math.max(0, order.totalTiyns - (order.prepaidTiyns || 0));
      const unchanged = order.precheckTotalTiyns === due;
      if (
        order.precheckPrintedAt &&
        unchanged &&
        roleRank(user.role) < roleRank('MANAGER')
      ) {
        throw new BadRequestException(
          'Предчек уже напечатан, и счёт с тех пор не менялся. Повторить его может менеджер.',
        );
      }

      const reprint = Boolean(order.precheckPrintedAt);
      order.precheckPrintedAt = order.precheckPrintedAt ?? new Date();
      order.precheckTotalTiyns = due;
      await order.save();

      const printJob = await this.enqueue(user, order, items, due);
      this.events.emitToRestaurant(
        String(order.restaurantId),
        'ORDER_UPDATED',
        { orderId, order },
      );
      await this.audit.log({
        organizationId: user.organizationId,
        restaurantId: order.restaurantId,
        userId: user.userId,
        action: 'ORDER_PRECHECK',
        entityType: 'Order',
        entityId: orderId,
        meta: { totalTiyns: order.totalTiyns, dueTiyns: due, reprint },
      });
      return { ok: true, printJobId: String(printJob._id), order };
    });
  }

  private async enqueue(
    user: JwtPayload,
    order: OrderDocument,
    items: OrderItemDocument[],
    dueTiyns: number,
  ) {
    const { servicePercent } = await this.bill.rulesFor(order);
    const heading = await this.tickets.heading(order, user);
    const prepaid = order.prepaidTiyns || 0;
    const row = (label: string, amountTiyns: number) =>
      spread(label, formatTenge(amountTiyns));
    const lines = [
      ...items.flatMap((i) =>
        row(`${i.quantity}× ${dishLabel(i)}`, i.lineTotalTiyns),
      ),
      '-'.repeat(PAPER_COLUMNS),
      ...row('Сумма:', order.subtotalTiyns),
      ...(order.discountTiyns > 0 ? row('Скидка:', -order.discountTiyns) : []),
      ...(order.serviceChargeTiyns > 0
        ? row(`Обслуживание ${servicePercent}%:`, order.serviceChargeTiyns)
        : []),
      ...row('Итого:', order.totalTiyns),
      ...(prepaid > 0
        ? [...row('Предоплата:', -prepaid), ...row('К оплате:', dueTiyns)]
        : []),
      'Не является фискальным чеком',
    ];
    return this.print.enqueue({
      organizationId: order.organizationId,
      restaurantId: order.restaurantId,
      orderId: order._id,
      center: ProductionCenter.OTHER,
      key: `precheck:${String(order._id)}:${Date.now()}`,
      ticket: {
        ticketType: 'precheck',
        centerLabel: 'Предчек',
        ...heading,
        lines,
      },
      payload: { type: 'precheck', orderId: String(order._id) },
    });
  }
}
