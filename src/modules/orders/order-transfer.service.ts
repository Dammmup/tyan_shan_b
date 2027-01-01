import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  ACTIVE_KITCHEN_STATUSES,
  OPEN_ORDER_STATUSES,
  OrderItemStatus,
  OrderStatus,
} from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { canManageSentItems } from '../../common/role-permissions';
import { toObjectId } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { Table, TableDocument } from '../halls/hall-table.schema';
import {
  KitchenOrder,
  KitchenOrderDocument,
} from '../kitchen/kitchen-order.schema';
import { DepositsService } from '../payments/deposits.service';
import { DrawerService } from '../payments/drawer.service';
import { BillService } from './bill.service';
import {
  Order,
  OrderDocument,
  OrderItem,
  OrderItemDocument,
} from './order.schemas';
import { TransferOrderDto } from './orders.dto';
import { OrdersService } from './orders.service';
import { TableStateService } from './table-state.service';

/**
 * Moving guests and dishes between tables.
 *
 * When everything goes to a free table, the order itself moves: same bill, same
 * deposit, same discount, same pre-check. Otherwise dishes move to another bill,
 * and if that empties the first one, its deposit and discount follow them.
 */
@Injectable()
export class OrderTransferService {
  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
    @InjectModel(KitchenOrder.name)
    private readonly kitchenModel: Model<KitchenOrderDocument>,
    private readonly orders: OrdersService,
    private readonly bill: BillService,
    private readonly tables: TableStateService,
    private readonly deposits: DepositsService,
    private readonly drawer: DrawerService,
    private readonly events: EventsGateway,
    private readonly audit: AuditService,
  ) {}

  async transfer(user: JwtPayload, orderId: string, dto: TransferOrderDto) {
    const targetId = await this.orders.change(user, orderId, (source) =>
      this.run(user, source, dto),
    );
    return {
      source: await this.orders.getById(user, orderId),
      target: await this.orders.getById(user, targetId),
    };
  }

  private async run(
    user: JwtPayload,
    source: OrderDocument,
    dto: TransferOrderDto,
  ): Promise<string> {
    OrdersService.assertOpen(source);
    const table = await this.tableModel
      .findOne({
        _id: toObjectId(dto.targetTableId),
        restaurantId: source.restaurantId,
        isActive: true,
      })
      .exec();
    if (!table) throw new NotFoundException('Стол не найден');
    if (String(table._id) === String(source.tableId)) {
      throw new BadRequestException('Это тот же самый стол');
    }
    const target = await this.orderModel
      .findOne({
        tableId: table._id,
        restaurantId: source.restaurantId,
        status: { $in: OPEN_ORDER_STATUSES },
      })
      .sort({ createdAt: -1 })
      .exec();
    if (target && !canManageSentItems(user.role)) {
      throw new ForbiddenException(
        'Официант может переносить только на свободный стол',
      );
    }

    const all = await this.itemModel
      .find({ orderId: source._id, status: { $ne: OrderItemStatus.CANCELLED } })
      .exec();
    const moving = this.pick(all, dto.itemIds);
    const everything = moving.length === all.length;

    if (everything && !target) {
      await this.moveOrder(source, table);
      await this.report(user, source, source, table, moving);
      return String(source._id);
    }

    // Taking dishes off a bill the guest has seen makes it smaller, exactly
    // like cancelling them would.
    await this.bill.assertMayReduce(user, source);
    const into = target ?? (await this.openAt(user, source, table));
    await this.moveDishes(source, into, table, moving);
    if (everything) await this.mergeInto(user, source, into);
    else await this.bill.recalc(source);
    await this.bill.recalc(into);
    await this.report(user, source, into, table, moving);
    return String(into._id);
  }

  private pick(
    all: OrderItemDocument[],
    itemIds?: string[],
  ): OrderItemDocument[] {
    if (!itemIds?.length) {
      if (!all.length) throw new BadRequestException('В заказе нет блюд');
      return all;
    }
    const wanted = new Set(itemIds);
    const picked = all.filter((i) => wanted.has(String(i._id)));
    if (picked.length !== wanted.size) {
      throw new BadRequestException('Некоторых блюд в заказе уже нет');
    }
    if (
      picked.length < all.length &&
      picked.some((i) => i.status === OrderItemStatus.SERVED)
    ) {
      throw new BadRequestException(
        'Поданные блюда можно перенести только вместе со всем заказом',
      );
    }
    return picked;
  }

  /** The party changes tables: nothing about the bill changes. */
  private async moveOrder(
    order: OrderDocument,
    table: TableDocument,
  ): Promise<void> {
    const from = order.tableId;
    order.tableId = table._id;
    order.hallId = table.hallId;
    await order.save();
    await this.kitchenModel
      .updateMany(
        { orderId: order._id, status: { $in: ACTIVE_KITCHEN_STATUSES } },
        { $set: { tableId: table._id } },
      )
      .exec();
    await this.tables.occupy(table, order._id);
    await this.tables.release(from, order._id);
  }

  private async openAt(
    user: JwtPayload,
    source: OrderDocument,
    table: TableDocument,
  ): Promise<OrderDocument> {
    const shift = await this.drawer.openShift(source.restaurantId);
    const order = await this.orderModel.create({
      organizationId: source.organizationId,
      restaurantId: source.restaurantId,
      hallId: table.hallId,
      tableId: table._id,
      waiterId: toObjectId(user.userId),
      shiftId: shift?._id ?? source.shiftId,
      status: OrderStatus.OPEN,
      guests: 1,
    });
    await this.tables.occupy(table, order._id);
    return order;
  }

  private async moveDishes(
    source: OrderDocument,
    into: OrderDocument,
    table: TableDocument,
    moving: OrderItemDocument[],
  ): Promise<void> {
    const ids = moving.map((i) => i._id);
    const moved = new Set(ids.map(String));
    await this.itemModel
      .updateMany({ _id: { $in: ids } }, { $set: { orderId: into._id } })
      .exec();

    const tickets = await this.kitchenModel
      .find({
        orderId: source._id,
        status: { $in: ACTIVE_KITCHEN_STATUSES },
        itemIds: { $in: ids },
      })
      .exec();
    for (const ticket of tickets) {
      const going = ticket.itemIds.filter((id) => moved.has(String(id)));
      const staying = ticket.itemIds.filter((id) => !moved.has(String(id)));
      if (!staying.length) {
        ticket.orderId = into._id;
        ticket.tableId = table._id;
        await ticket.save();
        continue;
      }
      ticket.itemIds = staying;
      await ticket.save();
      await this.kitchenModel.create({
        orderId: into._id,
        subOrderId: ticket.subOrderId,
        organizationId: ticket.organizationId,
        restaurantId: ticket.restaurantId,
        tableId: table._id,
        productionCenter: ticket.productionCenter,
        status: ticket.status,
        itemIds: going,
        acceptedBy: ticket.acceptedBy,
        acceptedAt: ticket.acceptedAt,
        readyAt: ticket.readyAt,
      });
    }
  }

  /** The first bill is empty now: its money and discount join the other one. */
  private async mergeInto(
    user: JwtPayload,
    source: OrderDocument,
    into: OrderDocument,
  ): Promise<void> {
    await this.deposits.moveTo(source, into);
    if (!into.discountId && !into.discountTiyns && source.discountTiyns > 0) {
      // Keep the amount the guests were promised; re-applying a percentage
      // here would also discount the dishes that were already on that bill.
      into.discountTiyns = source.discountTiyns;
    }
    into.guests = (into.guests || 0) + (source.guests || 0);
    await into.save();

    source.status = OrderStatus.CANCELLED;
    source.cancelledAt = new Date();
    source.cancelledBy = toObjectId(user.userId);
    source.cancelledTotalTiyns = 0;
    source.mergedIntoOrderId = into._id;
    source.subtotalTiyns = 0;
    source.discountTiyns = 0;
    source.discountId = null;
    source.serviceChargeTiyns = 0;
    source.totalTiyns = 0;
    await source.save();
    await this.tables.release(source.tableId, source._id);
  }

  private async report(
    user: JwtPayload,
    source: OrderDocument,
    target: OrderDocument,
    table: TableDocument,
    moving: OrderItemDocument[],
  ): Promise<void> {
    const rid = String(source.restaurantId);
    const payload = {
      fromOrderId: String(source._id),
      toOrderId: String(target._id),
      itemIds: moving.map((i) => String(i._id)),
      targetTableId: String(table._id),
    };
    this.events.emitToRestaurant(rid, 'ORDER_TRANSFERRED', payload);
    this.events.emitToKitchen(rid, 'KITCHEN_ORDER_UPDATED', {
      orderId: String(target._id),
    });
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: source.restaurantId,
      userId: user.userId,
      action: 'ORDER_TRANSFER',
      entityType: 'Order',
      entityId: String(source._id),
      meta: {
        ...payload,
        targetTable: table.name,
        depositTiyns: target.prepaidTiyns || 0,
      },
    });
  }
}
