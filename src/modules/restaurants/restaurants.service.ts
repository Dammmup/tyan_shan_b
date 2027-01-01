import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Permission } from '../../common/enums';
import { hasPermission } from '../../common/role-permissions';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { scopeFilter, toObjectId } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { Restaurant, RestaurantDocument } from './restaurant.schema';
import {
  CreateRestaurantDto,
  FiscalConfigDto,
  UpdateRestaurantDto,
} from './restaurants.dto';
import { houseRules } from './restaurant-policy.service';

/**
 * Secrets never leave the server. The client gets a flag telling it whether a
 * value is stored, so the settings form can show задан without the value.
 * Staff who do not run the cafe only learn whether receipts are fiscal.
 */
function forClient(user: JwtPayload, doc: RestaurantDocument) {
  const plain = doc.toObject() as unknown as Record<string, unknown>;
  const fiscal = (plain.fiscal ?? {}) as Record<string, unknown>;
  const rules = houseRules(doc);
  plain.policy = {
    billEditMinRole: rules.billEditMinRole,
    discountLimits: rules.discountLimits,
    roundToTenge: rules.roundToTenge,
  };
  plain.fiscal = hasPermission(user, Permission.RESTAURANT_MANAGE)
    ? {
        ...fiscal,
        password: undefined,
        apiKey: undefined,
        hasPassword: Boolean(fiscal.password),
        hasApiKey: Boolean(fiscal.apiKey),
      }
    : { mode: fiscal.mode };
  return plain;
}

@Injectable()
export class RestaurantsService {
  constructor(
    @InjectModel(Restaurant.name)
    private readonly restaurantModel: Model<RestaurantDocument>,
    private readonly audit: AuditService,
  ) {}

  async create(user: JwtPayload, dto: CreateRestaurantDto) {
    const doc = await this.restaurantModel.create({
      name: dto.name,
      address: dto.address,
      timezone: dto.timezone ?? 'Asia/Almaty',
      serviceChargePercent: dto.serviceChargePercent ?? 10,
      organizationId: toObjectId(user.organizationId),
      isActive: true,
    });
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: doc._id,
      userId: user.userId,
      action: 'RESTAURANT_CREATE',
      entityType: 'Restaurant',
      entityId: String(doc._id),
    });
    return forClient(user, doc);
  }

  async list(user: JwtPayload) {
    const docs = await this.restaurantModel
      .find({ ...visibleTo(user), isActive: true })
      .sort({ name: 1 })
      .exec();
    return docs.map((doc) => forClient(user, doc));
  }

  /** Internal lookup — keeps secrets, never returned straight to a client. */
  private async getDoc(user: JwtPayload, id: string) {
    const doc = await this.restaurantModel
      .findOne({ $and: [{ _id: toObjectId(id) }, visibleTo(user)] })
      .exec();
    if (!doc) throw new NotFoundException('Ресторан не найден');
    return doc;
  }

  async get(user: JwtPayload, id: string) {
    return forClient(user, await this.getDoc(user, id));
  }

  async update(user: JwtPayload, id: string, dto: UpdateRestaurantDto) {
    const doc = await this.getDoc(user, id);
    if (dto.name) doc.name = dto.name;
    if (dto.address !== undefined) doc.address = dto.address;
    if (dto.timezone) doc.timezone = dto.timezone;
    if (dto.serviceChargePercent !== undefined) {
      doc.serviceChargePercent = dto.serviceChargePercent;
    }
    if (dto.fiscal) this.applyFiscal(doc, dto.fiscal);
    if (dto.policy) {
      const now = houseRules(doc);
      doc.set('policy', {
        billEditMinRole: dto.policy.billEditMinRole ?? now.billEditMinRole,
        roundToTenge: dto.policy.roundToTenge ?? now.roundToTenge,
        discountLimits: { ...now.discountLimits, ...dto.policy.discountLimits },
      });
    }
    await doc.save();
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: doc._id,
      userId: user.userId,
      action: 'RESTAURANT_UPDATE',
      entityType: 'Restaurant',
      entityId: id,
      // Which settings were touched, never their values: some are secrets.
      meta: {
        fields: [
          ...Object.keys(dto).filter((k) => k !== 'fiscal'),
          ...Object.keys(dto.fiscal ?? {}).map((k) => `fiscal.${k}`),
        ],
      },
    });
    return forClient(user, doc);
  }

  private applyFiscal(doc: RestaurantDocument, dto: FiscalConfigDto): void {
    const cur = doc.fiscal;
    const apiUrl = dto.apiUrl?.trim().replace(/\/+$/, '');
    if (apiUrl && !/^https:\/\//i.test(apiUrl) && !isLocalUrl(apiUrl)) {
      throw new BadRequestException(
        'Адрес Webkassa должен начинаться с https://',
      );
    }
    // A stored password belongs to the address it was entered for. Pointing the
    // register elsewhere asks for it again instead of sending it there.
    const moved =
      apiUrl !== undefined && Boolean(cur.apiUrl) && apiUrl !== cur.apiUrl;
    if (moved && !dto.password && cur.password) {
      throw new BadRequestException(
        'Адрес Webkassa изменился, введите пароль заново',
      );
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password, apiKey, taxType, ...plain } = dto;
    for (const [key, value] of Object.entries(plain)) {
      if (value === undefined) continue;
      doc.set(
        `fiscal.${key}`,
        typeof value === 'string' ? value.trim() : value,
      );
    }
    if (apiUrl !== undefined) doc.set('fiscal.apiUrl', apiUrl);
    // Empty means "leave the stored one alone": the client never receives a
    // secret back, so it cannot echo it on save.
    if (password) doc.set('fiscal.password', password);
    if (apiKey) doc.set('fiscal.apiKey', apiKey);
  }
}

/** Ordinary staff see their own cafe; the owner sees every one of them. */
function visibleTo(user: JwtPayload) {
  const scope = scopeFilter(user);
  return scope.restaurantId
    ? { organizationId: scope.organizationId, _id: scope.restaurantId }
    : { organizationId: scope.organizationId };
}

function isLocalUrl(url: string): boolean {
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url);
}
