import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { DiscountType, OrderItemStatus } from '../../common/enums';
import {
  applyPercentDiscount,
  applyPercentMarkup,
  roundToTenge,
} from '../../common/utils/money';
import {
  Product,
  ProductDocument,
  Price,
  PriceDocument,
  Modifier,
  ModifierDocument,
  ModifierGroup,
  ModifierGroupDocument,
} from '../menu/menu.schemas';
import { Discount, DiscountDocument } from '../discounts/discount.schema';
import { OrderItem } from '../orders/order.schemas';

export interface ComputedItemLine {
  productId: Types.ObjectId;
  nameSnapshot: string;
  priceSnapshot: number;
  quantity: number;
  lineTotalTiyns: number;
  modifiers: Array<{
    modifierId: Types.ObjectId;
    nameSnapshot: string;
    priceSnapshot: number;
  }>;
  productionCenter: string;
}

export interface OrderTotals {
  subtotalTiyns: number;
  discountTiyns: number;
  serviceChargeTiyns: number;
  totalTiyns: number;
}

@Injectable()
export class PricingService {
  constructor(
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(Price.name) private readonly priceModel: Model<PriceDocument>,
    @InjectModel(Modifier.name)
    private readonly modifierModel: Model<ModifierDocument>,
    @InjectModel(ModifierGroup.name)
    private readonly groupModel: Model<ModifierGroupDocument>,
    @InjectModel(Discount.name)
    private readonly discountModel: Model<DiscountDocument>,
  ) {}

  async resolveUnitPriceTiyns(
    productId: Types.ObjectId | string,
    restaurantId: Types.ObjectId | string,
    hallId?: Types.ObjectId | string | null,
  ): Promise<{ product: ProductDocument; unitPriceTiyns: number }> {
    const product = await this.productModel.findById(productId).exec();
    if (!product || !product.isActive) {
      throw new NotFoundException('Блюдо не найдено или убрано из меню');
    }
    if (String(product.restaurantId) !== String(restaurantId)) {
      throw new BadRequestException('Блюдо из меню другого ресторана');
    }

    let priceDoc: PriceDocument | null = null;
    if (hallId) {
      priceDoc = await this.priceModel
        .findOne({
          productId: product._id,
          restaurantId,
          hallId,
          isActive: true,
        })
        .exec();
    }
    if (!priceDoc) {
      priceDoc = await this.priceModel
        .findOne({
          productId: product._id,
          restaurantId,
          hallId: null,
          channel: null,
          isActive: true,
        })
        .exec();
    }

    const unitPriceTiyns = priceDoc
      ? Math.trunc(Number(priceDoc.priceTiyns) || 0)
      : Math.trunc(Number(product.basePriceTiyns) || 0);

    return { product, unitPriceTiyns };
  }

  async computeItemLine(input: {
    productId: string;
    quantity: number;
    modifierIds?: string[];
    restaurantId: string;
    hallId?: string | null;
    note?: string;
  }): Promise<ComputedItemLine> {
    const qty = Math.trunc(input.quantity);
    if (qty < 1) {
      throw new BadRequestException('Количество должно быть не меньше 1');
    }

    const { product, unitPriceTiyns } = await this.resolveUnitPriceTiyns(
      input.productId,
      input.restaurantId,
      input.hallId,
    );

    const chosen = await this.resolveModifiers(
      product,
      input.restaurantId,
      input.modifierIds ?? [],
    );
    const modifiers = chosen.map((m) => ({
      modifierId: m._id,
      nameSnapshot: m.name,
      priceSnapshot: Math.trunc(m.priceTiyns),
    }));
    const modifiersTotal = modifiers.reduce((s, m) => s + m.priceSnapshot, 0);

    const priceSnapshot = unitPriceTiyns + modifiersTotal;
    const lineTotalTiyns = priceSnapshot * qty;

    return {
      productId: product._id,
      nameSnapshot: product.name,
      priceSnapshot,
      quantity: qty,
      lineTotalTiyns,
      modifiers,
      productionCenter: product.productionCenter,
    };
  }

  /**
   * The modifiers the guest chose, checked against the dish's own groups: a
   * required choice cannot be skipped and a group's limits hold.
   */
  private async resolveModifiers(
    product: ProductDocument,
    restaurantId: string,
    modifierIds: string[],
  ): Promise<ModifierDocument[]> {
    const ids = [...new Set(modifierIds.map(String))];
    const groupIds = product.modifierGroupIds ?? [];
    if (!ids.length && !groupIds.length) return [];

    const groups = await this.groupModel
      .find({ _id: { $in: groupIds }, isActive: true })
      .exec();
    const available = await this.modifierModel
      .find({
        groupId: { $in: groups.map((g) => g._id) },
        restaurantId,
        isActive: true,
      })
      .exec();
    const byId = new Map(available.map((m) => [String(m._id), m]));
    const chosen = ids.map((id) => byId.get(id));
    if (chosen.some((m) => !m)) {
      throw new BadRequestException(
        `Добавка не относится к блюду «${product.name}» или снята с продажи`,
      );
    }
    const picked = chosen as ModifierDocument[];

    for (const group of groups) {
      const gid = String(group._id);
      const offered = available.filter((m) => String(m.groupId) === gid);
      if (!offered.length) continue;
      const count = picked.filter((m) => String(m.groupId) === gid).length;
      const min = group.required
        ? Math.max(1, group.minSelect || 0)
        : count > 0
          ? group.minSelect || 0
          : 0;
      if (count < min) {
        throw new BadRequestException(
          `«${product.name}»: выберите «${group.name}» (не меньше ${min})`,
        );
      }
      if (group.maxSelect > 0 && count > group.maxSelect) {
        throw new BadRequestException(
          `«${product.name}»: в «${group.name}» можно выбрать не больше ${group.maxSelect}`,
        );
      }
    }
    return picked;
  }

  /**
   * The bill, from its lines. With `roundToTenge` the discount is rounded to a
   * whole tenge and the service charge absorbs the rest, so the total the guest
   * sees is one that can actually be paid in cash.
   */
  computeOrderTotals(
    items: Array<Pick<OrderItem, 'lineTotalTiyns' | 'status'>>,
    discountTiyns: number,
    servicePercent: number,
    roundToWholeTenge = false,
  ): OrderTotals {
    const subtotalTiyns = items
      .filter((i) => i.status !== OrderItemStatus.CANCELLED)
      .reduce((sum, i) => sum + Math.trunc(i.lineTotalTiyns), 0);
    const clamp = (v: number) => Math.min(Math.max(0, v), subtotalTiyns);
    const discount = clamp(
      roundToWholeTenge
        ? roundToTenge(discountTiyns)
        : Math.trunc(discountTiyns),
    );
    const afterDiscount = subtotalTiyns - discount;
    let service = applyPercentMarkup(afterDiscount, servicePercent);
    if (roundToWholeTenge && service > 0) {
      service = Math.max(
        0,
        roundToTenge(afterDiscount + service) - afterDiscount,
      );
    }
    return {
      subtotalTiyns,
      discountTiyns: discount,
      serviceChargeTiyns: service,
      totalTiyns: afterDiscount + service,
    };
  }

  async computeDiscountAmount(
    discountId: string,
    subtotalTiyns: number,
    restaurantId: string,
  ): Promise<{ discount: DiscountDocument; discountTiyns: number }> {
    const discount = await this.discountModel.findById(discountId).exec();
    if (!discount || !discount.isActive) {
      throw new NotFoundException('Скидка не найдена или отключена');
    }
    if (String(discount.restaurantId) !== restaurantId) {
      throw new BadRequestException('Скидка другого ресторана');
    }

    const sub = Math.trunc(subtotalTiyns);
    let discountTiyns = 0;
    if (discount.type === DiscountType.PERCENT) {
      discountTiyns = sub - applyPercentDiscount(sub, discount.value);
    } else {
      discountTiyns = Math.min(sub, Math.trunc(discount.value));
    }
    return { discount, discountTiyns };
  }
}
