import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { EventsModule } from '../events/events.module';
import {
  Printer,
  PrinterSchema,
  PrintJob,
  PrintJobSchema,
} from './printer.schemas';
import { PrintQueueService } from './print-queue.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Printer.name, schema: PrinterSchema },
      { name: PrintJob.name, schema: PrintJobSchema },
    ]),
    EventsModule,
  ],
  providers: [PrintQueueService],
  exports: [PrintQueueService],
})
export class PrintQueueModule {}
