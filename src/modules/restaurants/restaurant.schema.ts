import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type RestaurantDocument = HydratedDocument<Restaurant>;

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
}

export const FiscalConfigSchema = SchemaFactory.createForClass(FiscalConfig);

@Schema({ timestamps: true, collection: 'restaurants' })
export class Restaurant {
  @Prop({ required: true, trim: true })
  name!: string;

  @Prop({ type: Types.ObjectId, ref: 'Organization', required: true, index: true })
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

  @Prop({ type: FiscalConfigSchema, default: () => ({ mode: 'mock' }) })
  fiscal!: FiscalConfig;
}

export const RestaurantSchema = SchemaFactory.createForClass(Restaurant);
RestaurantSchema.index({ organizationId: 1, name: 1 });
