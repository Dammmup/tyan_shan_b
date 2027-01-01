import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';

export type RestaurantDocument = HydratedDocument<Restaurant>;

/** НДС в Казахстане с 1 января 2026 года (Налоговый кодекс, K2500000214). */
export const DEFAULT_VAT_PERCENT = 16;

export const PREPAYMENT_RECEIPT_MODES = ['SEPARATE', 'WITH_FINAL'] as const;
export type PrepaymentReceiptMode = (typeof PREPAYMENT_RECEIPT_MODES)[number];

@Schema({ _id: false })
export class FiscalConfig {
  /** off | mock | webkassa */
  @Prop({ default: 'mock' })
  mode!: string;

  @Prop({ trim: true, default: '' })
  apiUrl!: string;

  @Prop({ trim: true, default: '' })
  login!: string;

  @Prop({ trim: true, default: '' })
  password!: string;

  /** CashboxUniqueNumber from Webkassa cabinet */
  @Prop({ trim: true, default: '' })
  cashboxUniqueNumber!: string;

  /** Optional X-API-KEY if provider uses key auth */
  @Prop({ trim: true, default: '' })
  apiKey!: string;

  /** VAT registered? A cafe on the simplified regime is not. */
  @Prop({ default: false })
  vatEnabled!: boolean;

  /** VAT rate in percent, used only when vatEnabled. 16% since 1 Jan 2026. */
  @Prop({ default: DEFAULT_VAT_PERCENT })
  taxPercent!: number;

  /**
   * WITH_FINAL — no receipt for a deposit, the final one covers the whole bill
   * SEPARATE   — a deposit gets its own receipt the moment it is taken
   */
  @Prop({
    type: String,
    enum: PREPAYMENT_RECEIPT_MODES,
    default: 'WITH_FINAL',
  })
  prepaymentReceipt!: PrepaymentReceiptMode;

  /**
   * Endpoint paths, overridable because Webkassa cabinets are issued against
   * different API generations. Empty means "use the client default".
   */
  @Prop({ trim: true, default: '' })
  checkPath!: string;

  @Prop({ trim: true, default: '' })
  zReportPath!: string;

  @Prop({ trim: true, default: '' })
  xReportPath!: string;

  @Prop({ trim: true, default: '' })
  moneyOperationPath!: string;

  /** Requisites learned from the last successful receipt, printed on every check. */
  @Prop({ trim: true, default: '' })
  cashboxRegistrationNumber!: string;

  @Prop({ trim: true, default: '' })
  taxPayerBin!: string;

  @Prop({ trim: true, default: '' })
  taxPayerName!: string;

  @Prop({ trim: true, default: '' })
  ofdName!: string;
}

export const FiscalConfigSchema = SchemaFactory.createForClass(FiscalConfig);

export const BILL_EDIT_ROLES = ['SENIOR_WAITER', 'MANAGER', 'OWNER'] as const;
export type BillEditRole = (typeof BILL_EDIT_ROLES)[number];

/** Largest discount each role may give, percent of the bill. */
@Schema({ _id: false })
export class DiscountLimits {
  @Prop({ default: 10, min: 0, max: 100 })
  SENIOR_WAITER!: number;

  @Prop({ default: 10, min: 0, max: 100 })
  CASHIER!: number;

  @Prop({ default: 30, min: 0, max: 100 })
  MANAGER!: number;
}

export const DiscountLimitsSchema =
  SchemaFactory.createForClass(DiscountLimits);

/** House rules the owner decides; the defaults are the cautious ones. */
@Schema({ _id: false })
export class RestaurantPolicy {
  /**
   * Lowest role that may still remove dishes, cancel the order or change the
   * discount once the guest has been shown the pre-check.
   */
  @Prop({ type: String, enum: BILL_EDIT_ROLES, default: 'MANAGER' })
  billEditMinRole!: BillEditRole;

  @Prop({ type: DiscountLimitsSchema, default: () => ({}) })
  discountLimits!: DiscountLimits;

  /** Round the bill to whole tenge; there is no smaller coin. */
  @Prop({ default: true })
  roundToTenge!: boolean;
}

export const RestaurantPolicySchema =
  SchemaFactory.createForClass(RestaurantPolicy);

@Schema({ timestamps: true, collection: 'restaurants' })
export class Restaurant {
  @Prop({ required: true, trim: true })
  name!: string;

  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Organization',
    required: true,
    index: true,
  })
  organizationId!: Types.ObjectId;

  @Prop({ default: true })
  isActive!: boolean;

  @Prop()
  address?: string;

  @Prop({ default: 'Asia/Almaty' })
  timezone!: string;

  /** Service charge percent applied after discount (cafe policy). */
  @Prop({ default: 10 })
  serviceChargePercent!: number;

  @Prop({ type: RestaurantPolicySchema, default: () => ({}) })
  policy!: RestaurantPolicy;

  @Prop({ type: FiscalConfigSchema, default: () => ({ mode: 'mock' }) })
  fiscal!: FiscalConfig;
}

export const RestaurantSchema = SchemaFactory.createForClass(Restaurant);
RestaurantSchema.index({ organizationId: 1, name: 1 });
