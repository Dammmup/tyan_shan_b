import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { EventsModule } from '../events/events.module';
import {
  Category,
  CategorySchema,
  Product,
  ProductSchema,
  Price,
  PriceSchema,
  ModifierGroup,
  ModifierGroupSchema,
  Modifier,
  ModifierSchema,
  Ingredient,
  IngredientSchema,
  ProductRecipe,
  ProductRecipeSchema,
} from './menu.schemas';
import { MenuService } from './menu.service';
import { MenuController } from './menu.controller';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Category.name, schema: CategorySchema },
      { name: Product.name, schema: ProductSchema },
      { name: Price.name, schema: PriceSchema },
      { name: ModifierGroup.name, schema: ModifierGroupSchema },
      { name: Modifier.name, schema: ModifierSchema },
      { name: Ingredient.name, schema: IngredientSchema },
      { name: ProductRecipe.name, schema: ProductRecipeSchema },
    ]),
    AuditModule,
    EventsModule,
  ],
  providers: [MenuService],
  controllers: [MenuController],
  exports: [MenuService, MongooseModule],
})
export class MenuModule {}
