import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { toObjectId } from '../../common/utils/tenant';
import { orderNumber } from '../../common/utils/ticket';
import { Table, TableDocument } from '../halls/hall-table.schema';
import { Order, OrderDocument } from '../orders/order.schemas';
import { User, UserDocument } from '../users/user.schema';
import { AuditLog, AuditLogDocument } from './audit-log.schema';

@Injectable()
export class AuditService {
  constructor(
    @InjectModel(AuditLog.name)
    private readonly auditModel: Model<AuditLogDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
  ) {}

  async log(params: {
    organizationId: string | Types.ObjectId;
    restaurantId?: string | Types.ObjectId | null;
    userId?: string | Types.ObjectId | null;
    action: string;
    entityType?: string;
    entityId?: string;
    meta?: Record<string, unknown>;
    ip?: string;
  }): Promise<void> {
    await this.auditModel.create({
      organizationId: new Types.ObjectId(String(params.organizationId)),
      restaurantId: params.restaurantId
        ? new Types.ObjectId(String(params.restaurantId))
        : null,
      userId: params.userId ? new Types.ObjectId(String(params.userId)) : null,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
      meta: params.meta ?? {},
      ip: params.ip,
    });
  }

  /** The latest entries, with names in place of ids. */
  async list(filter: {
    organizationId: string;
    restaurantId: string;
    userId?: string;
    actions?: string[];
    limit?: number;
    skip?: number;
  }) {
    const rows = await this.auditModel
      .find({
        organizationId: new Types.ObjectId(filter.organizationId),
        // Entries of people without a cafe of their own belong to every cafe.
        restaurantId: {
          $in: [new Types.ObjectId(filter.restaurantId), null],
        },
        ...(filter.userId
          ? { userId: toObjectId(filter.userId, 'userId') }
          : {}),
        ...(filter.actions?.length ? { action: { $in: filter.actions } } : {}),
      })
      .sort({ createdAt: -1 })
      .skip(Math.max(0, Math.trunc(filter.skip ?? 0) || 0))
      .limit(Math.min(Math.max(1, Math.trunc(filter.limit ?? 50) || 50), 200))
      .lean()
      .exec();

    const orderIds = rows
      .filter((r) => r.entityType === 'Order' && r.entityId)
      .map((r) => r.entityId as string)
      .filter((id) => Types.ObjectId.isValid(id));
    const [users, orders] = await Promise.all([
      this.userModel
        .find({ _id: { $in: rows.map((r) => r.userId).filter(Boolean) } })
        .select('name')
        .lean()
        .exec(),
      this.orderModel
        .find({ _id: { $in: orderIds } })
        .select('tableId')
        .lean()
        .exec(),
    ]);
    const tables = await this.tableModel
      .find({ _id: { $in: orders.map((o) => o.tableId) } })
      .select('name')
      .lean()
      .exec();
    const userName = new Map(users.map((u) => [String(u._id), u.name]));
    const tableName = new Map(tables.map((t) => [String(t._id), t.name]));
    const orderTable = new Map(
      orders.map((o) => [String(o._id), tableName.get(String(o.tableId))]),
    );

    return rows.map((r) => {
      const isOrder = r.entityType === 'Order' && r.entityId;
      const named = r.meta?.name;
      return {
        ...r,
        _id: String(r._id),
        userName: userName.get(String(r.userId)) ?? null,
        entityName: isOrder
          ? `№${orderNumber(r.entityId)}${orderTable.get(r.entityId as string) ? ` · ${orderTable.get(r.entityId as string)}` : ''}`
          : typeof named === 'string'
            ? named
            : null,
      };
    });
  }
}
