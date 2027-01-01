import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { CashOpType, ShiftStatus } from '../../common/enums';
import { formatTenge } from '../../common/utils/money';
import { cashTotalTiyns } from '../../common/utils/payments';
import {
  CashOperation,
  CashOperationDocument,
  Shift,
  ShiftDocument,
} from '../shifts/shift.schemas';
import {
  Payment,
  PaymentDocument,
  Refund,
  RefundDocument,
} from './payment.schemas';

export interface DrawerState {
  openingTiyns: number;
  salesCashTiyns: number;
  refundsCashTiyns: number;
  cashInTiyns: number;
  cashOutTiyns: number;
  /** What should be lying in the drawer right now. */
  expectedTiyns: number;
}

/** The cash drawer of one shift: what came in, what went out, what is left. */
@Injectable()
export class DrawerService {
  constructor(
    @InjectModel(Shift.name) private readonly shiftModel: Model<ShiftDocument>,
    @InjectModel(CashOperation.name)
    private readonly cashModel: Model<CashOperationDocument>,
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Refund.name)
    private readonly refundModel: Model<RefundDocument>,
  ) {}

  openShift(restaurantId: Types.ObjectId): Promise<ShiftDocument | null> {
    return this.shiftModel
      .findOne({ restaurantId, status: ShiftStatus.OPEN })
      .exec();
  }

  async requireOpenShift(
    restaurantId: Types.ObjectId,
    action: string,
  ): Promise<ShiftDocument> {
    const shift = await this.openShift(restaurantId);
    if (!shift) {
      throw new BadRequestException(
        `Смена не открыта, поэтому ${action} нельзя. Откройте смену на кассе.`,
      );
    }
    return shift;
  }

  async state(shift: ShiftDocument): Promise<DrawerState> {
    const [payments, refunds, ops] = await Promise.all([
      this.paymentModel.find({ shiftId: shift._id }).exec(),
      this.refundModel.find({ shiftId: shift._id }).exec(),
      this.cashModel.find({ shiftId: shift._id }).exec(),
    ]);
    const sumOps = (type: CashOpType) =>
      ops
        .filter((o) => o.type === type)
        .reduce((sum, o) => sum + o.amountTiyns, 0);
    const openingTiyns = Math.trunc(shift.openingCashTiyns || 0);
    // Deposits are payment rows too, so cash taken as a deposit is in here.
    const salesCashTiyns = cashTotalTiyns(payments);
    const refundsCashTiyns = cashTotalTiyns(refunds);
    const cashInTiyns = sumOps(CashOpType.CASH_IN);
    const cashOutTiyns = sumOps(CashOpType.CASH_OUT);
    return {
      openingTiyns,
      salesCashTiyns,
      refundsCashTiyns,
      cashInTiyns,
      cashOutTiyns,
      expectedTiyns:
        openingTiyns +
        salesCashTiyns +
        cashInTiyns -
        cashOutTiyns -
        refundsCashTiyns,
    };
  }

  /** Refuse to hand out more cash than the drawer holds on the books. */
  async assertEnoughCash(
    shift: ShiftDocument,
    amountTiyns: number,
  ): Promise<void> {
    if (amountTiyns <= 0) return;
    const { expectedTiyns } = await this.state(shift);
    if (amountTiyns > expectedTiyns) {
      throw new BadRequestException(
        `В кассе по учёту ${formatTenge(expectedTiyns)}, выдать ${formatTenge(amountTiyns)} нельзя. Сначала внесите наличные.`,
      );
    }
  }
}
