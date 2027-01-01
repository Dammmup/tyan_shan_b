import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcrypt';
import { randomInt } from 'crypto';
import { Model } from 'mongoose';
import { UserStatus } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import {
  hasFullAccess,
  outranks,
  roleRank,
} from '../../common/role-permissions';
import { AttemptLimiter } from '../../common/utils/attempt-limiter';
import { KeyedLock } from '../../common/utils/keyed-lock';
import {
  canCrossRestaurants,
  docFilter,
  tenantFilter,
  toObjectId,
} from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { Role, RoleDocument } from '../roles/role.schema';
import { SessionsService } from '../sessions/sessions.service';
import { User, UserDocument } from './user.schema';
import {
  CreateUserDto,
  ResetPasswordDto,
  SetPinDto,
  UpdateUserDto,
} from './users.dto';

/** People who run the cafe sign in with a PIN that is harder to guess. */
const MANAGER_PIN_LENGTH = 6;
const STAFF_PIN_LENGTH = 4;

@Injectable()
export class UsersService {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Role.name) private readonly roleModel: Model<RoleDocument>,
    private readonly audit: AuditService,
    private readonly sessions: SessionsService,
    private readonly events: EventsGateway,
  ) {}

  /** Two people may not be given the same PIN at the same moment. */
  private readonly pinLock = new KeyedLock();

  /** «Taken» answers say something about other people's PINs: ration them. */
  private readonly takenPins = new AttemptLimiter({
    maxFailures: 10,
    windowMs: 60 * 60 * 1000,
    lockMs: 60 * 60 * 1000,
  });

  async create(user: JwtPayload, dto: CreateUserDto) {
    const email = dto.email.toLowerCase();
    if (await this.userModel.exists({ email }).exec()) {
      throw new BadRequestException('Этот e-mail уже занят');
    }
    const role = await this.assignableRole(user, dto.roleId);
    const { restaurantId } = tenantFilter(user, dto.restaurantId);

    const doc = await this.userModel.create({
      email,
      name: dto.name.trim(),
      passwordHash: await bcrypt.hash(dto.password, 10),
      roleId: role._id,
      organizationId: toObjectId(user.organizationId),
      restaurantId,
      status: UserStatus.ACTIVE,
      refreshTokens: [],
    });
    await this.record(user, doc, 'USER_CREATE', { role: role.name });
    return this.forClient(user, doc, role);
  }

  async list(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    const rows = await this.userModel
      .find({
        organizationId: tenant.organizationId,
        status: { $ne: UserStatus.ARCHIVED },
        // People without a cafe of their own look after all of them.
        restaurantId: { $in: [tenant.restaurantId, null] },
      })
      .select('+pinHash')
      .sort({ name: 1 })
      .exec();
    const roles = await this.roleModel
      .find({ _id: { $in: rows.map((u) => u.roleId) } })
      .exec();
    const roleById = new Map(roles.map((r) => [String(r._id), r]));
    return rows.map((u) =>
      this.forClient(user, u, roleById.get(String(u.roleId)) ?? null),
    );
  }

  async get(user: JwtPayload, id: string) {
    const { doc, role } = await this.load(user, id);
    return this.forClient(user, doc, role);
  }

  async update(user: JwtPayload, id: string, dto: UpdateUserDto) {
    const { doc, role } = await this.load(user, id);
    const self = id === user.userId;
    if (!self) this.assertMayManage(user, role);

    const before = {
      name: doc.name,
      email: doc.email,
      role: role?.name,
      restaurantId: doc.restaurantId ? String(doc.restaurantId) : null,
    };
    let nextRole: RoleDocument | null = role;
    if (dto.roleId && dto.roleId !== String(doc.roleId)) {
      if (self) {
        throw new ForbiddenException('Свою роль изменить нельзя');
      }
      const assigned = await this.assignableRole(user, dto.roleId);
      if (role?.name === 'OWNER') await this.assertNotLastOwner(doc);
      doc.roleId = assigned._id;
      nextRole = assigned;
    }
    if (dto.restaurantId && dto.restaurantId !== String(doc.restaurantId)) {
      if (self && !canCrossRestaurants(user)) {
        throw new ForbiddenException('Свой ресторан изменить нельзя');
      }
      doc.restaurantId = tenantFilter(user, dto.restaurantId).restaurantId;
    }
    if (dto.name?.trim()) doc.name = dto.name.trim();
    if (dto.email && dto.email.toLowerCase() !== doc.email) {
      const email = dto.email.toLowerCase();
      if (await this.userModel.exists({ email }).exec()) {
        throw new BadRequestException('Этот e-mail уже занят');
      }
      doc.email = email;
    }
    const moved = doc.isModified('roleId') || doc.isModified('restaurantId');
    await doc.save();
    // The next request already sees the new role; live connections have to be
    // made anew to follow the right rooms.
    if (moved) this.events.disconnectUser(id);
    await this.record(user, doc, 'USER_UPDATE', {
      before,
      after: {
        name: doc.name,
        email: doc.email,
        role: nextRole?.name,
        restaurantId: doc.restaurantId ? String(doc.restaurantId) : null,
      },
    });
    return this.forClient(user, doc, nextRole);
  }

  async archive(user: JwtPayload, id: string) {
    const { doc, role } = await this.load(user, id);
    if (id === user.userId) {
      throw new ForbiddenException('Себя уволить нельзя');
    }
    this.assertMayManage(user, role);
    if (role?.name === 'OWNER') await this.assertNotLastOwner(doc);
    doc.status = UserStatus.ARCHIVED;
    doc.pinHash = undefined;
    await doc.save();
    await this.signOut(doc);
    await this.record(user, doc, 'USER_ARCHIVE', { role: role?.name });
    return this.forClient(user, doc, role);
  }

  /** Set a PIN, or make one up; a made-up PIN is shown this once. */
  async setPin(user: JwtPayload, id: string, dto: SetPinDto) {
    const { doc, role } = await this.load(user, id);
    if (id !== user.userId) this.assertMayManage(user, role);
    const length =
      role && (hasFullAccess(role.name) || roleRank(role.name) >= 60)
        ? MANAGER_PIN_LENGTH
        : STAFF_PIN_LENGTH;

    const pin = await this.pinLock.run('pin', async () => {
      const chosen = dto.pin
        ? await this.checkedPin(user, doc, dto.pin, length)
        : await this.freePin(doc, length);
      doc.pinHash = await bcrypt.hash(chosen, 10);
      await doc.save();
      return chosen;
    });
    if (id !== user.userId) await this.signOut(doc);
    await this.record(user, doc, 'USER_SET_PIN', { generated: !dto.pin });
    return {
      ...this.forClient(user, doc, role),
      ...(dto.pin ? {} : { generatedPin: pin }),
    };
  }

  /** For someone who forgot their password. */
  async resetPassword(user: JwtPayload, id: string, dto: ResetPasswordDto) {
    const { doc, role } = await this.load(user, id);
    if (id === user.userId) {
      throw new BadRequestException(
        'Свой пароль меняйте в профиле: там нужно ввести текущий',
      );
    }
    this.assertMayManage(user, role);
    const password = dto.password ?? readablePassword();
    doc.passwordHash = await bcrypt.hash(password, 10);
    await doc.save();
    await this.signOut(doc);
    await this.record(user, doc, 'USER_RESET_PASSWORD', {
      generated: !dto.password,
    });
    return {
      ...this.forClient(user, doc, role),
      ...(dto.password ? {} : { generatedPassword: password }),
    };
  }

  // --- who may touch whom ---

  private async load(user: JwtPayload, id: string) {
    const scope = docFilter(user, id);
    const doc = await this.userModel
      .findOne({
        _id: scope._id,
        organizationId: scope.organizationId,
        ...(scope.restaurantId
          ? { restaurantId: { $in: [scope.restaurantId, null] } }
          : {}),
      })
      .select('+pinHash')
      .exec();
    if (!doc) throw new NotFoundException('Сотрудник не найден');
    const role = await this.roleModel.findById(doc.roleId).exec();
    return { doc, role: role as RoleDocument | null };
  }

  private assertMayManage(user: JwtPayload, role: RoleDocument | null): void {
    if (role && !outranks(user, role)) {
      throw new ForbiddenException(
        'Менять можно только тех, у кого прав меньше, чем у вас',
      );
    }
  }

  private async assignableRole(
    user: JwtPayload,
    roleId: string,
  ): Promise<RoleDocument> {
    const role = await this.roleModel
      .findOne({
        _id: toObjectId(roleId, 'roleId'),
        organizationId: toObjectId(user.organizationId),
      })
      .exec();
    if (!role) throw new BadRequestException('Роль не найдена');
    if (!outranks(user, role)) {
      throw new ForbiddenException(
        `Роль ${role.name} может назначить только старший по правам`,
      );
    }
    return role;
  }

  private async assertNotLastOwner(doc: UserDocument): Promise<void> {
    const others = await this.userModel
      .countDocuments({
        _id: { $ne: doc._id },
        organizationId: doc.organizationId,
        roleId: doc.roleId,
        status: UserStatus.ACTIVE,
      })
      .exec();
    if (!others) {
      throw new BadRequestException(
        'Это единственный владелец. Сначала назначьте другого.',
      );
    }
  }

  private async signOut(doc: UserDocument): Promise<void> {
    await this.sessions.endAll(doc._id);
    this.events.disconnectUser(String(doc._id));
  }

  // --- PINs ---

  private async checkedPin(
    user: JwtPayload,
    doc: UserDocument,
    pin: string,
    length: number,
  ): Promise<string> {
    if (pin.length < length) {
      throw new BadRequestException(
        `Для этой роли нужен PIN не короче ${length} цифр`,
      );
    }
    if (isObviousPin(pin)) {
      throw new BadRequestException(
        'Такой PIN легко угадать. Выберите другой или нажмите «Придумать PIN».',
      );
    }
    if (this.takenPins.retryAfterSeconds(user.userId) > 0) {
      throw new HttpException(
        'Слишком много попыток подобрать свободный PIN. Нажмите «Придумать PIN».',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (await this.isPinTaken(pin, doc)) {
      this.takenPins.registerFailure(user.userId);
      throw new BadRequestException(
        'Этот PIN нельзя использовать, выберите другой',
      );
    }
    return pin;
  }

  private async freePin(doc: UserDocument, length: number): Promise<string> {
    for (;;) {
      const pin = String(randomInt(10 ** length)).padStart(length, '0');
      if (!isObviousPin(pin) && !(await this.isPinTaken(pin, doc))) return pin;
    }
  }

  private async isPinTaken(pin: string, except: UserDocument) {
    const others = await this.userModel
      .find({
        _id: { $ne: except._id },
        status: UserStatus.ACTIVE,
        pinHash: { $exists: true, $ne: null },
      })
      .select('+pinHash')
      .exec();
    const hits = await Promise.all(
      others.map((u) => bcrypt.compare(pin, u.pinHash ?? '')),
    );
    return hits.some(Boolean);
  }

  // --- output ---

  private record(
    user: JwtPayload,
    doc: UserDocument,
    action: string,
    meta: Record<string, unknown>,
  ) {
    return this.audit.log({
      organizationId: user.organizationId,
      restaurantId: doc.restaurantId ?? user.restaurantId,
      userId: user.userId,
      action,
      entityType: 'User',
      entityId: String(doc._id),
      meta: { name: doc.name, ...meta },
    });
  }

  private forClient(
    user: JwtPayload,
    doc: UserDocument,
    role: RoleDocument | null,
  ) {
    return {
      id: String(doc._id),
      _id: String(doc._id),
      email: doc.email,
      name: doc.name,
      roleId: String(doc.roleId),
      roleName: role?.name ?? null,
      organizationId: String(doc.organizationId),
      restaurantId: doc.restaurantId ? String(doc.restaurantId) : null,
      status: doc.status,
      hasPin: Boolean(doc.pinHash),
      /** Whether the person asking may change this one. */
      canManage: !role || outranks(user, role),
      createdAt: (doc as unknown as { createdAt?: Date }).createdAt,
    };
  }
}

/** 1111, 1234, 987654: the first things anyone tries. */
export function isObviousPin(pin: string): boolean {
  const steps = [...pin].slice(1).map((d, i) => Number(d) - Number(pin[i]));
  return [0, 1, -1].some((step) => steps.every((s) => s === step));
}

/** Easy to dictate across a counter: no letters that look alike. */
function readablePassword(): string {
  const letters = 'abcdefghkmnpqrstuvwxyz23456789';
  const part = () =>
    Array.from({ length: 4 }, () => letters[randomInt(letters.length)]).join(
      '',
    );
  return `${part()}-${part()}-${part()}`;
}
