import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { createHash, randomBytes } from 'crypto';
import { Model, Types } from 'mongoose';
import { UserStatus } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { ROLE_PERMISSIONS, roleRank } from '../../common/role-permissions';
import {
  Restaurant,
  RestaurantDocument,
} from '../restaurants/restaurant.schema';
import { Role, RoleDocument } from '../roles/role.schema';
import { User, UserDocument } from '../users/user.schema';
import { Session, SessionDocument } from './session.schema';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIFETIME_DAYS = 30;

/**
 * How long an exchanged refresh token still works. Two tabs renew at the same
 * moment, and an answer can get lost on the cafe's Wi-Fi; neither should sign
 * the waiter out in the middle of an order.
 */
const REPLACED_GRACE_MS = 5 * 60 * 1000;

/** What an access token says about its bearer; rights are read fresh. */
export interface TokenClaims {
  userId: string;
  tokenVersion?: number;
}

/**
 * Who is signed in and what they may do right now. Every request goes through
 * here, so dismissing someone or changing their role takes effect at once
 * rather than when their token runs out.
 */
@Injectable()
export class SessionsService {
  constructor(
    @InjectModel(Session.name)
    private readonly sessionModel: Model<SessionDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Role.name) private readonly roleModel: Model<RoleDocument>,
    @InjectModel(Restaurant.name)
    private readonly restaurantModel: Model<RestaurantDocument>,
    private readonly config: ConfigService,
  ) {}

  /** The person behind a token, or null if it no longer counts. */
  async identify(claims: TokenClaims): Promise<JwtPayload | null> {
    if (!Types.ObjectId.isValid(claims?.userId)) return null;
    const user = await this.userModel.findById(claims.userId).exec();
    if (user?.status !== UserStatus.ACTIVE) return null;
    if ((claims.tokenVersion ?? 0) !== (user.tokenVersion ?? 0)) return null;
    return this.payloadFor(user);
  }

  async payloadFor(user: UserDocument): Promise<JwtPayload> {
    const role = await this.roleModel.findById(user.roleId).exec();
    if (!role) throw new UnauthorizedException('Роль сотрудника не найдена');
    return {
      userId: String(user._id),
      organizationId: String(user.organizationId),
      restaurantId: await this.homeRestaurant(user, role.name),
      role: role.name,
      roleId: String(role._id),
      permissions: role.permissions ?? [],
      email: user.email,
      name: user.name,
      tokenVersion: user.tokenVersion ?? 0,
    };
  }

  /** Managers and up may have no cafe of their own: give them the first. */
  private async homeRestaurant(
    user: UserDocument,
    roleName: string,
  ): Promise<string | null> {
    if (user.restaurantId) return String(user.restaurantId);
    if (
      !(roleName in ROLE_PERMISSIONS) ||
      roleRank(roleName) < roleRank('MANAGER')
    ) {
      return null;
    }
    const restaurant = await this.restaurantModel
      .findOne({ organizationId: user.organizationId, isActive: true })
      .sort({ createdAt: 1 })
      .select('_id')
      .exec();
    return restaurant ? String(restaurant._id) : null;
  }

  async start(user: UserDocument): Promise<string> {
    const token = randomBytes(48).toString('hex');
    await this.sessionModel.create({
      userId: user._id,
      tokenHash: hash(token),
      expiresAt: new Date(Date.now() + this.lifetimeMs()),
    });
    return token;
  }

  /** Exchange a refresh token; returns the user it belongs to. */
  async exchange(token: string): Promise<UserDocument> {
    const tokenHash = hash(token);
    const session = await this.sessionModel.findOne({ tokenHash }).exec();
    const now = Date.now();
    if (!session) return this.exchangeLegacy(tokenHash);
    const spent =
      session.replacedAt !== null &&
      now - session.replacedAt.getTime() > REPLACED_GRACE_MS;
    if (spent || session.expiresAt.getTime() <= now) throw expired();
    const user = await this.activeUser(session.userId);
    if (!session.replacedAt) {
      session.replacedAt = new Date(now);
      await session.save();
    }
    await this.sessionModel
      .deleteMany({
        userId: user._id,
        $or: [
          { expiresAt: { $lte: new Date(now) } },
          { replacedAt: { $lte: new Date(now - REPLACED_GRACE_MS) } },
        ],
      })
      .exec();
    return user;
  }

  /** Devices signed in before sessions had their own collection. */
  private async exchangeLegacy(tokenHash: string): Promise<UserDocument> {
    const user = await this.userModel
      .findOne({ refreshTokens: tokenHash, status: UserStatus.ACTIVE })
      .exec();
    if (!user) throw expired();
    await this.userModel
      .updateOne({ _id: user._id }, { $pull: { refreshTokens: tokenHash } })
      .exec();
    return user;
  }

  private async activeUser(id: Types.ObjectId): Promise<UserDocument> {
    const user = await this.userModel.findById(id).exec();
    if (user?.status !== UserStatus.ACTIVE) throw expired();
    return user;
  }

  async end(userId: string, token?: string): Promise<void> {
    await this.sessionModel
      .deleteMany(
        token
          ? { userId: new Types.ObjectId(userId), tokenHash: hash(token) }
          : { userId: new Types.ObjectId(userId) },
      )
      .exec();
  }

  /** Sign the person out everywhere, access tokens included. */
  async endAll(userId: Types.ObjectId): Promise<void> {
    await this.sessionModel.deleteMany({ userId }).exec();
    await this.userModel
      .updateOne(
        { _id: userId },
        { $inc: { tokenVersion: 1 }, $set: { refreshTokens: [] } },
      )
      .exec();
  }

  private lifetimeMs(): number {
    const raw = this.config.get<string>('JWT_REFRESH_EXPIRES') ?? '';
    const match = /^(\d+)\s*([dhm])$/.exec(raw.trim());
    if (!match) return DEFAULT_LIFETIME_DAYS * DAY_MS;
    const unit = { d: DAY_MS, h: DAY_MS / 24, m: 60_000 }[match[2]] as number;
    return Number(match[1]) * unit;
  }
}

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function expired(): UnauthorizedException {
  return new UnauthorizedException('Сессия закончилась, войдите снова');
}
