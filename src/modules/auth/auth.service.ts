import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcrypt';
import { Model } from 'mongoose';
import { UserStatus } from '../../common/enums';
import { AttemptLimiter } from '../../common/utils/attempt-limiter';
import { toObjectId } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { SessionsService } from '../sessions/sessions.service';
import { User, UserDocument } from '../users/user.schema';
import { ChangePasswordDto, LoginDto, LoginPinDto } from './auth.dto';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/** Compared against when there is no such user, so both answers take as long. */
const NOBODY_HASH = bcrypt.hashSync('nobody', 10);

@Injectable()
export class AuthService {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly sessions: SessionsService,
    private readonly events: EventsGateway,
  ) {}

  private readonly log = new Logger(AuthService.name);

  /**
   * Guessing is throttled per device, and for PINs also across all devices:
   * a PIN is short, and a laptop on the cafe's Wi-Fi can change its address.
   * Each further lock of the same key lasts twice as long.
   */
  private readonly pinByDevice = new AttemptLimiter({
    maxFailures: 10,
    windowMs: 15 * MINUTE_MS,
    lockMs: 15 * MINUTE_MS,
    maxLockMs: 24 * HOUR_MS,
  });
  private readonly pinOverall = new AttemptLimiter({
    maxFailures: 60,
    windowMs: HOUR_MS,
    lockMs: 10 * MINUTE_MS,
    maxLockMs: 2 * HOUR_MS,
  });
  private readonly passwordByAccount = new AttemptLimiter({
    maxFailures: 10,
    windowMs: 15 * MINUTE_MS,
    lockMs: 15 * MINUTE_MS,
    maxLockMs: 24 * HOUR_MS,
  });
  private readonly passwordByDevice = new AttemptLimiter({
    maxFailures: 50,
    windowMs: 15 * MINUTE_MS,
    lockMs: 15 * MINUTE_MS,
    maxLockMs: 24 * HOUR_MS,
  });

  private async issueTokens(user: UserDocument) {
    const payload = await this.sessions.payloadFor(user);
    const expiresIn = this.config.get<string>('JWT_ACCESS_EXPIRES') || '15m';
    const accessToken = await this.jwtService.signAsync(
      { ...payload },
      {
        secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
        expiresIn: expiresIn as
          `${number}m` | `${number}d` | `${number}h` | `${number}s`,
      },
    );
    return {
      accessToken,
      refreshToken: await this.sessions.start(user),
      user: { ...payload, id: payload.userId },
    };
  }

  async login(dto: LoginDto, device = 'unknown') {
    const email = dto.email.toLowerCase();
    const account = `${email}|${device}`;
    assertNotLocked([this.passwordByAccount, account]);
    assertNotLocked([this.passwordByDevice, device]);

    const user = await this.userModel
      .findOne({ email, status: UserStatus.ACTIVE })
      .exec();
    const ok = await bcrypt.compare(
      dto.password,
      user?.passwordHash ?? NOBODY_HASH,
    );
    if (!user || !ok) {
      const locked = this.passwordByAccount.registerFailure(account);
      this.passwordByDevice.registerFailure(device);
      if (user) {
        await this.audit.log({
          organizationId: user.organizationId,
          restaurantId: user.restaurantId,
          userId: user._id,
          action: locked ? 'AUTH_LOGIN_LOCKED' : 'AUTH_LOGIN_FAILED',
          ip: device,
        });
      }
      throw new UnauthorizedException('Неверный e-mail или пароль');
    }
    this.passwordByAccount.reset(account);

    const tokens = await this.issueTokens(user);
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: user.restaurantId,
      userId: user._id,
      action: 'AUTH_LOGIN',
      ip: device,
    });
    return tokens;
  }

  async loginPin(dto: LoginPinDto, device = 'unknown') {
    assertNotLocked([this.pinByDevice, device]);
    assertNotLocked([this.pinOverall, 'all']);

    const filter: Record<string, unknown> = {
      status: UserStatus.ACTIVE,
      pinHash: { $exists: true, $ne: null },
    };
    if (dto.restaurantId) {
      filter.restaurantId = toObjectId(dto.restaurantId, 'restaurantId');
    }
    // pinHash is `select: false` on the schema, so it has to be asked for
    // explicitly — without this every PIN login silently failed as "invalid".
    const users = await this.userModel.find(filter).select('+pinHash').exec();
    const hits = await Promise.all(
      users.map((u) => bcrypt.compare(dto.pin, u.pinHash ?? NOBODY_HASH)),
    );
    const matched = users.filter((_, i) => hits[i]);

    if (matched.length !== 1) {
      const locked = this.pinByDevice.registerFailure(device);
      const lockedAll = this.pinOverall.registerFailure('all');
      if (locked || lockedAll) {
        this.log.warn(
          `PIN login locked ${lockedAll ? 'for everyone' : `for ${device}`}`,
        );
        // A wrong PIN names nobody, so the owner is told only when the cafe is
        // plain from the staff it was tried against.
        const organizations = new Set(
          users.map((u) => String(u.organizationId)),
        );
        if (organizations.size === 1) {
          await this.audit.log({
            organizationId: [...organizations][0],
            restaurantId: users[0].restaurantId,
            action: 'AUTH_PIN_LOCKED',
            ip: device,
          });
        }
      }
      throw new UnauthorizedException(
        matched.length
          ? 'Этот PIN есть у двоих сотрудников. Попросите менеджера задать новый.'
          : 'Неверный PIN',
      );
    }
    // Success does not clear the count: a person with a PIN of their own could
    // otherwise go on guessing someone else's.

    const [user] = matched;
    const tokens = await this.issueTokens(user);
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: user.restaurantId,
      userId: user._id,
      action: 'AUTH_LOGIN_PIN',
      ip: device,
    });
    return tokens;
  }

  async refresh(refreshToken: string) {
    return this.issueTokens(await this.sessions.exchange(refreshToken));
  }

  async logout(userId: string, refreshToken?: string) {
    await this.sessions.end(userId, refreshToken);
    const user = await this.userModel.findById(userId).exec();
    if (user) {
      await this.audit.log({
        organizationId: user.organizationId,
        restaurantId: user.restaurantId,
        userId: user._id,
        action: 'AUTH_LOGOUT',
      });
    }
    return { ok: true };
  }

  /** Signs out every device, and signs this one in again. */
  async changePassword(userId: string, dto: ChangePasswordDto) {
    const user = await this.userModel.findById(userId).exec();
    if (!user) throw new UnauthorizedException();
    const key = `change|${userId}`;
    assertNotLocked([this.passwordByAccount, key]);
    const ok = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!ok) {
      this.passwordByAccount.registerFailure(key);
      throw new BadRequestException('Текущий пароль неверный');
    }
    user.passwordHash = await bcrypt.hash(dto.newPassword, 10);
    await user.save();
    await this.sessions.endAll(user._id);
    this.events.disconnectUser(userId);
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: user.restaurantId,
      userId: user._id,
      action: 'AUTH_CHANGE_PASSWORD',
    });
    const fresh = await this.userModel.findById(userId).exec();
    return { ok: true, ...(await this.issueTokens(fresh ?? user)) };
  }
}

function assertNotLocked([limiter, key]: [AttemptLimiter, string]): void {
  const seconds = limiter.retryAfterSeconds(key);
  if (seconds > 0) {
    throw new HttpException(
      `Слишком много попыток. Повторите через ${Math.ceil(seconds / 60)} мин.`,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
