import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  ACTIVE_KITCHEN_STATUSES,
  KitchenStatus,
  OPEN_ORDER_STATUSES,
  OrderItemStatus,
} from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { restaurantLock } from '../../common/utils/keyed-lock';
import { docFilter, tenantFilter, toObjectId } from '../../common/utils/tenant';
import { orderNumber } from '../../common/utils/ticket';
import { EventsGateway } from '../events/events.gateway';
import { Table, TableDocument } from '../halls/hall-table.schema';
import { BillService } from '../orders/bill.service';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
} from '../orders/order.schemas';
import { User, UserDocument } from '../users/user.schema';
import { KitchenOrder, KitchenOrderDocument } from './kitchen-order.schema';

/** Tickets older than this are not work any more, whatever their status. */
const BOARD_WINDOW_MS = 24 * 60 * 60 * 1000;
const BOARD_LIMIT = 300;
const HISTORY_LIMIT = 100;

/** Cooks tap ahead as often as not, so a ticket may skip steps forward. */
const NEXT: Record<KitchenStatus, KitchenStatus[]> = {
  [KitchenStatus.NEW]: [
    KitchenStatus.ACCEPTED,
    KitchenStatus.COOKING,
    KitchenStatus.READY,
  ],
  [KitchenStatus.ACCEPTED]: [KitchenStatus.COOKING, KitchenStatus.READY],
  [KitchenStatus.COOKING]: [KitchenStatus.READY],
  [KitchenStatus.READY]: [KitchenStatus.SERVED],
  [KitchenStatus.SERVED]: [],
  [KitchenStatus.CANCELLED]: [],
};

const ITEM_STATUS: Partial<Record<KitchenStatus, OrderItemStatus>> = {
  [KitchenStatus.ACCEPTED]: OrderItemStatus.COOKING,
  [KitchenStatus.COOKING]: OrderItemStatus.COOKING,
  [KitchenStatus.READY]: OrderItemStatus.READY,
  [KitchenStatus.SERVED]: OrderItemStatus.SERVED,
};

@Injectable()
export class KitchenService {
  constructor(
    @InjectModel(KitchenOrder.name)
    private readonly kitchenModel: Model<KitchenOrderDocument>,
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(Table.name)
    private readonly tableModel: Model<TableDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly bill: BillService,
    private readonly events: EventsGateway,
  ) {}

  /** The board: open work, oldest first. With a status, that status's latest. */
  async list(user: JwtPayload, status?: KitchenStatus, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    const rows = status
      ? await this.kitchenModel
          .find({ ...tenant, status })
          .sort({ createdAt: -1 })
          .limit(HISTORY_LIMIT)
          .exec()
      : await this.board(tenant);
    return this.describe(rows.sort((a, b) => createdAt(a) - createdAt(b)));
  }

  private async board(tenant: ReturnType<typeof tenantFilter>) {
    const rows = await this.kitchenModel
      .find({
        ...tenant,
        status: { $in: ACTIVE_KITCHEN_STATUSES },
        createdAt: { $gte: new Date(Date.now() - BOARD_WINDOW_MS) },
      })
      .sort({ createdAt: -1 })
      .limit(BOARD_LIMIT)
      .exec();
    // A ready dish on a closed bill has been eaten. Dishes still being cooked
    // stay: guests do pay before the food comes.
    const ready = rows.filter((r) => r.status === KitchenStatus.READY);
    const open = await this.orderModel
      .find({
        _id: { $in: ready.map((r) => r.orderId) },
        status: { $in: OPEN_ORDER_STATUSES },
      })
      .select('_id')
      .exec();
    const openIds = new Set(open.map((o) => String(o._id)));
    return rows.filter(
      (r) => r.status !== KitchenStatus.READY || openIds.has(String(r.orderId)),
    );
  }

  private async describe(rows: KitchenOrderDocument[]) {
    const [items, tables, orders] = await Promise.all([
      this.itemModel
        .find({ _id: { $in: rows.flatMap((r) => r.itemIds) } })
        .exec(),
      this.tableModel
        .find({ _id: { $in: rows.map((r) => r.tableId) } })
        .select('name')
        .exec(),
      this.orderModel
        .find({ _id: { $in: rows.map((r) => r.orderId) } })
        .select('waiterId note')
        .exec(),
    ]);
    const waiters = await this.userModel
      .find({ _id: { $in: orders.map((o) => o.waiterId) } })
      .select('name')
      .exec();
    const itemById = new Map(items.map((i) => [String(i._id), i]));
    const tableById = new Map(tables.map((t) => [String(t._id), t.name]));
    const orderById = new Map(orders.map((o) => [String(o._id), o]));
    const waiterById = new Map(waiters.map((w) => [String(w._id), w.name]));

    return rows.map((row) => {
      const order = orderById.get(String(row.orderId));
      return {
        ...row.toObject(),
        _id: String(row._id),
        orderId: String(row.orderId),
        orderNumber: orderNumber(row.orderId),
        orderNote: order?.note,
        tableName: tableById.get(String(row.tableId)),
        waiterName: waiterById.get(String(order?.waiterId)),
        items: row.itemIds
          .map((id) => itemById.get(String(id)))
          .filter((i) => i !== undefined)
          .map((i) => ({
            _id: String(i._id),
            name: i.nameSnapshot,
            quantity: i.quantity,
            note: i.note,
            modifiers: i.modifiers,
            cancelled: i.status === OrderItemStatus.CANCELLED,
          })),
      };
    });
  }

  private async move(user: JwtPayload, id: string, next: KitchenStatus) {
    const found = await this.kitchenModel.findOne(docFilter(user, id)).exec();
    if (!found) throw new NotFoundException('Заказ на кухне не найден');
    return restaurantLock.run(String(found.restaurantId), () =>
      this.moveLocked(user, found, next),
    );
  }

  private async moveLocked(
    user: JwtPayload,
    found: KitchenOrderDocument,
    next: KitchenStatus,
  ) {
    const doc = (await this.kitchenModel.findById(found._id).exec()) ?? found;
    // The same tap again, or a retry after a lost answer.
    if (doc.status === next) return doc;
    if (doc.status === KitchenStatus.CANCELLED) {
      throw new BadRequestException('Официант отменил этот заказ');
    }
    if (!NEXT[doc.status].includes(next)) {
      throw new BadRequestException('Этот заказ уже дальше по статусу');
    }

    const now = new Date();
    doc.status = next;
    if (!doc.acceptedAt) {
      doc.acceptedBy = toObjectId(user.userId);
      doc.acceptedAt = now;
    }
    if (next === KitchenStatus.READY) doc.readyAt = now;
    if (next === KitchenStatus.SERVED) doc.servedAt = now;
    await doc.save();

    await this.itemModel
      .updateMany(
        {
          _id: { $in: doc.itemIds },
          status: { $nin: [OrderItemStatus.CANCELLED, OrderItemStatus.SERVED] },
        },
        { $set: { status: ITEM_STATUS[next] } },
      )
      .exec();
    await this.tell(doc);
    return doc;
  }

  /** Everyone's screens, and the waiter whose dishes are waiting. */
  private async tell(doc: KitchenOrderDocument): Promise<void> {
    const rid = String(doc.restaurantId);
    this.events.emitToKitchen(rid, 'KITCHEN_STATUS_CHANGED', doc);
    this.events.emitToRestaurant(rid, 'KITCHEN_STATUS_CHANGED', doc);

    const order = await this.orderModel.findById(doc.orderId).exec();
    if (!order) return;
    // A paid bill is history: its figures do not move with the kitchen.
    if (OPEN_ORDER_STATUSES.includes(order.status)) {
      await this.bill.recalc(order);
    }
    this.events.emitToRestaurant(rid, 'ORDER_UPDATED', {
      orderId: String(order._id),
      order,
    });
    if (doc.status !== KitchenStatus.READY) return;
    const [described] = await this.describe([doc]);
    this.events.emitToRestaurant(rid, 'DISHES_READY', {
      kitchenOrderId: String(doc._id),
      orderId: String(order._id),
      tableId: String(doc.tableId),
      tableName: described.tableName,
      waiterId: String(order.waiterId),
      items: described.items
        .filter((i) => !i.cancelled)
        .map((i) => `${i.quantity}× ${i.name}`),
    });
  }

  accept(user: JwtPayload, id: string) {
    return this.move(user, id, KitchenStatus.ACCEPTED);
  }

  cooking(user: JwtPayload, id: string) {
    return this.move(user, id, KitchenStatus.COOKING);
  }

  ready(user: JwtPayload, id: string) {
    return this.move(user, id, KitchenStatus.READY);
  }

  served(user: JwtPayload, id: string) {
    return this.move(user, id, KitchenStatus.SERVED);
  }
}

function createdAt(row: KitchenOrderDocument): number {
  return (row as unknown as { createdAt: Date }).createdAt.getTime();
}
