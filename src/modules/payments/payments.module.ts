import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { EventsModule } from '../events/events.module';
import { Table, TableSchema } from '../halls/hall-table.schema';
import {
  Order,
  OrderItem,
  OrderItemSchema,
  OrderSchema,
} from '../orders/order.schemas';
import {
  Printer,
  PrinterSchema,
  PrintJob,
  PrintJobSchema,
} from '../printers/printer.schemas';
import { Restaurant, RestaurantSchema } from '../restaurants/restaurant.schema';
import { Shift, ShiftSchema } from '../shifts/shift.schemas';
import { FiscalService } from './fiscal.service';
import {
  Payment,
  PaymentSchema,
  Refund,
  RefundSchema,
} from './payment.schemas';
import { PaymentsService } from './payments.service';
import { PaymentsController } from './payments.controller';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Payment.name, schema: PaymentSchema },
      { name: Refund.name, schema: RefundSchema },
      { name: Order.name, schema: OrderSchema },
      { name: OrderItem.name, schema: OrderItemSchema },
      { name: Table.name, schema: TableSchema },
      { name: Shift.name, schema: ShiftSchema },
      { name: Printer.name, schema: PrinterSchema },
      { name: PrintJob.name, schema: PrintJobSchema },
      { name: Restaurant.name, schema: RestaurantSchema },
    ]),
    EventsModule,
    AuditModule,
  ],
  providers: [PaymentsService, FiscalService],
  controllers: [PaymentsController],
  exports: [PaymentsService, FiscalService, MongooseModule],
})
export class PaymentsModule {}
