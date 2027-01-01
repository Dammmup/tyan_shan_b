import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';
import { CashOpType, ShiftStatus } from '../../common/enums';
import {
  FISCAL_STATUS,
  FiscalFields,
  type FiscalStatus,
} from '../payments/payment.schemas';

export type ShiftDocument = HydratedDocument<Shift>;
export type CashOperationDocument = HydratedDocument<CashOperation>;

@Schema({ timestamps: true, collection: 'shifts' })
export class Shift {
  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Organization',
    required: true,
    index: true,
  })
  organizationId!: Types.ObjectId;

  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Restaurant',
    required: true,
    index: true,
  })
  restaurantId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  openedBy!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', default: null })
  closedBy!: Types.ObjectId | null;

  @Prop({
    type: String,
    enum: ShiftStatus,
    default: ShiftStatus.OPEN,
    index: true,
  })
  status!: ShiftStatus;

  /** Opening float in tiyns. */
  @Prop({ required: true, min: 0, default: 0 })
  openingCashTiyns!: number;

  /** Expected cash at close in tiyns. */
  @Prop({ type: Number, default: null })
  expectedCashTiyns!: number | null;

  /** Actual counted cash in tiyns. */
  @Prop({ type: Number, default: null })
  actualCashTiyns!: number | null;

  /** expected - actual (can be negative). */
  @Prop({ type: Number, default: null })
  discrepancyTiyns!: number | null;

  @Prop({ type: Date, default: () => new Date() })
  openedAt!: Date;

  @Prop({ type: Date, default: null })
  closedAt!: Date | null;

  @Prop()
  closeNote?: string;

  /**
   * Where the Z-report stands: NONE (nothing to send), PENDING (the queue will
   * send it), SENT, or ERROR (rejected, needs a person).
   */
  @Prop({ type: String, default: FISCAL_STATUS.NONE, index: true })
  fiscalStatus!: FiscalStatus;

  /** Bills still open when the shift was closed over them. */
  @Prop({ default: 0 })
  openOrdersAtClose!: number;

  /** Z-report number returned by the OFD when the fiscal shift was closed. */
  @Prop({ type: String, trim: true, default: null })
  fiscalZReportNumber!: string | null;

  @Prop({ type: String, trim: true, default: null })
  fiscalShiftNumber!: string | null;

  @Prop({ type: Date, default: null })
  fiscalClosedAt!: Date | null;

  /** Set when the Z-report failed and the shift was closed anyway. */
  @Prop({ type: String, default: null })
  fiscalError!: string | null;
}

export const ShiftSchema = SchemaFactory.createForClass(Shift);
ShiftSchema.index({ restaurantId: 1, status: 1 });
// The database itself refuses a second open shift in the same restaurant.
ShiftSchema.index(
  { status: 1, restaurantId: 1 },
  {
    name: 'one_open_shift',
    unique: true,
    partialFilterExpression: { status: ShiftStatus.OPEN },
  },
);

@Schema({ timestamps: true, collection: 'cash_operations' })
export class CashOperation extends FiscalFields {
  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Shift',
    required: true,
    index: true,
  })
  shiftId!: Types.ObjectId;

  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Organization',
    required: true,
    index: true,
  })
  organizationId!: Types.ObjectId;

  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Restaurant',
    required: true,
    index: true,
  })
  restaurantId!: Types.ObjectId;

  @Prop({ type: String, enum: CashOpType, required: true })
  type!: CashOpType;

  /** Amount in tiyns. */
  @Prop({ required: true, min: 0 })
  amountTiyns!: number;

  @Prop()
  reason?: string;

  /** Sent by the client so a repeated tap does not move the money twice. */
  @Prop({ type: String, default: null })
  clientRequestId!: string | null;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  createdBy!: Types.ObjectId;
}

export const CashOperationSchema = SchemaFactory.createForClass(CashOperation);
