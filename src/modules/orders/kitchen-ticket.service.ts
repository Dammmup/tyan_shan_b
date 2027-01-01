import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  ACTIVE_KITCHEN_STATUSES,
  KitchenStatus,
  OrderItemStatus,
  ProductionCenter,
} from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { toObjectId } from '../../common/utils/tenant';
import {
  cafeTitle,
  CENTER_LABEL_RU,
  dishLabel,
  orderNumber,
} from '../../common/utils/ticket';
import { EventsGateway } from '../events/events.gateway';
import { Table, TableDocument } from '../halls/hall-table.schema';
import {
  KitchenOrder,
  KitchenOrderDocument,
} from '../kitchen/kitchen-order.schema';
import { PrintQueueService } from '../printers/print-queue.service';
import {
  Restaurant,
  RestaurantDocument,
} from '../restaurants/restaurant.schema';
import { User, UserDocument } from '../users/user.schema';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
  SubOrder,
  SubOrderDocument,
} from './order.schemas';
import { StockService } from './stock.service';

/** Names printed at the top of every slip for an order. */
export interface TicketHeading {
  cafeName: string;
  waiterName: string;
  tableName: string;
  orderNumber: string;
}

/**
 * Tickets to and from the kitchen. Callers hold the restaurant lock and have
 * checked that the order is open.
 */
@Injectable()
export class KitchenTicketService {
  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(SubOrder.name)
    private readonly subOrderModel: Model<SubOrderDocument>,
    @InjectModel(KitchenOrder.name)
    private readonly kitchenModel: Model<KitchenOrderDocument>,
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Restaurant.name)
    private readonly restaurantModel: Model<RestaurantDocument>,
    private readonly stock: StockService,
    private readonly print: PrintQueueService,
    private readonly events: EventsGateway,
  ) {}

  async heading(
    order: OrderDocument,
    user: JwtPayload,
  ): Promise<TicketHeading> {
    const [table, waiter, restaurant] = await Promise.all([
      this.tableModel.findById(order.tableId).select('name').exec(),
      this.userModel.findById(order.waiterId).select('name').exec(),
      this.restaurantModel.findById(order.restaurantId).select('name').exec(),
    ]);
    return {
      cafeName: cafeTitle(restaurant?.name),
      waiterName: waiter?.name || user.name || '—',
      tableName: table?.name || '—',
      orderNumber: orderNumber(order._id),
    };
  }

  /** Send the new dishes: one ticket per production centre. */
  async send(user: JwtPayload, order: OrderDocument, itemIds?: string[]) {
    const items = await this.itemModel
      .find({
        orderId: order._id,
        status: OrderItemStatus.NEW,
        ...(itemIds?.length
          ? { _id: { $in: itemIds.map((id) => toObjectId(id)) } }
          : {}),
      })
      .sort({ createdAt: 1 })
      .exec();
    if (!items.length) {
      throw new BadRequestException(
        'Новых блюд для отправки нет: всё уже на кухне',
      );
    }
    const heading = await this.heading(order, user);
    const byCenter = new Map<ProductionCenter, OrderItemDocument[]>();
    for (const item of items) {
      byCenter.set(item.productionCenter, [
        ...(byCenter.get(item.productionCenter) ?? []),
        item,
      ]);
    }

    const batches: unknown[] = [];
    for (const [center, centerItems] of byCenter) {
      order.subOrderSeq += 1;
      await this.orderModel
        .updateOne(
          { _id: order._id },
          { $set: { subOrderSeq: order.subOrderSeq } },
        )
        .exec();
      const ids = centerItems.map((i) => i._id);
      const sub = await this.subOrderModel.create({
        orderId: order._id,
        productionCenter: center,
        sequence: order.subOrderSeq,
        itemIds: ids,
        organizationId: order.organizationId,
        restaurantId: order.restaurantId,
        createdBy: toObjectId(user.userId),
      });
      const kitchen = await this.kitchenModel.create({
        orderId: order._id,
        subOrderId: sub._id,
        organizationId: order.organizationId,
        restaurantId: order.restaurantId,
        tableId: order.tableId,
        productionCenter: center,
        status: KitchenStatus.NEW,
        itemIds: ids,
      });
      // The ticket exists before the dishes are marked as sent: if the power
      // goes in between, the worst case is a second ticket, not a lost one.
      await this.itemModel
        .updateMany(
          { _id: { $in: ids } },
          { $set: { status: OrderItemStatus.SENT, subOrderId: sub._id } },
        )
        .exec();
      for (const item of centerItems) {
        item.status = OrderItemStatus.SENT;
        await this.stock.writeOff(item);
      }

      const centerLabel = CENTER_LABEL_RU[center] || center;
      const printJob = await this.print.enqueue({
        organizationId: order.organizationId,
        restaurantId: order.restaurantId,
        orderId: order._id,
        kitchenOrderId: kitchen._id,
        center,
        key: `suborder:${String(sub._id)}:${center}`,
        ticket: {
          ticketType: 'kitchen',
          centerLabel,
          ...heading,
          subOrderSeq: order.subOrderSeq,
          lines: centerItems.map((i) => `${i.quantity}× ${dishLabel(i)}`),
        },
        payload: {
          orderId: String(order._id),
          subOrderId: String(sub._id),
          kitchenOrderId: String(kitchen._id),
        },
      });

      const rid = String(order.restaurantId);
      this.events.emitToKitchen(rid, 'KITCHEN_ORDER_CREATED', {
        kitchenOrderId: String(kitchen._id),
        productionCenter: center,
        tableName: heading.tableName,
      });
      this.events.emitToRestaurant(rid, 'ORDER_SUBORDER_CREATED', {
        orderId: String(order._id),
        kitchenOrderId: String(kitchen._id),
      });
      batches.push({ subOrder: sub, kitchen, printJob });
    }
    return batches;
  }

  /**
   * Dishes the kitchen already has are no longer wanted: take them off the
   * screen and print a stop slip, so nobody goes on cooking them.
   */
  async withdraw(
    order: OrderDocument,
    items: OrderItemDocument[],
    user: JwtPayload,
  ): Promise<void> {
    const sent = items.filter(
      (i) => i.cancelledFromStatus !== OrderItemStatus.NEW,
    );
    if (!sent.length) return;
    const tickets = await this.kitchenModel
      .find({
        orderId: order._id,
        status: { $in: ACTIVE_KITCHEN_STATUSES },
        itemIds: { $in: sent.map((i) => i._id) },
      })
      .exec();
    const heading = await this.heading(order, user);

    for (const ticket of tickets) {
      const left = await this.itemModel
        .countDocuments({
          _id: { $in: ticket.itemIds },
          status: { $ne: OrderItemStatus.CANCELLED },
        })
        .exec();
      if (!left) {
        ticket.status = KitchenStatus.CANCELLED;
        await ticket.save();
      }
      const withdrawn = sent.filter((i) =>
        ticket.itemIds.some((id) => String(id) === String(i._id)),
      );
      const centerLabel =
        CENTER_LABEL_RU[ticket.productionCenter] || ticket.productionCenter;
      await this.print.enqueue({
        organizationId: order.organizationId,
        restaurantId: order.restaurantId,
        orderId: order._id,
        kitchenOrderId: ticket._id,
        center: ticket.productionCenter,
        // A dish is withdrawn once, so its id makes the slip unique.
        key: `stop:${String(ticket._id)}:${String(withdrawn[0]?._id)}`,
        ticket: {
          ticketType: 'kitchen',
          centerLabel: `ОТМЕНА · ${centerLabel}`,
          ...heading,
          lines: [
            '*** НЕ ГОТОВИТЬ ***',
            ...withdrawn.map((i) => `${i.quantity}× ${dishLabel(i)}`),
          ],
        },
        payload: { type: 'stop', orderId: String(order._id) },
      });
    }
    this.events.emitToKitchen(
      String(order.restaurantId),
      'KITCHEN_ITEMS_CANCELLED',
      {
        orderId: String(order._id),
        tableName: heading.tableName,
        items: sent.map((i) => `${i.quantity}× ${i.nameSnapshot}`),
      },
    );
  }

  /** The waiter carried these dishes to the table. */
  async markServed(
    order: OrderDocument,
    itemIds: Types.ObjectId[],
  ): Promise<void> {
    await this.itemModel
      .updateMany(
        {
          _id: { $in: itemIds },
          orderId: order._id,
          status: OrderItemStatus.READY,
        },
        { $set: { status: OrderItemStatus.SERVED } },
      )
      .exec();
    const tickets = await this.kitchenModel
      .find({ orderId: order._id, status: KitchenStatus.READY })
      .exec();
    for (const ticket of tickets) {
      const left = await this.itemModel
        .countDocuments({
          _id: { $in: ticket.itemIds },
          status: {
            $nin: [OrderItemStatus.SERVED, OrderItemStatus.CANCELLED],
          },
        })
        .exec();
      if (left) continue;
      ticket.status = KitchenStatus.SERVED;
      ticket.servedAt = new Date();
      await ticket.save();
    }
    this.events.emitToKitchen(
      String(order.restaurantId),
      'KITCHEN_ORDER_UPDATED',
      { orderId: String(order._id) },
    );
  }
}
