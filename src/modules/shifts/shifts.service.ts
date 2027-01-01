import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { CashOpType, OrderStatus, ShiftStatus } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { tenantFilter, toObjectId } from '../../common/utils/tenant';
import { cashTotalTiyns } from '../../common/utils/payments';
import { AuditService } from '../audit/audit.service';
import { Table, TableDocument } from '../halls/hall-table.schema';
import { Order, OrderDocument } from '../orders/order.schemas';
import { FiscalService } from '../payments/fiscal.service';
import { Payment, PaymentDocument } from '../payments/payment.schemas';
import {
  CashOperation,
  CashOperationDocument,
  Shift,
  ShiftDocument,
} from './shift.schemas';
import { CashOperationDto, CloseShiftDto, OpenShiftDto } from './shifts.dto';

@Injectable()
export class ShiftsService {
  constructor(
    @InjectModel(Shift.name) private readonly shiftModel: Model<ShiftDocument>,
    @InjectModel(CashOperation.name)
    private readonly cashModel: Model<CashOperationDocument>,
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Table.name) private readonly tableModel: Model<TableDocument>,
    private readonly audit: AuditService,
    private readonly fiscal: FiscalService,
  ) {}

  /** Statuses an order can sit in while the guest is still at the table. */
  private static readonly OPEN_STATUSES = [
    OrderStatus.OPEN,
    OrderStatus.IN_PROGRESS,
    OrderStatus.READY,
    OrderStatus.SERVED,
  ];

  /**
   * Tables the guest has already asked the bill for but nobody recorded how it
   * was paid. Money is in flight, so the shift must not be closed over them.
   * A table that is merely open (guests still eating) does not block a close.
   */
  private async pendingSettlementOrders(shift: ShiftDocument) {
    const orders = await this.orderModel
      .find({
        restaurantId: shift.restaurantId,
        status: { $in: ShiftsService.OPEN_STATUSES },
        precheckPrintedAt: { $ne: null },
      })
      .sort({ precheckPrintedAt: 1 })
      .exec();
    if (!orders.length) return [];

    const tables = await this.tableModel
      .find({ _id: { $in: orders.map((o) => o.tableId) } })
      .select('name')
      .exec();
    const nameById = new Map(tables.map((t) => [String(t._id), t.name]));
    return orders.map((o) => ({
      orderId: String(o._id),
      tableId: String(o.tableId),
      tableName: nameById.get(String(o.tableId)) || String(o.tableId).slice(-4),
      totalTiyns: o.totalTiyns,
      precheckPrintedAt: o.precheckPrintedAt,
    }));
  }

  /** What blocks closing the current shift right now (empty = ready to close). */
  async closeBlockers(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    const shift = await this.shiftModel
      .findOne({ ...tenant, status: ShiftStatus.OPEN })
      .exec();
    if (!shift) return { shiftId: null, canClose: false, pendingOrders: [] };
    const [pendingOrders, unsent] = await Promise.all([
      this.pendingSettlementOrders(shift),
      this.fiscal.unsentReceipts(shift.restaurantId, shift._id),
    ]);
    return {
      shiftId: String(shift._id),
      canClose: pendingOrders.length === 0 && unsent.length === 0,
      pendingOrders,
      unsentReceipts: unsent.map((p) => ({
        paymentId: String(p._id),
        orderId: String(p.orderId),
        amountTiyns: p.amountTiyns,
        error: p.fiscalError,
        attempts: p.fiscalAttempts,
      })),
    };
  }

  async open(user: JwtPayload, dto: OpenShiftDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    const existing = await this.shiftModel
      .findOne({ ...tenant, status: ShiftStatus.OPEN })
      .exec();
    if (existing) {
      throw new BadRequestException('Shift already open');
    }
    const shift = await this.shiftModel.create({
      ...tenant,
      openedBy: toObjectId(user.userId),
      status: ShiftStatus.OPEN,
      openingCashTiyns: Math.trunc(dto.openingCashTiyns),
      openedAt: new Date(),
    });
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: tenant.restaurantId,
      userId: user.userId,
      action: 'SHIFT_OPEN',
      entityType: 'Shift',
      entityId: String(shift._id),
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
    const take = Math.min(Math.max(1, Math.trunc(limit) || 20), 50);
    return this.shiftModel
      .find(tenant)
      .sort({ openedAt: -1 })
      .limit(take)
      .exec();
  }

  async close(user: JwtPayload, id: string, dto: CloseShiftDto) {
    const shift = await this.shiftModel
      .findOne({
        _id: toObjectId(id),
        organizationId: toObjectId(user.organizationId),
        status: ShiftStatus.OPEN,
      })
      .exec();
    if (!shift) throw new NotFoundException('Open shift not found');

    const pending = await this.pendingSettlementOrders(shift);
    if (pending.length) {
      const list = pending.map((p) => p.tableName).join(', ');
      throw new BadRequestException(
        `Смену нельзя закрыть: по столам ${list} напечатан предчек, но оплата не проведена. Закройте их или отмените заказ.`,
      );
    }

    // Money taken but never accepted by the OFD is money the state has not been
    // told about. Closing over it would bake the gap into the Z-report.
    const unsent = await this.fiscal.unsentReceipts(
      shift.restaurantId,
      shift._id,
    );
    if (unsent.length) {
      throw new BadRequestException(
        `Смену нельзя закрыть: ${unsent.length} чек(ов) не ушли в ОФД. Повторите отправку на экране кассы.`,
      );
    }

    // Prepayments are Payment rows too, so this already covers deposits taken
    // in cash; SPLIT rows are expanded into their real tender parts.
    const payments = await this.paymentModel
      .find({ shiftId: shift._id })
      .exec();
    const cashSales = cashTotalTiyns(payments);

    const ops = await this.cashModel.find({ shiftId: shift._id }).exec();
    const cashIn = ops
      .filter((o) => o.type === CashOpType.CASH_IN)
      .reduce((s, o) => s + o.amountTiyns, 0);
    const cashOut = ops
      .filter((o) => o.type === CashOpType.CASH_OUT)
      .reduce((s, o) => s + o.amountTiyns, 0);

    const expected =
      Math.trunc(shift.openingCashTiyns) + cashSales + cashIn - cashOut;
    const actual = Math.trunc(dto.actualCashTiyns);

    // Closing the POS shift and closing the fiscal shift are one action: the
    // Z-report is what actually hands the shift totals to the OFD, and through
    // it to the tax authority. If it fails the shift stays open, unless the
    // manager explicitly forces it — which is recorded on the shift.
    const z = await this.fiscal.closeFiscalShift(shift.restaurantId);
    if (!z.ok && !dto.forceWithoutZReport) {
      throw new BadRequestException(
        `Z-отчёт не прошёл: ${z.error}. Смена не закрыта. Повторите позже или закройте принудительно и закройте смену в кабинете ОФД.`,
      );
    }

    shift.status = ShiftStatus.CLOSED;
    shift.closedBy = toObjectId(user.userId);
    shift.closedAt = new Date();
    shift.expectedCashTiyns = expected;
    shift.actualCashTiyns = actual;
    shift.discrepancyTiyns = expected - actual;
    shift.closeNote = dto.closeNote;
    shift.fiscalZReportNumber = z.ok ? (z.reportNumber ?? null) : null;
    shift.fiscalShiftNumber = z.ok ? (z.shiftNumber ?? null) : null;
    shift.fiscalClosedAt = z.ok && !z.skipped ? new Date() : null;
    shift.fiscalError = z.ok ? null : (z.error ?? 'Z-отчёт не выполнен');
    await shift.save();

    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: shift.restaurantId,
      userId: user.userId,
      action: 'SHIFT_CLOSE',
      entityType: 'Shift',
      entityId: id,
      meta: {
        expectedCashTiyns: expected,
        actualCashTiyns: actual,
        discrepancyTiyns: shift.discrepancyTiyns,
        zReportNumber: shift.fiscalZReportNumber,
        zReportSkipped: z.skipped,
        zReportError: shift.fiscalError,
        forced: Boolean(dto.forceWithoutZReport && !z.ok),
      },
    });
    return shift;
  }

  async cashOp(user: JwtPayload, shiftId: string, dto: CashOperationDto) {
    const shift = await this.shiftModel
      .findOne({
        _id: toObjectId(shiftId),
        organizationId: toObjectId(user.organizationId),
        status: ShiftStatus.OPEN,
      })
      .exec();
    if (!shift) throw new NotFoundException('Open shift not found');

    const op = await this.cashModel.create({
      shiftId: shift._id,
      organizationId: shift.organizationId,
      restaurantId: shift.restaurantId,
      type: dto.type,
      amountTiyns: Math.trunc(dto.amountTiyns),
      reason: dto.reason,
      createdBy: toObjectId(user.userId),
    });

    // Mirror it to the register so the cash line of the Z-report matches ours.
    const mirrored = await this.fiscal.registerCashOperation(
      shift.restaurantId,
      dto.type === CashOpType.CASH_IN ? 'IN' : 'OUT',
      op.amountTiyns,
    );

    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: shift.restaurantId,
      userId: user.userId,
      action: 'SHIFT_CASH_OP',
      entityType: 'CashOperation',
      entityId: String(op._id),
      meta: {
        type: dto.type,
        amountTiyns: op.amountTiyns,
        mirroredToRegister: mirrored.ok,
        registerError: mirrored.ok ? undefined : mirrored.error,
      },
    });
    return { ...op.toObject(), mirroredToRegister: mirrored.ok };
  }
}
