import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { OrderItemStatus, ProductAvailability } from '../../common/enums';
import {
  Ingredient,
  IngredientDocument,
  Product,
  ProductDocument,
  ProductRecipe,
  ProductRecipeDocument,
} from '../menu/menu.schemas';
import { EventsGateway } from '../events/events.gateway';
import { OrderItem, OrderItemDocument } from './order.schemas';

/**
 * Writes dishes and their ingredients off the stock when they go to the kitchen
 * and puts them back when they come off the bill uncooked.
 *
 * Every change is a database increment, never read-then-write, and balances may
 * go below zero: clamping at zero made a later cancellation return stock that
 * was never there.
 */
@Injectable()
export class StockService {
  constructor(
    @InjectModel(OrderItem.name)
    private readonly itemModel: Model<OrderItemDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(Ingredient.name)
    private readonly ingredientModel: Model<IngredientDocument>,
    @InjectModel(ProductRecipe.name)
    private readonly recipeModel: Model<ProductRecipeDocument>,
    private readonly events: EventsGateway,
  ) {}

  /** The dish goes to the kitchen. Safe to call twice for the same line. */
  async writeOff(item: OrderItemDocument): Promise<void> {
    const claimed = await this.claim(item, true);
    if (claimed) await this.move(item, -1);
  }

  /**
   * The line is being voided. Food that was already being cooked is gone, so
   * only a dish the kitchen had not started goes back on the shelf.
   */
  async giveBack(item: OrderItemDocument): Promise<void> {
    if (item.status !== OrderItemStatus.SENT) return;
    const claimed = await this.claim(item, false);
    if (claimed) await this.move(item, 1);
  }

  /** Flip the line's flag; false means someone already did this. */
  private async claim(item: OrderItemDocument, deducted: boolean) {
    const res = await this.itemModel
      .updateOne(
        {
          _id: item._id,
          stockDeducted: deducted ? { $ne: true } : true,
        },
        { $set: { stockDeducted: deducted } },
      )
      .exec();
    item.stockDeducted = deducted;
    return res.modifiedCount === 1;
  }

  private async move(item: OrderItemDocument, sign: -1 | 1): Promise<void> {
    await this.productModel
      .updateOne(
        { _id: item.productId, trackStock: true },
        { $inc: { stockQty: sign * item.quantity } },
      )
      .exec();
    // Ran out: take the dish off sale. Back in stock: return it, unless a
    // person stopped it.
    const ranOut = await this.productModel
      .updateOne(
        {
          _id: item.productId,
          trackStock: true,
          stockQty: { $lte: 0 },
          availability: ProductAvailability.AVAILABLE,
        },
        {
          $set: {
            availability: ProductAvailability.STOPPED,
            stoppedBy: 'AUTO',
          },
        },
      )
      .exec();
    const returned = await this.productModel
      .updateOne(
        {
          _id: item.productId,
          trackStock: true,
          stockQty: { $gt: 0 },
          availability: ProductAvailability.STOPPED,
          stoppedBy: 'AUTO',
        },
        {
          $set: {
            availability: ProductAvailability.AVAILABLE,
            stoppedBy: null,
          },
        },
      )
      .exec();
    if (ranOut.modifiedCount || returned.modifiedCount) {
      // Another waiter may be about to sell it right now.
      this.events.emitToRestaurant(String(item.restaurantId), 'MENU_CHANGED', {
        entityType: 'Product',
        entityId: String(item.productId),
      });
    }

    const recipe = await this.recipeModel
      .findOne({ productId: item.productId })
      .exec();
    for (const line of recipe?.lines ?? []) {
      const qty = Number(line.qty || 0) * item.quantity;
      if (qty <= 0) continue;
      await this.ingredientModel
        .updateOne(
          { _id: line.ingredientId },
          { $inc: { stockQty: sign * qty } },
        )
        .exec();
    }
  }
}
