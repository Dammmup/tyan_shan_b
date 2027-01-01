import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { OrderItemStatus } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { toObjectId } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { DrawerService } from '../payments/drawer.service';
import { BillService } from './bill.service';
import { KitchenTicketService } from './kitchen-ticket.service';
import { OrderItem, OrderItemDocument } from './order.schemas';
import { CreateSubOrderDto } from './orders.dto';
import { OrdersService } from './orders.service';

/** What the waiter does with the kitchen: send dishes, pick up ready ones. */
@Injectable()
export class OrderKitchenService {
  constructor(
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    private readonly orders: OrdersService,
    private readonly bill: BillService,
    private readonly tickets: KitchenTicketService,
    private readonly drawer: DrawerService,
    private readonly events: EventsGateway,
    private readonly audit: AuditService,
  ) {}

  send(user: JwtPayload, orderId: string, dto: CreateSubOrderDto) {
    return this.orders.change(user, orderId, async (order) => {
      OrdersService.assertOpen(order);
      await this.drawer.requireOpenShift(
        order.restaurantId,
        'отправить заказ на кухню',
      );
      const batches = await this.tickets.send(user, order, dto.itemIds);
      await this.bill.recalc(order);
      this.events.emitToRestaurant(
        String(order.restaurantId),
        'ORDER_UPDATED',
        { orderId, order },
      );
      await this.audit.log({
        organizationId: user.organizationId,
        restaurantId: order.restaurantId,
        userId: user.userId,
        action: 'ORDER_SUBORDER',
        entityType: 'Order',
        entityId: orderId,
        meta: { tickets: batches.length },
      });
      return { order, batches };
    });
  }

  served(user: JwtPayload, orderId: string, itemIds?: string[]) {
    return this.orders.change(user, orderId, async (order) => {
      OrdersService.assertOpen(order);
      const ready = await this.itemModel
        .find({
          orderId: order._id,
          status: OrderItemStatus.READY,
          ...(itemIds?.length
            ? { _id: { $in: itemIds.map((id) => toObjectId(id)) } }
            : {}),
        })
        .exec();
      if (!ready.length) {
        throw new BadRequestException('Готовых блюд по заказу нет');
      }
      await this.tickets.markServed(
        order,
        ready.map((i) => i._id),
      );
      await this.bill.recalc(order);
      this.events.emitToRestaurant(
        String(order.restaurantId),
        'ORDER_UPDATED',
        { orderId, order },
      );
      return { order, served: ready.length };
    });
  }
}
