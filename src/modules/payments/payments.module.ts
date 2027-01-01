import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { EventsModule } from '../events/events.module';
import { Table, TableSchema } from '../halls/hall-table.schema';
import {
  KitchenOrder,
  KitchenOrderSchema,
} from '../kitchen/kitchen-order.schema';
import { BillModule } from '../orders/bill.module';
import { PrintQueueModule } from '../printers/print-queue.module';
import { Restaurant, RestaurantSchema } from '../restaurants/restaurant.schema';
import {
  CashOperation,
  CashOperationSchema,
  Shift,
  ShiftSchema,
} from '../shifts/shift.schemas';
import { DepositsService } from './deposits.service';
import { DrawerService } from './drawer.service';
import { FiscalService } from './fiscal.service';
import {
  Payment,
  PaymentSchema,
  Refund,
  RefundSchema,
} from './payment.schemas';
import { MoneyRecoveryService } from './money-recovery.service';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { RefundsService } from './refunds.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Payment.name, schema: PaymentSchema },
      { name: Refund.name, schema: RefundSchema },
      { name: Table.name, schema: TableSchema },
      { name: Shift.name, schema: ShiftSchema },
      { name: CashOperation.name, schema: CashOperationSchema },
      { name: KitchenOrder.name, schema: KitchenOrderSchema },
      { name: Restaurant.name, schema: RestaurantSchema },
    ]),
    BillModule,
    PrintQueueModule,
    EventsModule,
    AuditModule,
  ],
  providers: [
    PaymentsService,
    RefundsService,
    DepositsService,
    DrawerService,
    FiscalService,
    MoneyRecoveryService,
  ],
  controllers: [PaymentsController],
  exports: [DepositsService, DrawerService, FiscalService, MongooseModule],
})
export class PaymentsModule {}
