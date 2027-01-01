import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';
import {
  PaymentKind,
  PAYMENT_KIND_VALUES,
  PaymentMethod,
} from '../../common/enums';
import type { TenderSums } from '../../common/utils/payments';

export type PaymentDocument = HydratedDocument<Payment>;
export type RefundDocument = HydratedDocument<Refund>;

@Schema({ _id: false })
export class PaymentSplitPart {
  @Prop({ type: String, enum: PaymentMethod, required: true })
  method!: PaymentMethod;

  /** Amount in tiyns. */
  @Prop({ required: true, min: 0 })
  amountTiyns!: number;
}

export const PaymentSplitPartSchema =
  SchemaFactory.createForClass(PaymentSplitPart);

/**
 * What every document owed to the tax register carries.
 *
 * NONE    — nothing to send (fiscalisation off, or a zero amount)
 * MOCK    — non-fiscal slip printed, nothing sent to the OFD
 * PENDING — waiting to be sent; the queue retries until the OFD answers
 * SENT    — accepted by the OFD
 * ERROR   — rejected by the OFD; needs a person to look at it
 */
export const FISCAL_STATUS = {
  NONE: 'NONE',
  MOCK: 'MOCK',
  PENDING: 'PENDING',
  SENT: 'SENT',
  ERROR: 'ERROR',
} as const;
export type FiscalStatus = (typeof FISCAL_STATUS)[keyof typeof FISCAL_STATUS];

@Schema({ _id: false })
export class FiscalFields {
  @Prop({ type: String, default: FISCAL_STATUS.NONE, index: true })
  fiscalStatus!: FiscalStatus;

  // `type` is required on a nullable field: TypeScript emits `Object` for a
  // union, and Mongoose refuses to guess — without it the app fails at boot.
  @Prop({ type: String, trim: true, default: null })
  fiscalReceiptNo!: string | null;

  @Prop({ type: Date, default: null })
  fiscalAt!: Date | null;

  @Prop({ type: String, default: null })
  fiscalError!: string | null;

  @Prop({ type: Number, default: 0 })
  fiscalAttempts!: number;

  /** Requisites returned by the OFD, printed on the receipt. */
  @Prop({ type: Object, default: null })
  fiscalData!: Record<string, unknown> | null;
}

export interface ReceiptBasis extends TenderSums {
  advanceTiyns: number;
}

@Schema({ timestamps: true, collection: 'payments' })
export class Payment extends FiscalFields {
  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Order',
    required: true,
    index: true,
  })
  orderId!: Types.ObjectId;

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

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Shift', default: null })
  shiftId!: Types.ObjectId | null;

  @Prop({ type: String, enum: PaymentMethod, required: true })
  method!: PaymentMethod;

  /** SALE (final settlement) or PREPAY (deposit taken before the check closes). */
  @Prop({
    type: String,
    enum: PAYMENT_KIND_VALUES,
    default: PaymentKind.SALE,
    index: true,
  })
  kind!: PaymentKind;

  /** Amount actually credited to the check, in tiyns (never the tendered amount). */
  @Prop({ required: true, min: 0 })
  amountTiyns!: number;

  /** Cash handed over by the guest, in tiyns (CASH / SPLIT only). */
  @Prop({ type: Number, default: null })
  receivedCashTiyns!: number | null;

  /** Change given back, in tiyns — receivedCash minus the cash part of the payment. */
  @Prop({ type: Number, default: 0, min: 0 })
  changeTiyns!: number;

  @Prop({ type: [PaymentSplitPartSchema], default: [] })
  splits!: PaymentSplitPart[];

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  createdBy!: Types.ObjectId;

  @Prop({ default: false })
  isRefunded!: boolean;

  /**
   * SALE only: what this payment's receipt has to cover, fixed when the bill was
   * settled. Deposits that had their own receipt are listed as an advance.
   */
  @Prop({ type: Object, default: null })
  receiptBasis!: ReceiptBasis | null;

  /** Part of this payment already given back, in tiyns. */
  @Prop({ default: 0, min: 0 })
  refundedTiyns!: number;
}

export const PaymentSchema = SchemaFactory.createForClass(Payment);
// Several PREPAY rows are normal: each top-up of a deposit is its own row, so a
// closed shift is never rewritten.
PaymentSchema.index({ orderId: 1, kind: 1, createdAt: 1 });
PaymentSchema.index({ restaurantId: 1, createdAt: -1 });
PaymentSchema.index({ shiftId: 1 });

@Schema({ _id: false })
export class RefundedItem {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'OrderItem', required: true })
  itemId!: Types.ObjectId;

  @Prop({ required: true })
  nameSnapshot!: string;

  @Prop({ required: true, min: 1 })
  quantity!: number;

  /** Net amount returned for these portions, in tiyns. */
  @Prop({ required: true, min: 0 })
  amountTiyns!: number;
}

export const RefundedItemSchema = SchemaFactory.createForClass(RefundedItem);

/** Money handed back to a guest. One row per payment it came from. */
@Schema({ timestamps: true, collection: 'refunds' })
export class Refund extends FiscalFields {
  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Payment',
    required: true,
    index: true,
  })
  paymentId!: Types.ObjectId;

  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Order',
    required: true,
    index: true,
  })
  orderId!: Types.ObjectId;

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

  /**
   * The payment whose receipt is being reversed. Differs from `paymentId` when a
   * deposit had no receipt of its own and went out on the final one.
   */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Payment', default: null })
  receiptPaymentId!: Types.ObjectId | null;

  /** The shift whose drawer the money left. */
  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Shift',
    default: null,
    index: true,
  })
  shiftId!: Types.ObjectId | null;

  /** Kind of the payment the money came from. */
  @Prop({ type: String, enum: PAYMENT_KIND_VALUES, default: PaymentKind.SALE })
  kind!: PaymentKind;

  /**
   * True when a paid bill is given back. False for a deposit returned before the
   * bill was paid, which was never revenue.
   */
  @Prop({ default: false })
  afterSale!: boolean;

  /** How the money went back; SPLIT is broken down in `splits`. */
  @Prop({ type: String, enum: PaymentMethod, default: PaymentMethod.CASH })
  method!: PaymentMethod;

  @Prop({ type: [PaymentSplitPartSchema], default: [] })
  splits!: PaymentSplitPart[];

  /** Refund amount in tiyns. */
  @Prop({ required: true, min: 0 })
  amountTiyns!: number;

  /**
   * Money on the refund receipt when several rows share it: a deposit without
   * a receipt of its own goes back together with the rest of the bill.
   */
  @Prop({ type: Object, default: null })
  receiptBasis!: TenderSums | null;

  /** Which dishes; empty when the whole bill was returned. */
  @Prop({ type: [RefundedItemSchema], default: [] })
  items!: RefundedItem[];

  @Prop()
  reason?: string;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  createdBy!: Types.ObjectId;
}

export const RefundSchema = SchemaFactory.createForClass(Refund);
RefundSchema.index({ restaurantId: 1, createdAt: -1 });
