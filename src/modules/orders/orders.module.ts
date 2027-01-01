import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { EventsModule } from '../events/events.module';
import { Table, TableSchema } from '../halls/hall-table.schema';
import {
  KitchenOrder,
  KitchenOrderSchema,
} from '../kitchen/kitchen-order.schema';
import {
  Ingredient,
  IngredientSchema,
  Product,
  ProductRecipe,
  ProductRecipeSchema,
  ProductSchema,
} from '../menu/menu.schemas';
import { PaymentsModule } from '../payments/payments.module';
import { PricingModule } from '../pricing/pricing.module';
import { PrintQueueModule } from '../printers/print-queue.module';
import { Restaurant, RestaurantSchema } from '../restaurants/restaurant.schema';
import { Shift, ShiftSchema } from '../shifts/shift.schemas';
import { User, UserSchema } from '../users/user.schema';
import { BillModule } from './bill.module';
import { KitchenTicketService } from './kitchen-ticket.service';
import { OrderKitchenService } from './order-kitchen.service';
import { OrderTransferService } from './order-transfer.service';
import { SubOrder, SubOrderSchema } from './order.schemas';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { PrecheckService } from './precheck.service';
import { StockService } from './stock.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: SubOrder.name, schema: SubOrderSchema },
      { name: Table.name, schema: TableSchema },
      { name: Product.name, schema: ProductSchema },
      { name: Ingredient.name, schema: IngredientSchema },
      { name: ProductRecipe.name, schema: ProductRecipeSchema },
      { name: KitchenOrder.name, schema: KitchenOrderSchema },
      { name: Shift.name, schema: ShiftSchema },
      { name: User.name, schema: UserSchema },
      { name: Restaurant.name, schema: RestaurantSchema },
    ]),
    BillModule,
    PricingModule,
    PaymentsModule,
    PrintQueueModule,
    EventsModule,
    AuditModule,
  ],
  providers: [
    OrdersService,
    OrderKitchenService,
    OrderTransferService,
    PrecheckService,
    KitchenTicketService,
    StockService,
  ],
  controllers: [OrdersController],
  exports: [OrdersService, MongooseModule],
})
export class OrdersModule {}
