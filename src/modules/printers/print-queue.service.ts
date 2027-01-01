import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { PrintJobStatus, ProductionCenter } from '../../common/enums';
import { EventsGateway } from '../events/events.gateway';
import {
  Printer,
  PrinterDocument,
  PrintJob,
  PrintJobDocument,
} from './printer.schemas';

/** One line of a receipt, for agents that can print bold text and QR codes. */
export interface RichLine {
  kind: 'text' | 'qr';
  value: string;
  bold?: boolean;
}

/** What the agent needs to print a slip. Stored with the job, so a replay after
 * a lost connection prints exactly the same thing. */
export interface Ticket {
  ticketType: 'kitchen' | 'precheck' | 'fiscal';
  centerLabel: string;
  cafeName: string;
  lines: string[];
  richLines?: RichLine[];
  waiterName?: string;
  tableName?: string;
  orderNumber?: string;
  subOrderSeq?: number;
}

export interface PrintRequest {
  organizationId: Types.ObjectId;
  restaurantId: Types.ObjectId;
  orderId: Types.ObjectId;
  kitchenOrderId?: Types.ObjectId | null;
  center: ProductionCenter;
  /** The same key never prints twice. */
  key: string;
  ticket: Ticket;
  payload?: Record<string, unknown>;
}

@Injectable()
export class PrintQueueService {
  constructor(
    @InjectModel(Printer.name)
    private readonly printerModel: Model<PrinterDocument>,
    @InjectModel(PrintJob.name)
    private readonly jobModel: Model<PrintJobDocument>,
    private readonly events: EventsGateway,
  ) {}

  /** Store the slip and hand it to the agent; offline agents get it later. */
  async enqueue(req: PrintRequest): Promise<PrintJobDocument> {
    const existing = await this.jobModel
      .findOne({ idempotencyKey: req.key })
      .exec();
    if (existing) return existing;

    // One cafe = one thermal printer for every slip.
    const printer = await this.printerModel
      .findOne({ restaurantId: req.restaurantId, isActive: true })
      .sort({ updatedAt: -1 })
      .exec();
    const agent = {
      ...req.ticket,
      productionCenter: req.center,
      printer: {
        ip: printer?.ip || '127.0.0.1',
        port: printer?.port || 9100,
        name: printer?.name || req.ticket.centerLabel,
      },
    };
    const job = await this.jobModel.create({
      organizationId: req.organizationId,
      restaurantId: req.restaurantId,
      printerId: printer?._id ?? null,
      orderId: req.orderId,
      kitchenOrderId: req.kitchenOrderId ?? null,
      productionCenter: req.center,
      status: PrintJobStatus.PENDING,
      idempotencyKey: req.key,
      payload: { ...(req.payload ?? {}), lines: req.ticket.lines, agent },
      attempts: 0,
    });
    this.events.emitJobToAgent(job);
    return job;
  }
}
