import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { TableStatus } from '../../common/enums';
import { EventsGateway } from '../events/events.gateway';
import { Table, TableDocument } from '../halls/hall-table.schema';

/** Keeps the floor plan in step with the orders sitting on it. */
@Injectable()
export class TableStateService {
  constructor(
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
    private readonly events: EventsGateway,
  ) {}

  async occupy(
    table: TableDocument | Types.ObjectId,
    orderId: Types.ObjectId,
  ): Promise<void> {
    const id = table instanceof Types.ObjectId ? table : table._id;
    const updated = await this.tableModel
      .findOneAndUpdate(
        {
          _id: id,
          $or: [
            { status: { $ne: TableStatus.OCCUPIED } },
            { currentOrderId: { $ne: orderId } },
          ],
        },
        { $set: { status: TableStatus.OCCUPIED, currentOrderId: orderId } },
        { returnDocument: 'after' },
      )
      .exec();
    if (updated) this.announce(updated);
  }

  /**
   * Free the table this order was sitting at. Someone may have been seated
   * there since, so the table is released only while it still shows this order.
   */
  async release(tableId: Types.ObjectId, orderId: Types.ObjectId) {
    const updated = await this.tableModel
      .findOneAndUpdate(
        { _id: tableId, currentOrderId: { $in: [orderId, null] } },
        { $set: { status: TableStatus.FREE, currentOrderId: null } },
        { returnDocument: 'after' },
      )
      .exec();
    if (updated) this.announce(updated);
  }

  private announce(table: TableDocument) {
    this.events.emitToRestaurant(String(table.restaurantId), 'TABLE_UPDATED', {
      _id: String(table._id),
      tableId: String(table._id),
      status: table.status,
      currentOrderId: table.currentOrderId
        ? String(table.currentOrderId)
        : null,
    });
  }
}
