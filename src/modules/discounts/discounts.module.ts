import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { EventsModule } from '../events/events.module';
import { PricingModule } from '../pricing/pricing.module';
import { BillModule } from '../orders/bill.module';
import { OrdersModule } from '../orders/orders.module';
import { Discount, DiscountSchema } from './discount.schema';
import { DiscountsService } from './discounts.service';
import { DiscountsController } from './discounts.controller';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Discount.name, schema: DiscountSchema },
    ]),
    PricingModule,
    BillModule,
    OrdersModule,
    EventsModule,
    AuditModule,
  ],
  providers: [DiscountsService],
  controllers: [DiscountsController],
  exports: [DiscountsService, MongooseModule],
})
export class DiscountsModule {}
