import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { toObjectId } from '../../common/utils/tenant';
import { AuditService } from '../audit/audit.service';
import { Restaurant, RestaurantDocument } from './restaurant.schema';
import { CreateRestaurantDto, UpdateRestaurantDto } from './restaurants.dto';

/**
 * Secrets never leave the server. The client gets a flag telling it whether a
 * value is stored, so the settings form can show задан without the value.
 */
function redactFiscal(doc: RestaurantDocument) {
  const plain = doc.toObject() as unknown as Record<string, unknown>;
  const fiscal = (plain.fiscal ?? {}) as Record<string, unknown>;
  plain.fiscal = {
    ...fiscal,
    password: undefined,
    apiKey: undefined,
    hasPassword: Boolean(fiscal.password),
    hasApiKey: Boolean(fiscal.apiKey),
  };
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
    return doc;
  }

  async list(user: JwtPayload) {
    const docs = await this.restaurantModel
      .find({ organizationId: toObjectId(user.organizationId), isActive: true })
      .sort({ name: 1 })
      .exec();
    return docs.map(redactFiscal);
  }

  /** Internal lookup — keeps secrets, never returned straight to a client. */
  private async getDoc(user: JwtPayload, id: string) {
    const doc = await this.restaurantModel
      .findOne({
        _id: toObjectId(id),
        organizationId: toObjectId(user.organizationId),
      })
      .exec();
    if (!doc) throw new NotFoundException('Restaurant not found');
    return doc;
  }

  async get(user: JwtPayload, id: string) {
    return redactFiscal(await this.getDoc(user, id));
  }

  async update(user: JwtPayload, id: string, dto: UpdateRestaurantDto) {
    const doc = await this.getDoc(user, id);
    if (dto.name) doc.name = dto.name;
    if (dto.address !== undefined) doc.address = dto.address;
    if (dto.timezone) doc.timezone = dto.timezone;
    if (dto.serviceChargePercent !== undefined) {
      doc.serviceChargePercent = dto.serviceChargePercent;
    }
    if (dto.fiscal) {
      const cur = doc.fiscal || ({} as Restaurant['fiscal']);
      doc.fiscal = {
        ...cur,
        mode: dto.fiscal.mode ?? cur.mode ?? 'mock',
        apiUrl: dto.fiscal.apiUrl ?? cur.apiUrl ?? '',
        login: dto.fiscal.login ?? cur.login ?? '',
        // An empty password means "leave the stored one alone" — the client never
        // receives it back, so it cannot echo it on save.
        password: dto.fiscal.password
          ? dto.fiscal.password
          : (cur.password ?? ''),
        cashboxUniqueNumber:
          dto.fiscal.cashboxUniqueNumber ?? cur.cashboxUniqueNumber ?? '',
        apiKey: dto.fiscal.apiKey ? dto.fiscal.apiKey : (cur.apiKey ?? ''),
        vatEnabled: dto.fiscal.vatEnabled ?? cur.vatEnabled ?? false,
        taxPercent: dto.fiscal.taxPercent ?? cur.taxPercent ?? 12,
        taxType: dto.fiscal.taxType ?? cur.taxType ?? 100,
        checkPath: dto.fiscal.checkPath ?? cur.checkPath ?? '',
        zReportPath: dto.fiscal.zReportPath ?? cur.zReportPath ?? '',
        xReportPath: dto.fiscal.xReportPath ?? cur.xReportPath ?? '',
        moneyOperationPath:
          dto.fiscal.moneyOperationPath ?? cur.moneyOperationPath ?? '',
        cashboxRegistrationNumber: cur.cashboxRegistrationNumber ?? '',
        taxPayerBin: cur.taxPayerBin ?? '',
        taxPayerName: cur.taxPayerName ?? '',
        ofdName: cur.ofdName ?? '',
      };
      doc.markModified('fiscal');
    }
    await doc.save();
    await this.audit.log({
      organizationId: user.organizationId,
      restaurantId: doc._id,
      userId: user.userId,
      action: 'RESTAURANT_UPDATE',
      entityType: 'Restaurant',
      entityId: id,
    });
    return redactFiscal(doc);
  }
}
