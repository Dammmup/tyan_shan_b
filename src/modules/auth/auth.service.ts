import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Model } from 'mongoose';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'crypto';
import { User, UserDocument } from '../users/user.schema';
import { Role, RoleDocument } from '../roles/role.schema';
import {
  Restaurant,
  RestaurantDocument,
} from '../restaurants/restaurant.schema';
import { UserStatus } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { toObjectId } from '../../common/utils/tenant';
import { AttemptLimiter } from '../../common/utils/attempt-limiter';
import { AuditService } from '../audit/audit.service';
import { ChangePasswordDto, LoginDto, LoginPinDto } from './auth.dto';

@Injectable()
export class AuthService {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Role.name) private readonly roleModel: Model<RoleDocument>,
    @InjectModel(Restaurant.name)
    private readonly restaurantModel: Model<RestaurantDocument>,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
  ) {}

  private readonly log = new Logger(AuthService.name);

  /**
   * Four digits is a small search space, so PIN attempts are throttled per
   * client. Ten misses inside five minutes lock that client out for fifteen.
   */
  private readonly pinLimiter = new AttemptLimiter({
    maxFailures: 10,
    windowMs: 5 * 60 * 1000,
    lockMs: 15 * 60 * 1000,
  });

  private hashRefresh(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private async resolveRestaurantIdForUser(
    user: UserDocument,
    roleName: string,
  ): Promise<string | null> {
    if (user.restaurantId) return String(user.restaurantId);

    // Owner/admin often have org-wide access with null restaurantId — bind first cafe.
    if (
      roleName === 'OWNER' ||
      roleName === 'ADMIN' ||
      roleName === 'MANAGER'
    ) {
      const restaurant = await this.restaurantModel
        .findOne({ organizationId: user.organizationId, isActive: true })
        .select('_id')
        .exec();
      if (restaurant) {
        user.set('restaurantId', restaurant._id);
        await user.save();
        return String(restaurant._id);
      }
    }
    return null;
  }

  private async buildPayload(user: UserDocument): Promise<JwtPayload> {
    const role = await this.roleModel.findById(user.roleId).exec();
    if (!role) {
      throw new UnauthorizedException('Role missing');
    }
    const restaurantId = await this.resolveRestaurantIdForUser(user, role.name);
    return {
      userId: String(user._id),
      organizationId: String(user.organizationId),
      restaurantId,
      role: role.name,
      roleId: String(role._id),
      permissions: role.permissions ?? [],
      email: user.email,
      name: user.name,
    };
  }

  private async issueTokens(user: UserDocument) {
    const payload = await this.buildPayload(user);
    const expiresIn = this.config.get<string>('JWT_ACCESS_EXPIRES') || '15m';
    const accessToken = await this.jwtService.signAsync(
      { ...payload },
      {
        secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
        expiresIn: expiresIn as
          `${number}m` | `${number}d` | `${number}h` | `${number}s`,
      },
    );
    const refreshToken = randomBytes(48).toString('hex');
    const hashed = this.hashRefresh(refreshToken);
    user.refreshTokens = [...(user.refreshTokens ?? []), hashed].slice(-10);
    await user.save();
    return { accessToken, refreshToken, user: payload };
  }

  async login(dto: LoginDto) {
    const user = await this.userModel
      .findOne({ email: dto.email.toLowerCase() })
      .exec();
    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('Invalid credentials');
    }
    const ok = await bcrypt.compare(dto.password, user.passwordHash);
    if (!ok) {
      throw new UnauthorizedException('Invalid credentials');
    }
    const tokens = await this.issueTokens(user);
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: user.restaurantId,
      userId: user._id,
      action: 'AUTH_LOGIN',
    });
    return {
      ...tokens,
      user: {
        ...tokens.user,
        id: tokens.user.userId,
      },
    };
  }

  async loginPin(dto: LoginPinDto, clientKey = 'unknown') {
    const retryAfter = this.pinLimiter.retryAfterSeconds(clientKey);
    if (retryAfter > 0) {
      throw new HttpException(
        `Слишком много попыток. Повторите через ${Math.ceil(retryAfter / 60)} мин.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const filter: Record<string, unknown> = {
      status: UserStatus.ACTIVE,
      pinHash: { $exists: true, $ne: null },
    };
    if (dto.restaurantId) {
      filter.restaurantId = toObjectId(dto.restaurantId);
    }
    // pinHash is `select: false` on the schema, so it has to be asked for
    // explicitly — without this every PIN login silently failed as "invalid".
    const users = await this.userModel.find(filter).select('+pinHash').exec();

    const matched: UserDocument[] = [];
    for (const u of users) {
      if (u.pinHash && (await bcrypt.compare(dto.pin, u.pinHash))) {
        matched.push(u);
      }
    }
    if (!matched.length) {
      // The audit log is tenant-scoped and a failed PIN tells us no tenant, so
      // a lockout goes to the application log instead.
      if (this.pinLimiter.registerFailure(clientKey)) {
        this.log.warn(
          `PIN login locked for ${clientKey} after repeated failures`,
        );
      }
      throw new UnauthorizedException('Invalid PIN');
    }
    if (matched.length > 1) {
      throw new UnauthorizedException('PIN is not unique; contact admin');
    }
    this.pinLimiter.reset(clientKey);
    const [userDoc] = matched;
    const tokens = await this.issueTokens(userDoc);
    await this.audit.log({
      organizationId: userDoc.organizationId,
      restaurantId: userDoc.restaurantId,
      userId: userDoc._id,
      action: 'AUTH_LOGIN_PIN',
    });
    return {
      ...tokens,
      user: {
        ...tokens.user,
        id: tokens.user.userId,
      },
    };
  }

  async refresh(refreshToken: string) {
    const hashed = this.hashRefresh(refreshToken);
    const user = await this.userModel
      .findOne({ refreshTokens: hashed, status: UserStatus.ACTIVE })
      .exec();
    if (!user) {
      throw new UnauthorizedException('Invalid refresh token');
    }
    user.refreshTokens = (user.refreshTokens ?? []).filter((t) => t !== hashed);
    await user.save();
    return this.issueTokens(user);
  }

  async logout(userId: string, refreshToken?: string) {
    const user = await this.userModel.findById(userId).exec();
    if (!user) return { ok: true };
    if (refreshToken) {
      const hashed = this.hashRefresh(refreshToken);
      user.refreshTokens = (user.refreshTokens ?? []).filter(
        (t) => t !== hashed,
      );
    } else {
      user.refreshTokens = [];
    }
    await user.save();
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: user.restaurantId,
      userId: user._id,
      action: 'AUTH_LOGOUT',
    });
    return { ok: true };
  }

  async changePassword(userId: string, dto: ChangePasswordDto) {
    const user = await this.userModel.findById(userId).exec();
    if (!user) {
      throw new UnauthorizedException();
    }
    const ok = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!ok) {
      throw new BadRequestException('Current password is incorrect');
    }
    user.passwordHash = await bcrypt.hash(dto.newPassword, 10);
    user.refreshTokens = [];
    await user.save();
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: user.restaurantId,
      userId: user._id,
      action: 'AUTH_CHANGE_PASSWORD',
    });
    return { ok: true };
  }
}
