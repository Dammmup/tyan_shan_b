import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { EventsModule } from '../events/events.module';
import { Table, TableSchema } from '../halls/hall-table.schema';
import { BillModule } from '../orders/bill.module';
import { User, UserSchema } from '../users/user.schema';
import { KitchenOrder, KitchenOrderSchema } from './kitchen-order.schema';
import { KitchenService } from './kitchen.service';
import { KitchenController } from './kitchen.controller';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: KitchenOrder.name, schema: KitchenOrderSchema },
      { name: Table.name, schema: TableSchema },
      { name: User.name, schema: UserSchema },
    ]),
    BillModule,
    EventsModule,
  ],
  providers: [KitchenService],
  controllers: [KitchenController],
  exports: [KitchenService, MongooseModule],
})
export class KitchenModule {}
