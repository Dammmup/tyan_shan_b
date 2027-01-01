import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { EventsModule } from '../events/events.module';
import { Table, TableSchema } from '../halls/hall-table.schema';
import { PricingModule } from '../pricing/pricing.module';
import { RestaurantsModule } from '../restaurants/restaurants.module';
import { BillService } from './bill.service';
import {
  Order,
  OrderItem,
  OrderItemSchema,
  OrderSchema,
} from './order.schemas';
import { TableStateService } from './table-state.service';

/** Bill arithmetic shared by orders, discounts, payments and the kitchen. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Order.name, schema: OrderSchema },
      { name: OrderItem.name, schema: OrderItemSchema },
      { name: Table.name, schema: TableSchema },
    ]),
    PricingModule,
    RestaurantsModule,
    EventsModule,
  ],
  providers: [BillService, TableStateService],
  exports: [BillService, TableStateService, MongooseModule],
})
export class BillModule {}
