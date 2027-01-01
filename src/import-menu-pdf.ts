/**
 * Load the cafe's printed menu (src/menu-curated.ts).
 *
 *   npm run import:menu                # only into an empty menu
 *   npm run import:menu -- --replace   # hide the current menu, load this one
 *
 * Replaced dishes are switched off rather than deleted: old orders and reports
 * refer to them.
 */
import mongoose from 'mongoose';
import { ProductionCenter } from './common/enums';
import { hasFlag, runScript } from './common/utils/script';
import { CURATED_MENU } from './menu-curated';
import { RestaurantSchema } from './modules/restaurants/restaurant.schema';
import { CategorySchema, ProductSchema } from './modules/menu/menu.schemas';

const CENTER_MAP: Record<string, ProductionCenter> = {
  COLD: ProductionCenter.COLD,
  KITCHEN: ProductionCenter.KITCHEN,
  BAR: ProductionCenter.BAR,
  GRILL: ProductionCenter.GRILL,
  DESSERT: ProductionCenter.DESSERT,
  OTHER: ProductionCenter.OTHER,
};

async function importMenu() {
  const payload = CURATED_MENU;
  const Restaurant = mongoose.model('Restaurant', RestaurantSchema);
  const Category = mongoose.model('Category', CategorySchema);
  const Product = mongoose.model('Product', ProductSchema);

  const restaurants = await Restaurant.find({ isActive: true }).exec();
  const wanted = process.env.RESTAURANT_ID;
  const restaurant = wanted
    ? restaurants.find((r) => String(r._id) === wanted)
    : restaurants[0];
  if (!restaurant || (!wanted && restaurants.length > 1)) {
    throw new Error(
      restaurants.length
        ? `Укажите ресторан в RESTAURANT_ID: ${restaurants.map((r) => `${r.name} ${String(r._id)}`).join(', ')}`
        : 'В базе нет ресторана',
    );
  }
  const organizationId = restaurant.organizationId;
  const current = { restaurantId: restaurant._id, isActive: true };
  const dishes = await Product.countDocuments(current);
  if (dishes && !hasFlag('replace')) {
    throw new Error(
      `В меню «${restaurant.name}» уже есть блюда: ${dishes}. Чтобы заменить его, запустите с флагом --replace.`,
    );
  }
  await Product.updateMany(current, { $set: { isActive: false } });
  await Category.updateMany(current, { $set: { isActive: false } });
  if (dishes) console.log(`Прежнее меню скрыто, блюд: ${dishes}`);

  let createdCats = 0;
  let createdProducts = 0;

  for (let i = 0; i < payload.categories.length; i++) {
    const block = payload.categories[i];
    const cat = await Category.create({
      name: block.category,
      organizationId,
      restaurantId: restaurant._id,
      sortOrder: i + 1,
      isActive: true,
    });
    createdCats += 1;

    const center =
      CENTER_MAP[block.center] ||
      CENTER_MAP[block.items[0]?.productionCenter || ''] ||
      ProductionCenter.KITCHEN;

    for (const item of block.items) {
      const priceTiyns = Math.trunc(item.priceTenge) * 100;
      await Product.create({
        name: item.name,
        description: item.description,
        categoryId: cat._id,
        organizationId,
        restaurantId: restaurant._id,
        basePriceTiyns: priceTiyns,
        productionCenter: CENTER_MAP[item.productionCenter] || center,
        isActive: true,
      });
      createdProducts += 1;
    }
  }

  console.log(
    `«${restaurant.name}»: категорий ${createdCats}, блюд ${createdProducts}`,
  );
}

runScript(importMenu);
