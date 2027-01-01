import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { OPEN_ORDER_STATUSES, TableStatus } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { docFilter, tenantFilter, toObjectId } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { Order, OrderDocument } from '../orders/order.schemas';
import { Hall, HallDocument, Table, TableDocument } from './hall-table.schema';
import {
  CreateHallDto,
  CreateTableDto,
  UpdateHallDto,
  UpdateTableDto,
} from './halls.dto';

@Injectable()
export class HallsService {
  constructor(
    @InjectModel(Hall.name) private readonly hallModel: Model<HallDocument>,
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    private readonly audit: AuditService,
    private readonly events: EventsGateway,
  ) {}

  async createHall(user: JwtPayload, dto: CreateHallDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    const doc = await this.hallModel.create({
      name: dto.name,
      sortOrder: dto.sortOrder ?? 0,
      ...tenant,
      isActive: true,
    });
    await this.record(
      user,
      tenant.restaurantId,
      'HALL_CREATE',
      'Hall',
      doc._id,
      { name: doc.name },
    );
    return doc;
  }

  listHalls(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    return this.hallModel
      .find({ ...tenant, isActive: true })
      .sort({ sortOrder: 1 })
      .exec();
  }

  async updateHall(user: JwtPayload, id: string, dto: UpdateHallDto) {
    const doc = await this.hallModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Зал не найден');
    if (dto.isActive === false && doc.isActive) {
      const tables = await this.tableModel
        .find({ hallId: doc._id, isActive: true })
        .select('_id')
        .exec();
      if (await this.hasOpenOrder(tables.map((t) => t._id))) {
        throw new BadRequestException(
          'В этом зале есть открытые заказы, сначала закройте их',
        );
      }
    }
    if (dto.name?.trim()) doc.name = dto.name.trim();
    if (dto.sortOrder !== undefined) doc.sortOrder = dto.sortOrder;
    if (dto.isActive !== undefined) doc.isActive = dto.isActive;
    await doc.save();
    await this.record(user, doc.restaurantId, 'HALL_UPDATE', 'Hall', doc._id, {
      name: doc.name,
      isActive: doc.isActive,
    });
    return doc;
  }

  async createTable(user: JwtPayload, dto: CreateTableDto) {
    const hall = await this.hallModel
      .findOne(docFilter(user, dto.hallId, 'hallId'))
      .exec();
    if (
      !hall ||
      (dto.restaurantId && !hall.restaurantId.equals(dto.restaurantId))
    ) {
      throw new NotFoundException('Зал не найден');
    }
    const name = dto.name.trim();
    await this.assertNameFree(hall.restaurantId, name);
    const doc = await this.tableModel.create({
      name,
      hallId: hall._id,
      organizationId: hall.organizationId,
      restaurantId: hall.restaurantId,
      positionX: dto.positionX ?? 0,
      positionY: dto.positionY ?? 0,
      width: dto.width ?? 80,
      height: dto.height ?? 80,
      seats: dto.seats ?? 4,
      status: TableStatus.FREE,
      isActive: true,
    });
    this.events.emitToRestaurant(
      String(hall.restaurantId),
      'TABLE_CREATED',
      doc,
    );
    await this.record(
      user,
      doc.restaurantId,
      'TABLE_CREATE',
      'Table',
      doc._id,
      { name },
    );
    return doc;
  }

  /** Two tables with one name send dishes to the wrong guests. */
  private async assertNameFree(
    restaurantId: Types.ObjectId,
    name: string,
    exceptId?: Types.ObjectId,
  ) {
    const same = await this.tableModel
      .exists({
        restaurantId,
        name,
        isActive: true,
        ...(exceptId ? { _id: { $ne: exceptId } } : {}),
      })
      .exec();
    if (same) throw new BadRequestException(`Стол «${name}» уже есть`);
  }

  private async hasOpenOrder(tableIds: Types.ObjectId[]): Promise<boolean> {
    const open = await this.orderModel
      .exists({
        tableId: { $in: tableIds },
        status: { $in: OPEN_ORDER_STATUSES },
      })
      .exec();
    return Boolean(open);
  }

  async listTables(user: JwtPayload, restaurantId?: string, hallId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    const q: Record<string, unknown> = { ...tenant, isActive: true };
    if (hallId) q.hallId = toObjectId(hallId, 'hallId');
    const [tables, openOrders] = await Promise.all([
      this.tableModel.find(q).exec(),
      this.orderModel
        .find({ ...tenant, status: { $in: OPEN_ORDER_STATUSES } })
        .select('tableId')
        .lean()
        .exec(),
    ]);
    const orderByTable = new Map(
      openOrders.map((o) => [String(o.tableId), o._id]),
    );
    return tables
      .map((table) => {
        const plain = table.toObject();
        // The orders are the truth; the status on the table can lag behind.
        const openId = orderByTable.get(String(table._id)) ?? null;
        plain.currentOrderId = openId;
        if (openId) plain.status = TableStatus.OCCUPIED;
        else if (plain.status === TableStatus.OCCUPIED) {
          plain.status = TableStatus.FREE;
        }
        return plain;
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
  }

  async updateTable(user: JwtPayload, id: string, dto: UpdateTableDto) {
    const doc = await this.tableModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Стол не найден');
    const closing =
      dto.isActive === false ||
      (dto.status && dto.status !== TableStatus.OCCUPIED);
    if (closing && (await this.hasOpenOrder([doc._id]))) {
      throw new BadRequestException(
        'За этим столом открытый заказ, сначала закройте его',
      );
    }
    const name = dto.name?.trim();
    if (name && name !== doc.name) {
      await this.assertNameFree(doc.restaurantId, name, doc._id);
      doc.name = name;
    }
    const { positionX, positionY, width, height, seats, isActive } = dto;
    doc.set(
      Object.fromEntries(
        Object.entries({
          positionX,
          positionY,
          width,
          height,
          seats,
          isActive,
        }).filter(([, value]) => value !== undefined),
      ),
    );
    if (dto.status) doc.status = dto.status;
    const moveOnly = doc
      .modifiedPaths()
      .every((p) => ['positionX', 'positionY', 'width', 'height'].includes(p));
    await doc.save();
    this.events.emitToRestaurant(
      String(doc.restaurantId),
      'TABLE_UPDATED',
      doc,
    );
    if (!moveOnly) {
      await this.record(
        user,
        doc.restaurantId,
        'TABLE_UPDATE',
        'Table',
        doc._id,
        { name: doc.name, status: doc.status, isActive: doc.isActive },
      );
    }
    return doc;
  }

  private record(
    user: JwtPayload,
    restaurantId: Types.ObjectId,
    action: string,
    entityType: string,
    entityId: Types.ObjectId,
    meta: Record<string, unknown>,
  ) {
    return this.audit.log({
      organizationId: user.organizationId,
      restaurantId,
      userId: user.userId,
      action,
      entityType,
      entityId: String(entityId),
      meta,
    });
  }
}
