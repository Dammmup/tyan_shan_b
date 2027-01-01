import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import {
  docFilter,
  scopeFilter,
  tenantFilter,
  toObjectId,
} from '../../common/utils/tenant';
import { ProductAvailability } from '../../common/enums';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import {
  Category,
  CategoryDocument,
  Product,
  ProductDocument,
  Price,
  PriceDocument,
  ModifierGroup,
  ModifierGroupDocument,
  Modifier,
  ModifierDocument,
  Ingredient,
  IngredientDocument,
  ProductRecipe,
  ProductRecipeDocument,
} from './menu.schemas';
import {
  AdjustIngredientStockDto,
  AdjustStockDto,
  CreateCategoryDto,
  CreateIngredientDto,
  CreateModifierDto,
  CreateModifierGroupDto,
  CreatePriceDto,
  CreateProductDto,
  StopListDto,
  UpdateCategoryDto,
  UpdateIngredientDto,
  UpdateModifierDto,
  UpdateModifierGroupDto,
  UpdateProductDto,
  UpsertRecipeDto,
} from './menu.dto';

@Injectable()
export class MenuService {
  constructor(
    @InjectModel(Category.name)
    private readonly categoryModel: Model<CategoryDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(Price.name) private readonly priceModel: Model<PriceDocument>,
    @InjectModel(ModifierGroup.name)
    private readonly groupModel: Model<ModifierGroupDocument>,
    @InjectModel(Modifier.name)
    private readonly modifierModel: Model<ModifierDocument>,
    @InjectModel(Ingredient.name)
    private readonly ingredientModel: Model<IngredientDocument>,
    @InjectModel(ProductRecipe.name)
    private readonly recipeModel: Model<ProductRecipeDocument>,
    private readonly audit: AuditService,
    private readonly events: EventsGateway,
  ) {}

  /** Who changed the menu, and from what to what. */
  private record(
    user: JwtPayload,
    restaurantId: Types.ObjectId,
    action: string,
    entity: { type: string; id: Types.ObjectId; name?: string },
    meta: Record<string, unknown> = {},
  ) {
    return this.audit.log({
      organizationId: user.organizationId,
      restaurantId,
      userId: user.userId,
      action,
      entityType: entity.type,
      entityId: String(entity.id),
      meta: { name: entity.name, ...meta },
    });
  }

  private async ownCategory(
    restaurantId: Types.ObjectId,
    id: string,
  ): Promise<Types.ObjectId> {
    const doc = await this.categoryModel
      .findOne({ _id: toObjectId(id, 'categoryId'), restaurantId })
      .select('_id')
      .exec();
    if (!doc) throw new BadRequestException('Категория не найдена');
    return doc._id;
  }

  private async ownGroups(
    restaurantId: Types.ObjectId,
    ids: string[],
  ): Promise<Types.ObjectId[]> {
    const wanted = [...new Set(ids)].map((id) => toObjectId(id));
    const found = await this.groupModel
      .countDocuments({ _id: { $in: wanted }, restaurantId })
      .exec();
    if (found !== wanted.length) {
      throw new BadRequestException('Группа добавок не найдена');
    }
    return wanted;
  }

  async createCategory(user: JwtPayload, dto: CreateCategoryDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    return this.categoryModel.create({
      name: dto.name,
      sortOrder: dto.sortOrder ?? 0,
      ...tenant,
      isActive: true,
    });
  }

  listCategories(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    return this.categoryModel
      .find({ ...tenant, isActive: true })
      .sort({ sortOrder: 1 })
      .exec();
  }

  async updateCategory(user: JwtPayload, id: string, dto: UpdateCategoryDto) {
    const doc = await this.categoryModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Категория не найдена');
    if (dto.name !== undefined) doc.name = dto.name;
    if (dto.sortOrder !== undefined) doc.sortOrder = dto.sortOrder;
    if (dto.isActive !== undefined) doc.isActive = dto.isActive;
    await doc.save();
    return doc;
  }

  async softDeleteCategory(user: JwtPayload, id: string) {
    return this.updateCategory(user, id, { isActive: false });
  }

  async createProduct(user: JwtPayload, dto: CreateProductDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    const rid = tenant.restaurantId;
    const doc = await this.productModel.create({
      name: dto.name.trim(),
      categoryId: await this.ownCategory(rid, dto.categoryId),
      basePriceTiyns: Math.trunc(dto.basePriceTiyns),
      productionCenter: dto.productionCenter,
      description: dto.description,
      modifierGroupIds: await this.ownGroups(rid, dto.modifierGroupIds ?? []),
      trackStock: dto.trackStock ?? false,
      stockQty: Math.trunc(dto.stockQty ?? 0),
      ...tenant,
      isActive: true,
    });
    await this.record(user, rid, 'PRODUCT_CREATE', product(doc), {
      priceTiyns: doc.basePriceTiyns,
    });
    return doc;
  }

  async listProducts(
    user: JwtPayload,
    restaurantId?: string,
    categoryId?: string,
    hallId?: string,
  ) {
    const tenant = tenantFilter(user, restaurantId);
    const q: Record<string, unknown> = { ...tenant, isActive: true };
    if (categoryId) q.categoryId = toObjectId(categoryId, 'categoryId');
    const rows = await this.productModel.find(q).sort({ name: 1 }).exec();
    const priceById = await this.specialPrices(tenant.restaurantId, hallId);

    const groupIds = [
      ...new Set(
        rows.flatMap((p) => (p.modifierGroupIds || []).map((id) => String(id))),
      ),
    ];
    const groups = groupIds.length
      ? await this.groupModel
          .find({ _id: { $in: groupIds }, isActive: true })
          .exec()
      : [];
    const modifiers = groupIds.length
      ? await this.modifierModel
          .find({ groupId: { $in: groupIds }, isActive: true })
          .exec()
      : [];
    const modsByGroup = new Map<string, typeof modifiers>();
    for (const m of modifiers) {
      const key = String(m.groupId);
      const list = modsByGroup.get(key) || [];
      list.push(m);
      modsByGroup.set(key, list);
    }
    const groupById = new Map(
      groups.map((g) => [
        String(g._id),
        {
          _id: String(g._id),
          name: g.name,
          minSelect: g.minSelect,
          maxSelect: g.maxSelect,
          required: g.required,
          modifiers: (modsByGroup.get(String(g._id)) || []).map((m) => ({
            _id: String(m._id),
            name: m.name,
            priceTiyns: m.priceTiyns,
            isActive: m.isActive,
          })),
        },
      ]),
    );

    return rows.map((p) => {
      const obj = p.toObject();
      const modifierGroups = (obj.modifierGroupIds || [])
        .map((id) => groupById.get(String(id)))
        .filter(Boolean);
      return {
        ...obj,
        priceTiyns: priceById.get(String(obj._id)) ?? obj.basePriceTiyns,
        modifierGroups,
      };
    });
  }

  /**
   * Prices that replace the one on the dish, by dish. The same order of
   * preference as on the bill: this hall's price, then the general one.
   */
  private async specialPrices(
    restaurantId: Types.ObjectId,
    hallId?: string,
  ): Promise<Map<string, number>> {
    const prices = await this.priceModel
      .find({
        restaurantId,
        isActive: true,
        $or: [
          { hallId: null, channel: null },
          ...(hallId ? [{ hallId: toObjectId(hallId, 'hallId') }] : []),
        ],
      })
      .exec();
    return new Map(
      prices
        .sort((a, b) => Number(Boolean(a.hallId)) - Number(Boolean(b.hallId)))
        .map((p) => [String(p.productId), p.priceTiyns]),
    );
  }

  async updateProduct(user: JwtPayload, id: string, dto: UpdateProductDto) {
    const doc = await this.productModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Блюдо не найдено');
    const before = {
      name: doc.name,
      priceTiyns: doc.basePriceTiyns,
      stockQty: doc.stockQty,
      isActive: doc.isActive,
    };
    const rid = doc.restaurantId;
    if (dto.name?.trim()) doc.name = dto.name.trim();
    if (dto.categoryId !== undefined) {
      doc.categoryId = await this.ownCategory(rid, dto.categoryId);
    }
    if (dto.basePriceTiyns !== undefined) {
      doc.basePriceTiyns = Math.trunc(dto.basePriceTiyns);
    }
    if (dto.productionCenter) doc.productionCenter = dto.productionCenter;
    if (dto.description !== undefined) doc.description = dto.description;
    if (dto.modifierGroupIds !== undefined) {
      doc.modifierGroupIds = await this.ownGroups(rid, dto.modifierGroupIds);
    }
    if (dto.trackStock !== undefined) {
      doc.trackStock = dto.trackStock;
      // Nobody counts it any more, so an empty stock no longer stops it.
      if (!dto.trackStock && doc.stoppedBy === 'AUTO') {
        doc.availability = ProductAvailability.AVAILABLE;
        doc.stoppedBy = null;
      }
    }
    if (dto.stockQty !== undefined) doc.stockQty = Math.trunc(dto.stockQty);
    if (dto.isActive !== undefined) doc.isActive = dto.isActive;
    await doc.save();
    await this.record(user, rid, 'PRODUCT_UPDATE', product(doc), {
      before,
      after: {
        name: doc.name,
        priceTiyns: doc.basePriceTiyns,
        stockQty: doc.stockQty,
        isActive: doc.isActive,
      },
    });
    return doc;
  }

  /** Goods received (+) or written off (−). */
  async adjustStock(user: JwtPayload, id: string, dto: AdjustStockDto) {
    const scope = docFilter(user, id);
    const res = await this.productModel
      .updateOne(scope, {
        $inc: { stockQty: Math.trunc(dto.delta) },
        $set: { trackStock: true },
      })
      .exec();
    if (!res.matchedCount) throw new NotFoundException('Блюдо не найдено');
    // Selling stops by itself when nothing is left and resumes when there is,
    // but a dish that a person stopped waits for a person.
    const available = ProductAvailability.AVAILABLE;
    const stopped = ProductAvailability.STOPPED;
    await this.productModel
      .updateOne(
        { ...scope, stockQty: { $lte: 0 }, availability: available },
        { $set: { availability: stopped, stoppedBy: 'AUTO' } },
      )
      .exec();
    await this.productModel
      .updateOne(
        {
          ...scope,
          stockQty: { $gt: 0 },
          availability: stopped,
          stoppedBy: 'AUTO',
        },
        { $set: { availability: available, stoppedBy: null } },
      )
      .exec();
    const doc = await this.productModel.findOne(scope).exec();
    if (!doc) throw new NotFoundException('Блюдо не найдено');
    await this.record(user, doc.restaurantId, 'STOCK_ADJUST', product(doc), {
      delta: dto.delta,
      stockQty: doc.stockQty,
      reason: dto.reason,
    });
    this.announce(doc);
    return doc;
  }

  listStock(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    return this.productModel
      .find({ ...tenant, isActive: true, trackStock: true })
      .sort({ stockQty: 1, name: 1 })
      .exec();
  }

  async softDeleteProduct(user: JwtPayload, id: string) {
    return this.updateProduct(user, id, { isActive: false });
  }

  async setStopList(user: JwtPayload, id: string, dto: StopListDto) {
    const doc = await this.productModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Блюдо не найдено');
    doc.availability = dto.availability;
    doc.stoppedBy =
      dto.availability === ProductAvailability.AVAILABLE ? null : 'MANUAL';
    await doc.save();
    await this.record(
      user,
      doc.restaurantId,
      'PRODUCT_STOPLIST',
      product(doc),
      { availability: dto.availability },
    );
    this.announce(doc);
    return doc;
  }

  /** Waiters' menus follow the stop list without a reload. */
  private announce(doc: ProductDocument) {
    this.events.emitToRestaurant(String(doc.restaurantId), 'MENU_CHANGED', {
      productId: String(doc._id),
      availability: doc.availability,
      stockQty: doc.stockQty,
    });
  }

  async createPrice(user: JwtPayload, dto: CreatePriceDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    const dish = await this.productModel
      .findOne({ _id: toObjectId(dto.productId, 'productId'), ...tenant })
      .exec();
    if (!dish) throw new NotFoundException('Блюдо не найдено');
    const key = {
      productId: dish._id,
      ...tenant,
      hallId: dto.hallId ? toObjectId(dto.hallId, 'hallId') : null,
      channel: dto.channel ?? null,
    };
    // One price per dish and hall: the new one replaces the old.
    await this.priceModel
      .updateMany({ ...key, isActive: true }, { $set: { isActive: false } })
      .exec();
    const doc = await this.priceModel.create({
      ...key,
      priceTiyns: Math.trunc(dto.priceTiyns),
      isActive: true,
    });
    await this.record(user, tenant.restaurantId, 'PRICE_SET', product(dish), {
      priceTiyns: doc.priceTiyns,
      hallId: dto.hallId,
    });
    return doc;
  }

  listPrices(user: JwtPayload, restaurantId?: string, productId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    const q: Record<string, unknown> = { ...tenant, isActive: true };
    if (productId) q.productId = toObjectId(productId);
    return this.priceModel.find(q).exec();
  }

  async createModifierGroup(user: JwtPayload, dto: CreateModifierGroupDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    return this.groupModel.create({
      name: dto.name,
      required: dto.required ?? false,
      ...groupLimits(dto),
      ...tenant,
      isActive: true,
    });
  }

  listModifierGroups(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    return this.groupModel.find({ ...tenant, isActive: true }).exec();
  }

  async createModifier(user: JwtPayload, dto: CreateModifierDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    const [groupId] = await this.ownGroups(tenant.restaurantId, [dto.groupId]);
    const doc = await this.modifierModel.create({
      name: dto.name.trim(),
      groupId,
      priceTiyns: Math.trunc(dto.priceTiyns),
      ...tenant,
      isActive: true,
    });
    await this.record(
      user,
      tenant.restaurantId,
      'MODIFIER_CREATE',
      { type: 'Modifier', id: doc._id, name: doc.name },
      { priceTiyns: doc.priceTiyns },
    );
    return doc;
  }

  listModifiers(user: JwtPayload, restaurantId?: string, groupId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    const q: Record<string, unknown> = { ...tenant, isActive: true };
    if (groupId) q.groupId = toObjectId(groupId);
    return this.modifierModel.find(q).exec();
  }

  async updateModifierGroup(
    user: JwtPayload,
    id: string,
    dto: UpdateModifierGroupDto,
  ) {
    const doc = await this.groupModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Группа добавок не найдена');
    if (dto.name !== undefined) doc.name = dto.name;
    if (dto.required !== undefined) doc.required = dto.required;
    doc.set(
      groupLimits({
        minSelect: dto.minSelect ?? doc.minSelect,
        maxSelect: dto.maxSelect ?? doc.maxSelect,
      }),
    );
    if (dto.isActive !== undefined) doc.isActive = dto.isActive;
    await doc.save();
    return doc;
  }

  async softDeleteModifierGroup(user: JwtPayload, id: string) {
    return this.updateModifierGroup(user, id, { isActive: false });
  }

  async updateModifier(user: JwtPayload, id: string, dto: UpdateModifierDto) {
    const doc = await this.modifierModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Добавка не найдена');
    const wasTiyns = doc.priceTiyns;
    if (dto.name !== undefined) doc.name = dto.name;
    if (dto.priceTiyns !== undefined)
      doc.priceTiyns = Math.trunc(dto.priceTiyns);
    if (dto.isActive !== undefined) doc.isActive = dto.isActive;
    await doc.save();
    await this.record(
      user,
      doc.restaurantId,
      'MODIFIER_UPDATE',
      { type: 'Modifier', id: doc._id, name: doc.name },
      { wasTiyns, priceTiyns: doc.priceTiyns, isActive: doc.isActive },
    );
    return doc;
  }

  async softDeleteModifier(user: JwtPayload, id: string) {
    return this.updateModifier(user, id, { isActive: false });
  }

  createIngredient(user: JwtPayload, dto: CreateIngredientDto) {
    const tenant = tenantFilter(user, dto.restaurantId);
    return this.ingredientModel.create({
      name: dto.name,
      unit: dto.unit || 'pcs',
      stockQty: dto.stockQty ?? 0,
      ...tenant,
      isActive: true,
    });
  }

  listIngredients(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    return this.ingredientModel
      .find({ ...tenant, isActive: true })
      .sort({ name: 1 })
      .exec();
  }

  async updateIngredient(
    user: JwtPayload,
    id: string,
    dto: UpdateIngredientDto,
  ) {
    const doc = await this.ingredientModel.findOne(docFilter(user, id)).exec();
    if (!doc) throw new NotFoundException('Ингредиент не найден');
    if (dto.name !== undefined) doc.name = dto.name;
    if (dto.unit !== undefined) doc.unit = dto.unit;
    if (dto.stockQty !== undefined) doc.stockQty = dto.stockQty;
    if (dto.isActive !== undefined) doc.isActive = dto.isActive;
    await doc.save();
    return doc;
  }

  async adjustIngredientStock(
    user: JwtPayload,
    id: string,
    dto: AdjustIngredientStockDto,
  ) {
    const scope = docFilter(user, id);
    await this.ingredientModel
      .updateOne(scope, { $inc: { stockQty: dto.delta } })
      .exec();
    const doc = await this.ingredientModel.findOne(scope).exec();
    if (!doc) throw new NotFoundException('Ингредиент не найден');
    await this.record(
      user,
      doc.restaurantId,
      'INGREDIENT_STOCK_ADJUST',
      { type: 'Ingredient', id: doc._id, name: doc.name },
      { delta: dto.delta, stockQty: doc.stockQty, reason: dto.reason },
    );
    return doc;
  }

  async softDeleteIngredient(user: JwtPayload, id: string) {
    return this.updateIngredient(user, id, { isActive: false });
  }

  async upsertRecipe(
    user: JwtPayload,
    productId: string,
    dto: UpsertRecipeDto,
  ) {
    const dish = await this.productModel
      .findOne(docFilter(user, productId))
      .exec();
    if (!dish) throw new NotFoundException('Блюдо не найдено');
    // A line with nothing in it is a line taken off the recipe.
    const lines = dto.lines
      .filter((l) => l.qty > 0)
      .map((l) => ({
        ingredientId: toObjectId(l.ingredientId, 'ingredientId'),
        qty: l.qty,
      }));
    const known = await this.ingredientModel
      .countDocuments({
        _id: { $in: lines.map((l) => l.ingredientId) },
        restaurantId: dish.restaurantId,
      })
      .exec();
    if (known !== new Set(lines.map((l) => String(l.ingredientId))).size) {
      throw new BadRequestException('Ингредиент не найден');
    }
    return this.recipeModel
      .findOneAndUpdate(
        { productId: dish._id },
        {
          productId: dish._id,
          organizationId: dish.organizationId,
          restaurantId: dish.restaurantId,
          lines,
        },
        { upsert: true, returnDocument: 'after' },
      )
      .exec();
  }

  getRecipe(user: JwtPayload, productId: string) {
    return this.recipeModel
      .findOne({
        productId: toObjectId(productId, 'productId'),
        ...scopeFilter(user),
      })
      .exec();
  }

  listRecipes(user: JwtPayload, restaurantId?: string) {
    const tenant = tenantFilter(user, restaurantId);
    return this.recipeModel.find({ ...tenant }).exec();
  }
}

function product(doc: ProductDocument) {
  return { type: 'Product', id: doc._id, name: doc.name };
}

/** A group nobody could satisfy would block the dish from being ordered. */
function groupLimits(dto: { minSelect?: number; maxSelect?: number }) {
  const minSelect = Math.max(0, dto.minSelect ?? 0);
  const maxSelect = Math.max(0, dto.maxSelect ?? 1);
  if (maxSelect > 0 && minSelect > maxSelect) {
    throw new BadRequestException(
      'Минимум добавок не может быть больше максимума',
    );
  }
  return { minSelect, maxSelect };
}
