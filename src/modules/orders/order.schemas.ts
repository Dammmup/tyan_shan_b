import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';
import {
  OrderItemStatus,
  OrderStatus,
  ProductionCenter,
  PRODUCTION_CENTER_VALUES,
  TENDERS,
} from '../../common/enums';
import type { Tender } from '../../common/enums';

export type OrderDocument = HydratedDocument<Order>;
export type OrderItemDocument = HydratedDocument<OrderItem>;
export type SubOrderDocument = HydratedDocument<SubOrder>;

@Schema({ _id: false })
export class OrderItemModifierSnapshot {
  @Prop({ type: SchemaTypes.ObjectId })
  modifierId!: Types.ObjectId;

  @Prop({ required: true })
  nameSnapshot!: string;

  @Prop({ required: true, min: 0 })
  priceSnapshot!: number;
}

export const OrderItemModifierSnapshotSchema = SchemaFactory.createForClass(
  OrderItemModifierSnapshot,
);

@Schema({ timestamps: true, collection: 'order_items' })
export class OrderItem {
  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Order',
    required: true,
    index: true,
  })
  orderId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'SubOrder', default: null })
  subOrderId!: Types.ObjectId | null;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Product', required: true })
  productId!: Types.ObjectId;

  @Prop({ required: true })
  nameSnapshot!: string;

  /** Unit price in tiyns (product + modifiers), server-calculated. */
  @Prop({ required: true, min: 0 })
  priceSnapshot!: number;

  @Prop({ required: true, min: 1, default: 1 })
  quantity!: number;

  /** Line total in tiyns. */
  @Prop({ required: true, min: 0 })
  lineTotalTiyns!: number;

  @Prop({ type: [OrderItemModifierSnapshotSchema], default: [] })
  modifiers!: OrderItemModifierSnapshot[];

  @Prop({ type: String, enum: PRODUCTION_CENTER_VALUES, required: true })
  productionCenter!: ProductionCenter;

  @Prop({ type: String, enum: OrderItemStatus, default: OrderItemStatus.NEW })
  status!: OrderItemStatus;

  /** Who voided the line and when — feeds the cancellations report. */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', default: null })
  cancelledBy!: Types.ObjectId | null;

  @Prop({ type: Date, default: null })
  cancelledAt!: Date | null;

  /** Status the line held when it was voided (NEW = never sent to the kitchen). */
  @Prop({ type: String, default: null })
  cancelledFromStatus!: string | null;

  /** True once stock/ingredients were deducted, so a void knows to give them back. */
  @Prop({ default: false })
  stockDeducted!: boolean;

  /** Portions of this line already refunded after payment. */
  @Prop({ default: 0, min: 0 })
  refundedQuantity!: number;

  /** Sent by the client so a repeated tap or retry does not add the dish twice. */
  @Prop({ type: String, default: null })
  clientRequestId!: string | null;

  @Prop()
  note?: string;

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
}

export const OrderItemSchema = SchemaFactory.createForClass(OrderItem);
OrderItemSchema.index({ restaurantId: 1, cancelledAt: -1 });

@Schema({ timestamps: true, collection: 'sub_orders' })
export class SubOrder {
  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Order',
    required: true,
    index: true,
  })
  orderId!: Types.ObjectId;

  @Prop({ type: String, enum: PRODUCTION_CENTER_VALUES, required: true })
  productionCenter!: ProductionCenter;

  @Prop({ type: Number, required: true })
  sequence!: number;

  @Prop({
    type: [{ type: SchemaTypes.ObjectId, ref: 'OrderItem' }],
    default: [],
  })
  itemIds!: Types.ObjectId[];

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
  createdBy!: Types.ObjectId;
}

export const SubOrderSchema = SchemaFactory.createForClass(SubOrder);

@Schema({ timestamps: true, collection: 'orders' })
export class Order {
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

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Hall', required: true })
  hallId!: Types.ObjectId;

  @Prop({
    type: SchemaTypes.ObjectId,
    ref: 'Table',
    required: true,
    index: true,
  })
  tableId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  waiterId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Shift', default: null })
  shiftId!: Types.ObjectId | null;

  @Prop({
    type: String,
    enum: OrderStatus,
    default: OrderStatus.OPEN,
    index: true,
  })
  status!: OrderStatus;

  /** Subtotal before discount, tiyns. */
  @Prop({ required: true, default: 0, min: 0 })
  subtotalTiyns!: number;

  /** Discount amount in tiyns. */
  @Prop({ required: true, default: 0, min: 0 })
  discountTiyns!: number;

  /** Service charge (обслуживание), tiyns. */
  @Prop({ required: true, default: 0, min: 0 })
  serviceChargeTiyns!: number;

  /** Grand total in tiyns (subtotal - discount + service). */
  @Prop({ required: true, default: 0, min: 0 })
  totalTiyns!: number;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Discount', default: null })
  discountId!: Types.ObjectId | null;

  /** Guest deposit / prepayment in tiyns (applied before final payment). */
  @Prop({ default: 0, min: 0 })
  prepaidTiyns!: number;

  @Prop({
    type: String,
    enum: TENDERS,
    default: null,
  })
  prepaidMethod!: Tender | null;

  @Prop()
  prepaidNote?: string;

  @Prop({ type: Date, default: null })
  prepaidAt!: Date | null;

  @Prop({ default: 0 })
  guests!: number;

  @Prop()
  note?: string;

  @Prop({ default: 0 })
  subOrderSeq!: number;

  /** When the order was paid (for daily reports). */
  @Prop({ type: Date, default: null, index: true })
  paidAt!: Date | null;

  /** When the guest was first shown the bill. */
  @Prop({ type: Date, default: null })
  precheckPrintedAt!: Date | null;

  /** What the last printed pre-check said, to know when it is out of date. */
  @Prop({ type: Number, default: null })
  precheckTotalTiyns!: number | null;

  /** Money given back to the guest after the order was paid. */
  @Prop({ default: 0, min: 0 })
  refundedTiyns!: number;

  /**
   * Up while a deposit or a refund is being written. Still up after a restart
   * means the power went out half-way: see MoneyRecoveryService.
   */
  @Prop({ default: false })
  moneyPending!: boolean;

  @Prop({ type: Date, default: null })
  cancelledAt!: Date | null;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', default: null })
  cancelledBy!: Types.ObjectId | null;

  /** Set when this bill was emptied into another one rather than cancelled. */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Order', default: null })
  mergedIntoOrderId!: Types.ObjectId | null;

  /** Order total at the moment of cancellation — kept for the cancellations report. */
  @Prop({ type: Number, default: null })
  cancelledTotalTiyns!: number | null;
}

export const OrderSchema = SchemaFactory.createForClass(Order);
OrderSchema.index({ restaurantId: 1, status: 1, createdAt: -1 });
OrderSchema.index({ shiftId: 1, status: 1 });
OrderSchema.index({ restaurantId: 1, paidAt: -1 });
OrderSchema.index({ restaurantId: 1, precheckPrintedAt: -1 });
OrderSchema.index({ tableId: 1, status: 1 });
