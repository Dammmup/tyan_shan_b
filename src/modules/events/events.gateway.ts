import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Model, Types } from 'mongoose';
import { DefaultEventsMap, Server, Socket } from 'socket.io';
import { Permission, PrintJobStatus } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { hasPermission } from '../../common/role-permissions';
import { canCrossRestaurants } from '../../common/utils/tenant';
import {
  PrinterAgentToken,
  PrinterAgentTokenDocument,
  PrintJob,
  PrintJobDocument,
} from '../printers/printer.schemas';
import {
  Restaurant,
  RestaurantDocument,
} from '../restaurants/restaurant.schema';
import { SessionsService, TokenClaims } from '../sessions/sessions.service';

/** How far back an undelivered job is still worth printing on reconnect. */
const PRINT_REPLAY_WINDOW_MS = 12 * 60 * 60 * 1000;

/** Who is on the other end: a person, or the computer next to the printer. */
interface SocketData {
  user?: JwtPayload;
  agentRestaurantId?: string;
}
type Client = Socket<
  DefaultEventsMap,
  DefaultEventsMap,
  DefaultEventsMap,
  SocketData
>;

@WebSocketGateway({
  cors: { origin: true, credentials: true },
  namespace: '/',
})
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(EventsGateway.name);

  @WebSocketServer()
  server!: Server<
    DefaultEventsMap,
    DefaultEventsMap,
    DefaultEventsMap,
    SocketData
  >;

  constructor(
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly sessions: SessionsService,
    @InjectModel(PrinterAgentToken.name)
    private readonly agentTokenModel: Model<PrinterAgentTokenDocument>,
    @InjectModel(PrintJob.name)
    private readonly printJobModel: Model<PrintJobDocument>,
    @InjectModel(Restaurant.name)
    private readonly restaurantModel: Model<RestaurantDocument>,
  ) {}

  async handleConnection(client: Client) {
    try {
      const auth = client.handshake.auth as Record<string, string | undefined>;
      const isAgent = auth.type === 'printer-agent';
      const agentToken =
        auth.agentToken ||
        (isAgent ? auth.token : undefined) ||
        header(client, 'x-agent-token');
      if (agentToken) {
        await this.connectAgent(client, agentToken);
        return;
      }
      const token =
        (isAgent ? undefined : auth.token) ||
        header(client, 'authorization')?.replace('Bearer ', '');
      if (!token) {
        client.disconnect(true);
        return;
      }
      await this.connectUser(client, token);
    } catch (e) {
      this.logger.warn(`WS auth failed: ${(e as Error).message}`);
      client.disconnect(true);
    }
  }

  private async connectUser(client: Client, token: string) {
    const claims = this.jwtService.verify<TokenClaims>(token, {
      secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
    });
    const user = await this.sessions.identify(claims);
    if (!user) {
      client.disconnect(true);
      return;
    }
    client.data.user = user;
    await client.join(`user:${user.userId}`);
    if (user.restaurantId) await this.joinRestaurant(client, user.restaurantId);
    client.emit('SESSION_READY');
  }

  private async joinRestaurant(client: Client, restaurantId: string) {
    await client.join(`restaurant:${restaurantId}`);
    const { user } = client.data;
    if (user && hasPermission(user, Permission.KITCHEN_VIEW)) {
      await client.join(`kitchen:${restaurantId}`);
    }
  }

  private async connectAgent(client: Client, agentToken: string) {
    const agent = await this.agentTokenModel
      .findOne({ token: agentToken, isActive: true })
      .exec();
    if (!agent) {
      client.disconnect(true);
      return;
    }
    const rid = String(agent.restaurantId);
    client.data.agentRestaurantId = rid;
    await client.join([`agent:${rid}`, `agent-key:${String(agent._id)}`]);
    agent.lastSeenAt = new Date();
    await agent.save();
    this.logger.log(`Printer agent connected for restaurant ${rid}`);
    this.emitToRestaurant(rid, 'PRINTER_AGENT_STATUS', { online: true });
    await this.drainPendingJobs(rid);
  }

  async handleDisconnect(client: Client) {
    const rid = client.data.agentRestaurantId;
    if (!rid) return;
    this.logger.log(`Printer agent disconnected from restaurant ${rid}`);
    this.emitToRestaurant(rid, 'PRINTER_AGENT_STATUS', {
      online: await this.isAgentOnline(rid),
    });
  }

  /** Whether the computer with the printer is connected right now. */
  async isAgentOnline(restaurantId: string): Promise<boolean> {
    const sockets = await this.server
      .in(`agent:${restaurantId}`)
      .fetchSockets();
    return sockets.length > 0;
  }

  /**
   * Hand the agent everything it never printed.
   *
   * Jobs are delivered by socket emit, so anything raised while the agent was
   * offline — PC asleep, Wi-Fi dropped — would otherwise sit PENDING forever and
   * the kitchen would simply never see the ticket. Replaying on connect closes
   * that hole; the agent de-duplicates by jobId, so a double delivery is safe.
   */
  private async drainPendingJobs(restaurantId: string) {
    const jobs = await this.printJobModel
      .find({
        restaurantId: new Types.ObjectId(restaurantId),
        status: { $in: [PrintJobStatus.PENDING, PrintJobStatus.FAILED] },
        createdAt: { $gte: new Date(Date.now() - PRINT_REPLAY_WINDOW_MS) },
      })
      .sort({ createdAt: 1 })
      .exec();
    if (!jobs.length) return;
    this.logger.log(
      `Replaying ${jobs.length} print job(s) to agent ${restaurantId}`,
    );
    for (const job of jobs) this.emitJobToAgent(job);
  }

  /** Send a stored job to the agent using the payload captured at creation. */
  emitJobToAgent(job: PrintJobDocument) {
    const agent = (job.payload as { agent?: Record<string, unknown> })?.agent;
    if (!agent) {
      this.logger.warn(
        `Print job ${String(job._id)} has no agent payload, skipping`,
      );
      return;
    }
    this.emitToAgent(String(job.restaurantId), 'PRINT_JOB', {
      jobId: String(job._id),
      // Grows when a person asks for the slip once more: the same pair of
      // values is a repeat to skip, a new attempt is meant to be printed.
      attempt: job.attempts,
      ...agent,
    });
  }

  /** Follow another of the organisation's cafes. */
  @SubscribeMessage('join')
  async handleJoin(
    @ConnectedSocket() client: Client,
    @MessageBody() body: { room?: string },
  ) {
    const match = /^(restaurant|kitchen):([0-9a-f]{24})$/.exec(
      body?.room ?? '',
    );
    const { user } = client.data;
    if (!match || !user) return { ok: false };
    const [room, kind, restaurantId] = match;
    if (kind === 'kitchen' && !hasPermission(user, Permission.KITCHEN_VIEW)) {
      return { ok: false };
    }
    if (restaurantId !== user.restaurantId) {
      const allowed =
        canCrossRestaurants(user) &&
        (await this.restaurantModel
          .exists({
            _id: new Types.ObjectId(restaurantId),
            organizationId: new Types.ObjectId(user.organizationId),
          })
          .exec());
      if (!allowed) return { ok: false };
    }
    await client.join(room);
    return { ok: true, room };
  }

  @SubscribeMessage('agent:register')
  handleAgentRegister(
    @ConnectedSocket() client: Client,
    @MessageBody() body: { restaurantId?: string },
  ) {
    const rid = client.data.agentRestaurantId;
    if (!rid || (body?.restaurantId && body.restaurantId !== rid)) {
      return { ok: false };
    }
    return { ok: true, restaurantId: rid };
  }

  @SubscribeMessage('print:ack')
  async handlePrintAck(
    @ConnectedSocket() client: Client,
    @MessageBody()
    body: { jobId: string; status: 'PRINTED' | 'FAILED'; error?: string },
  ) {
    const rid = client.data.agentRestaurantId;
    if (!rid || !Types.ObjectId.isValid(body?.jobId)) return { ok: false };
    const job = await this.printJobModel
      .findOne({
        _id: new Types.ObjectId(body.jobId),
        restaurantId: new Types.ObjectId(rid),
      })
      .exec();
    if (!job) return { ok: false };
    if (body.status === 'PRINTED') {
      job.status = PrintJobStatus.PRINTED;
      job.ackedAt = new Date();
      job.lastError = undefined;
    } else {
      job.status = PrintJobStatus.FAILED;
      job.lastError = String(body.error || 'Ошибка печати').slice(0, 300);
      job.attempts += 1;
    }
    await job.save();
    this.emitToRestaurant(rid, 'PRINTER_JOB_COMPLETED', {
      jobId: body.jobId,
      status: job.status,
      error: job.lastError,
      label: (job.payload as { agent?: { centerLabel?: string } }).agent
        ?.centerLabel,
    });
    return { ok: true };
  }

  /** Cut every live connection of a person whose access has changed. */
  disconnectUser(userId: string): void {
    this.server.in(`user:${userId}`).disconnectSockets(true);
  }

  /** The key of this printing computer was withdrawn. */
  disconnectAgent(agentId: string): void {
    this.server.in(`agent-key:${agentId}`).disconnectSockets(true);
  }

  emitToRestaurant(restaurantId: string, event: string, payload: unknown) {
    this.server.to(`restaurant:${restaurantId}`).emit(event, payload);
  }

  emitToKitchen(restaurantId: string, event: string, payload: unknown) {
    this.server.to(`kitchen:${restaurantId}`).emit(event, payload);
  }

  emitToAgent(restaurantId: string, event: string, payload: unknown) {
    this.server.to(`agent:${restaurantId}`).emit(event, payload);
  }
}

function header(client: Client, name: string): string | undefined {
  const value = client.handshake.headers[name];
  return Array.isArray(value) ? value[0] : value;
}
