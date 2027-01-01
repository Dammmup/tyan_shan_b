import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { Restaurant, RestaurantSchema } from './restaurant.schema';
import { RestaurantPolicyService } from './restaurant-policy.service';
import { RestaurantsService } from './restaurants.service';
import { RestaurantsController } from './restaurants.controller';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Restaurant.name, schema: RestaurantSchema },
    ]),
    AuditModule,
  ],
  providers: [RestaurantsService, RestaurantPolicyService],
  controllers: [RestaurantsController],
  exports: [RestaurantsService, RestaurantPolicyService, MongooseModule],
})
export class RestaurantsModule {}
