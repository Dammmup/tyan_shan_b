import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  CashOpType,
  OPEN_ORDER_STATUSES,
  ShiftStatus,
} from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { restaurantLock } from '../../common/utils/keyed-lock';
import { docFilter, tenantFilter, toObjectId } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { Table, TableDocument } from '../halls/hall-table.schema';
import { Order, OrderDocument } from '../orders/order.schemas';
import { DrawerService } from '../payments/drawer.service';
import { FiscalService } from '../payments/fiscal.service';
import { FISCAL_STATUS } from '../payments/payment.schemas';
import {
  CashOperation,
  CashOperationDocument,
  Shift,
  ShiftDocument,
} from './shift.schemas';
import { CashOperationDto, CloseShiftDto, OpenShiftDto } from './shifts.dto';

/** How long the person closing the shift waits for the Z-report. */
const Z_REPORT_WAIT_MS = 20_000;

@Injectable()
export class ShiftsService {
  constructor(
    @InjectModel(Shift.name) private readonly shiftModel: Model<ShiftDocument>,
    @InjectModel(CashOperation.name)
    private readonly cashModel: Model<CashOperationDocument>,
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
    private readonly audit: AuditService,
    private readonly events: EventsGateway,
    private readonly drawer: DrawerService,
    private readonly fiscal: FiscalService,
  ) {}

  /** Open bills, split by whether the guest was already given a pre-check. */
  private async openBills(shift: ShiftDocument) {
    const orders = await this.orderModel
      .find({
        restaurantId: shift.restaurantId,
        status: { $in: OPEN_ORDER_STATUSES },
      })
      .sort({ createdAt: 1 })
      .exec();
    const tables = await this.tableModel
      .find({ _id: { $in: orders.map((o) => o.tableId) } })
      .select('name')
      .exec();
    const nameById = new Map(tables.map((t) => [String(t._id), t.name]));
    const rows = orders.map((o) => ({
      orderId: String(o._id),
      tableId: String(o.tableId),
      tableName: nameById.get(String(o.tableId)) || '—',
      totalTiyns: o.totalTiyns,
      prepaidTiyns: o.prepaidTiyns || 0,
      precheckPrintedAt: o.precheckPrintedAt,
    }));
    return {
      // The guest has the bill, so money is on its way: these block a close.
      pending: rows.filter((r) => r.precheckPrintedAt),
      // Guests are still eating: closing over them needs a confirmation.
      seated: rows.filter((r) => !r.precheckPrintedAt),
    };
  }

  /** What stands between the current shift and its close. */
  async closeBlockers(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    const shift = await this.drawer.openShift(tenant.restaurantId);
    if (!shift) {
      return {
        shiftId: null,
        canClose: false,
        pendingOrders: [],
        openOrders: [],
        unsentReceipts: [],
      };
    }
    const [bills, unsent, drawer] = await Promise.all([
      this.openBills(shift),
      this.fiscal.unsent(shift.restaurantId),
      this.drawer.state(shift),
    ]);
    return {
      shiftId: String(shift._id),
      canClose: bills.pending.length === 0,
      pendingOrders: bills.pending,
      openOrders: bills.seated,
      unsentReceipts: unsent,
      drawer,
    };
  }

  async open(user: JwtPayload, dto: OpenShiftDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    const shift = await restaurantLock.run(
      String(tenant.restaurantId),
      async () => {
        if (await this.drawer.openShift(tenant.restaurantId)) {
          throw new BadRequestException('Смена уже открыта');
        }
        return this.shiftModel.create({
          ...tenant,
          openedBy: toObjectId(user.userId),
          status: ShiftStatus.OPEN,
          openingCashTiyns: Math.trunc(dto.openingCashTiyns),
          openedAt: new Date(),
        });
      },
    );
    this.events.emitToRestaurant(String(tenant.restaurantId), 'SHIFT_OPENED', {
      shiftId: String(shift._id),
    });
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: tenant.restaurantId,
      userId: user.userId,
      action: 'SHIFT_OPEN',
      entityType: 'Shift',
      entityId: String(shift._id),
      meta: { openingCashTiyns: shift.openingCashTiyns },
    });
    return shift;
  }

  async current(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    return this.shiftModel
      .findOne({ ...tenant, status: ShiftStatus.OPEN })
      .exec();
  }

  list(user: JwtPayload, restaurantId?: string, limit = 20) {
    const tenant = tenantFilter(user, restaurantId);
    const take = Math.min(Math.max(1, Math.trunc(limit) || 20), 100);
    return this.shiftModel
      .find(tenant)
      .sort({ openedAt: -1 })
      .limit(take)
      .exec();
  }

  /**
   * Count the drawer and close. The shift closes in our books first and the
   * Z-report follows through the same queue as receipts: with no internet it
   * waits there, and goes out in the right order once the connection is back.
   */
  async close(user: JwtPayload, id: string, dto: CloseShiftDto) {
    const found = await this.shiftModel.findOne(docFilter(user, id)).exec();
    if (!found) throw new NotFoundException('Смена не найдена');
    const rid = found.restaurantId;

    // Give receipts that are still on their way a chance to arrive.
    await this.fiscal.settle(rid, 5000);
    const shift = await restaurantLock.run(String(rid), () =>
      this.closeLocked(user, found, dto),
    );
    if (shift.fiscalStatus === FISCAL_STATUS.PENDING) {
      await this.fiscal.settle(rid, Z_REPORT_WAIT_MS);
    }
    const closed = (await this.shiftModel.findById(shift._id).exec()) ?? shift;

    this.events.emitToRestaurant(String(rid), 'SHIFT_CLOSED', {
      shiftId: id,
    });
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: rid,
      userId: user.userId,
      action: 'SHIFT_CLOSE',
      entityType: 'Shift',
      entityId: id,
      meta: {
        expectedCashTiyns: closed.expectedCashTiyns,
        actualCashTiyns: closed.actualCashTiyns,
        discrepancyTiyns: closed.discrepancyTiyns,
        openOrdersAtClose: closed.openOrdersAtClose,
        fiscalStatus: closed.fiscalStatus,
        zReportNumber: closed.fiscalZReportNumber,
        zReportError: closed.fiscalError,
        forced: Boolean(dto.forceWithoutZReport),
      },
    });
    return closed;
  }

  private async closeLocked(
    user: JwtPayload,
    found: ShiftDocument,
    dto: CloseShiftDto,
  ): Promise<ShiftDocument> {
    const shift = await this.shiftModel.findById(found._id).exec();
    if (!shift || shift.status !== ShiftStatus.OPEN) {
      throw new BadRequestException('Смена уже закрыта');
    }

    const bills = await this.openBills(shift);
    if (bills.pending.length) {
      throw new BadRequestException(
        `Смену нельзя закрыть: по столам ${names(bills.pending)} напечатан предчек, но оплата не проведена. Закройте их или отмените заказ.`,
      );
    }
    if (bills.seated.length && !dto.confirmOpenOrders) {
      throw new ConflictException({
        statusCode: 409,
        code: 'OPEN_ORDERS',
        message: `За столами ${names(bills.seated)} ещё сидят гости. Закрыть смену всё равно? Их оплата попадёт в следующую смену.`,
      });
    }
    const unsent = await this.fiscal.unsent(shift.restaurantId, shift._id);
    if (unsent.length && !dto.forceWithoutZReport) {
      throw new ConflictException({
        statusCode: 409,
        code: 'UNSENT_RECEIPTS',
        message: `В ОФД не ушло документов: ${unsent.length}. Можно закрыть смену сейчас: чеки и Z-отчёт уйдут сами, когда появится связь.`,
      });
    }

    const { expectedTiyns } = await this.drawer.state(shift);
    const actual = Math.trunc(dto.actualCashTiyns);
    shift.status = ShiftStatus.CLOSED;
    shift.closedBy = toObjectId(user.userId);
    shift.closedAt = new Date();
    shift.expectedCashTiyns = expectedTiyns;
    shift.actualCashTiyns = actual;
    shift.discrepancyTiyns = expectedTiyns - actual;
    shift.closeNote = dto.closeNote;
    shift.openOrdersAtClose = bills.seated.length;
    shift.fiscalStatus = await this.fiscal.cashOperationStatus(
      shift.restaurantId,
    );
    await shift.save();
    return shift;
  }

  async cashOp(user: JwtPayload, shiftId: string, dto: CashOperationDto) {
    const found = await this.shiftModel
      .findOne(docFilter(user, shiftId))
      .exec();
    if (!found) throw new NotFoundException('Смена не найдена');

    const op = await restaurantLock.run(
      String(found.restaurantId),
      async () => {
        const shift = await this.shiftModel.findById(found._id).exec();
        if (shift?.status !== ShiftStatus.OPEN) {
          throw new BadRequestException('Смена уже закрыта');
        }
        if (dto.clientRequestId) {
          const same = await this.cashModel
            .findOne({
              shiftId: shift._id,
              clientRequestId: dto.clientRequestId,
            })
            .exec();
          if (same) return same;
        }
        const amountTiyns = Math.trunc(dto.amountTiyns);
        if (dto.type === CashOpType.CASH_OUT) {
          await this.drawer.assertEnoughCash(shift, amountTiyns);
        }
        const created = await this.cashModel.create({
          shiftId: shift._id,
          organizationId: shift.organizationId,
          restaurantId: shift.restaurantId,
          type: dto.type,
          amountTiyns,
          reason: dto.reason?.trim(),
          clientRequestId: dto.clientRequestId ?? null,
          createdBy: toObjectId(user.userId),
          // Mirrored to the register, so the cash line of the Z-report matches.
          fiscalStatus: await this.fiscal.cashOperationStatus(
            shift.restaurantId,
          ),
        });
        await this.audit.log({
          organizationId: user.organizationId,
          restaurantId: shift.restaurantId,
          userId: user.userId,
          action: 'SHIFT_CASH_OP',
          entityType: 'CashOperation',
          entityId: String(created._id),
          meta: { type: dto.type, amountTiyns, reason: created.reason },
        });
        return created;
      },
    );
    this.fiscal.kick(found.restaurantId);
    return op;
  }
}

function names(rows: Array<{ tableName: string }>): string {
  return rows.map((r) => r.tableName).join(', ');
}
