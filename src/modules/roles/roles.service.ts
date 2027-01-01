import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { ALL_PERMISSIONS, Permission, UserStatus } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import {
  hasFullAccess,
  hasPermission,
  outranks,
  SYSTEM_ROLE_NAMES,
} from '../../common/role-permissions';
import { toObjectId } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { User, UserDocument } from '../users/user.schema';
import { Role, RoleDocument } from './role.schema';
import { CreateRoleDto, UpdateRoleDto } from './roles.dto';

@Injectable()
export class RolesService {
  constructor(
    @InjectModel(Role.name) private readonly roleModel: Model<RoleDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly audit: AuditService,
  ) {}

  /** Nobody can put a permission into a role that they do not hold. */
  private assertPermissions(user: JwtPayload, perms: string[]) {
    const invalid = perms.filter((p) => !ALL_PERMISSIONS.includes(p as never));
    if (invalid.length) {
      throw new BadRequestException(`Неизвестные права: ${invalid.join(', ')}`);
    }
    if (!perms.every((p) => hasPermission(user, p as Permission))) {
      throw new ForbiddenException('Нельзя дать роли права, которых нет у вас');
    }
  }

  /** System names carry rights of their own, so a custom role may not use one. */
  private async customName(
    user: JwtPayload,
    raw: string,
    own?: RoleDocument,
  ): Promise<string> {
    const name = raw.trim();
    if (!name) throw new BadRequestException('Введите название роли');
    if (SYSTEM_ROLE_NAMES.includes(name.toUpperCase())) {
      throw new BadRequestException(`Название ${name} занято системной ролью`);
    }
    const others = await this.roleModel
      .find({ organizationId: toObjectId(user.organizationId) })
      .select('name')
      .exec();
    const taken = others.some(
      (r) =>
        String(r._id) !== String(own?._id) &&
        r.name.toUpperCase() === name.toUpperCase(),
    );
    if (taken) throw new BadRequestException('Такая роль уже есть');
    return name;
  }

  async create(user: JwtPayload, dto: CreateRoleDto) {
    const name = await this.customName(user, dto.name);
    this.assertPermissions(user, dto.permissions);
    const doc = await this.roleModel.create({
      name,
      permissions: dto.permissions,
      organizationId: toObjectId(user.organizationId),
      isSystem: false,
    });
    await this.record(user, doc, 'ROLE_CREATE', {
      permissions: doc.permissions,
    });
    return doc;
  }

  async list(user: JwtPayload) {
    const rows = await this.roleModel
      .find({ organizationId: toObjectId(user.organizationId) })
      .sort({ name: 1 })
      .exec();
    return rows.map((r) => ({
      ...r.toObject(),
      _id: String(r._id),
      assignable: outranks(user, r),
    }));
  }

  async get(user: JwtPayload, id: string) {
    const doc = await this.roleModel
      .findOne({
        _id: toObjectId(id),
        organizationId: toObjectId(user.organizationId),
      })
      .exec();
    if (!doc) throw new NotFoundException('Роль не найдена');
    return doc;
  }

  /** Changes apply from the holder's next request. */
  async update(user: JwtPayload, id: string, dto: UpdateRoleDto) {
    const doc = await this.get(user, id);
    if (hasFullAccess(doc.name)) {
      throw new BadRequestException(
        'У владельца и администратора всегда полный доступ',
      );
    }
    if (!outranks(user, doc)) {
      throw new ForbiddenException('Эту роль может менять только старший');
    }
    const before = { name: doc.name, permissions: doc.permissions };
    if (dto.name && dto.name.trim() !== doc.name) {
      if (doc.isSystem) {
        throw new BadRequestException('Системную роль нельзя переименовать');
      }
      doc.name = await this.customName(user, dto.name, doc);
    }
    if (dto.permissions) {
      this.assertPermissions(user, dto.permissions);
      doc.permissions = dto.permissions;
    }
    await doc.save();
    await this.record(user, doc, 'ROLE_UPDATE', {
      before,
      after: { name: doc.name, permissions: doc.permissions },
    });
    return doc;
  }

  async remove(user: JwtPayload, id: string) {
    const doc = await this.get(user, id);
    if (doc.isSystem) {
      throw new BadRequestException('Системную роль нельзя удалить');
    }
    if (!outranks(user, doc)) {
      throw new ForbiddenException('Эту роль может удалить только старший');
    }
    const holders = await this.userModel
      .countDocuments({ roleId: doc._id, status: UserStatus.ACTIVE })
      .exec();
    if (holders) {
      throw new BadRequestException(
        `Роль есть у сотрудников: ${holders}. Сначала дайте им другую.`,
      );
    }
    await doc.deleteOne();
    await this.record(user, doc, 'ROLE_DELETE', {});
    return { ok: true };
  }

  private record(
    user: JwtPayload,
    doc: RoleDocument,
    action: string,
    meta: Record<string, unknown>,
  ) {
    return this.audit.log({
      organizationId: user.organizationId,
      restaurantId: user.restaurantId,
      userId: user.userId,
      action,
      entityType: 'Role',
      entityId: String(doc._id),
      meta: { name: doc.name, ...meta },
    });
  }
}
