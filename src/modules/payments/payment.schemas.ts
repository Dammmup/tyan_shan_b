import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import {
  PaymentKind,
  PAYMENT_KIND_VALUES,
  PaymentMethod,
} from '../../common/enums';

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

@Schema({ timestamps: true, collection: 'payments' })
export class Payment {
  @Prop({ type: Types.ObjectId, ref: 'Order', required: true, index: true })
  orderId!: Types.ObjectId;

  @Prop({
    type: Types.ObjectId,
    ref: 'Organization',
    required: true,
    index: true,
  })
  organizationId!: Types.ObjectId;

  @Prop({
    type: Types.ObjectId,
    ref: 'Restaurant',
    required: true,
    index: true,
  })
  restaurantId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Shift', default: null })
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

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  createdBy!: Types.ObjectId;

  @Prop({ default: false })
  isRefunded!: boolean;

  /**
   * NONE   — fiscalisation switched off for this restaurant
   * MOCK   — non-fiscal slip printed, nothing sent to the OFD
   * SENT   — accepted by the OFD
   * ERROR  — rejected or unreachable; still owed to the OFD, blocks shift close
   */
  @Prop({ type: String, default: 'NONE', index: true })
  fiscalStatus!: string;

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

export const PaymentSchema = SchemaFactory.createForClass(Payment);
// One PREPAY row per order at most; reports and cash-drawer maths rely on it.
PaymentSchema.index(
  { orderId: 1, kind: 1 },
  { unique: true, partialFilterExpression: { kind: PaymentKind.PREPAY } },
);
PaymentSchema.index({ restaurantId: 1, createdAt: -1 });
PaymentSchema.index({ shiftId: 1 });

@Schema({ timestamps: true, collection: 'refunds' })
export class Refund {
  @Prop({ type: Types.ObjectId, ref: 'Payment', required: true, index: true })
  paymentId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Order', required: true, index: true })
  orderId!: Types.ObjectId;

  @Prop({
    type: Types.ObjectId,
    ref: 'Organization',
    required: true,
    index: true,
  })
  organizationId!: Types.ObjectId;

  @Prop({
    type: Types.ObjectId,
    ref: 'Restaurant',
    required: true,
    index: true,
  })
  restaurantId!: Types.ObjectId;

  /** Refund amount in tiyns. */
  @Prop({ required: true, min: 0 })
  amountTiyns!: number;

  @Prop()
  reason?: string;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  createdBy!: Types.ObjectId;
}

export const RefundSchema = SchemaFactory.createForClass(Refund);
