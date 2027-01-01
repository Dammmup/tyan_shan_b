import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomBytes } from 'crypto';
import { Model } from 'mongoose';
import { PrintJobStatus, ProductionCenter } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { docFilter, tenantFilter } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import {
  Printer,
  PrinterDocument,
  PrintJob,
  PrintJobDocument,
  PrinterAgentToken,
  PrinterAgentTokenDocument,
} from './printer.schemas';
import {
  CreateAgentDto,
  CreatePrinterDto,
  UpdatePrinterDto,
} from './printers.dto';

/** Slips older than this are not worth a warning any more. */
const STUCK_WINDOW_MS = 12 * 60 * 60 * 1000;

@Injectable()
export class PrintersService {
  constructor(
    @InjectModel(Printer.name)
    private readonly printerModel: Model<PrinterDocument>,
    @InjectModel(PrintJob.name)
    private readonly jobModel: Model<PrintJobDocument>,
    @InjectModel(PrinterAgentToken.name)
    private readonly agentModel: Model<PrinterAgentTokenDocument>,
    private readonly events: EventsGateway,
    private readonly audit: AuditService,
  ) {}

  async create(user: JwtPayload, dto: CreatePrinterDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    const doc = await this.printerModel.create({
      name: dto.name,
      productionCenter: dto.productionCenter || ProductionCenter.OTHER,
      connectionString: dto.connectionString,
      ip: dto.ip || '127.0.0.1',
      port: dto.port ?? 9100,
      ...tenant,
      isActive: true,
    });
    await this.record(user, doc, 'PRINTER_CREATE');
    return doc;
  }

  private record(user: JwtPayload, doc: PrinterDocument, action: string) {
    return this.audit.log({
      organizationId: user.organizationId,
      restaurantId: doc.restaurantId,
      userId: user.userId,
      action,
      entityType: 'Printer',
      entityId: String(doc._id),
      meta: {
        name: doc.name,
        ip: doc.ip,
        port: doc.port,
        isActive: doc.isActive,
      },
    });
  }

  /** Is anything going to come out of the printer right now? */
  async status(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    const since = new Date(Date.now() - STUCK_WINDOW_MS);
    const waiting = { ...tenant, createdAt: { $gte: since } };
    const [online, pending, failed] = await Promise.all([
      this.events.isAgentOnline(String(tenant.restaurantId)),
      this.jobModel
        .countDocuments({ ...waiting, status: PrintJobStatus.PENDING })
        .exec(),
      this.jobModel
        .countDocuments({ ...waiting, status: PrintJobStatus.FAILED })
        .exec(),
    ]);
    return { online, pending, failed };
  }

  // --- computers allowed to print ---

  async listAgents(user: JwtPayload, restaurantId?: string) {
    const rows = await this.agentModel
      .find({ ...tenantFilter(user, restaurantId), isActive: true })
      .sort({ deviceName: 1 })
      .exec();
    return rows.map((a) => ({
      _id: String(a._id),
      deviceName: a.deviceName,
      lastSeenAt: a.lastSeenAt,
    }));
  }

  /** The key is shown this once; afterwards it can only be replaced. */
  async createAgent(user: JwtPayload, dto: CreateAgentDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    const token = randomBytes(24).toString('hex');
    const doc = await this.agentModel.create({
      ...tenant,
      token,
      deviceName: dto.deviceName.trim(),
      isActive: true,
    });
    await this.recordAgent(user, doc, 'PRINTER_AGENT_CREATE');
    return { _id: String(doc._id), deviceName: doc.deviceName, token };
  }

  async removeAgent(user: JwtPayload, id: string) {
    const doc = await this.agentModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Компьютер не найден');
    doc.isActive = false;
    await doc.save();
    this.events.disconnectAgent(id);
    await this.recordAgent(user, doc, 'PRINTER_AGENT_REMOVE');
    return { ok: true };
  }

  private recordAgent(
    user: JwtPayload,
    doc: PrinterAgentTokenDocument,
    action: string,
  ) {
    return this.audit.log({
      organizationId: user.organizationId,
      restaurantId: doc.restaurantId,
      userId: user.userId,
      action,
      entityType: 'PrinterAgent',
      entityId: String(doc._id),
      meta: { name: doc.deviceName },
    });
  }

  list(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    return this.printerModel
      .find({ ...tenant })
      .sort({ name: 1 })
      .exec();
  }

  async update(user: JwtPayload, id: string, dto: UpdatePrinterDto) {
    const doc = await this.printerModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Принтер не найден');
    if (dto.name) doc.name = dto.name;
    if (dto.connectionString !== undefined)
      doc.connectionString = dto.connectionString;
    if (dto.ip !== undefined) doc.ip = dto.ip;
    if (dto.port !== undefined) doc.port = dto.port;
    if (dto.productionCenter !== undefined)
      doc.productionCenter = dto.productionCenter;
    if (dto.isActive !== undefined) doc.isActive = dto.isActive;
    await doc.save();
    await this.record(user, doc, 'PRINTER_UPDATE');
    return doc;
  }

  async remove(user: JwtPayload, id: string) {
    const doc = await this.printerModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Принтер не найден');
    doc.isActive = false;
    await doc.save();
    await this.record(user, doc, 'PRINTER_REMOVE');
    return { ok: true };
  }

  listJobs(user: JwtPayload, restaurantId?: string, status?: PrintJobStatus) {
    const tenant = tenantFilter(user, restaurantId);
    const q: Record<string, unknown> = { ...tenant };
    if (status) q.status = status;
    return this.jobModel.find(q).sort({ createdAt: -1 }).limit(100).exec();
  }

  async retry(user: JwtPayload, id: string) {
    const job = await this.jobModel.findOne(docFilter(user, id)).exec();
    if (!job) throw new NotFoundException('Задание печати не найдено');
    job.status = PrintJobStatus.PENDING;
    job.attempts += 1;
    job.lastError = undefined;
    await job.save();
    // The agent only listens for PRINT_JOB and needs the ticket payload, not the
    // raw document — emitting the document meant retry silently did nothing.
    this.events.emitJobToAgent(job);
    return job;
  }

  async ack(user: JwtPayload, id: string) {
    const job = await this.jobModel.findOne(docFilter(user, id)).exec();
    if (!job) throw new NotFoundException('Задание печати не найдено');
    job.status = PrintJobStatus.ACKED;
    job.ackedAt = new Date();
    await job.save();
    this.events.emitToRestaurant(
      String(job.restaurantId),
      'PRINTER_JOB_ACKED',
      {
        jobId: id,
      },
    );
    return job;
  }
}
