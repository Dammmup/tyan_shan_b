import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  Restaurant,
  RestaurantDocument,
} from '../../modules/restaurants/restaurant.schema';
import { PERMISSIONS_KEY } from '../decorators/permissions.decorator';
import { Permission } from '../enums';
import { JwtPayload } from '../interfaces/jwt-payload.interface';
import { hasPermission } from '../role-permissions';
import { canCrossRestaurants } from '../utils/tenant';

interface ScopedRequest {
  user?: JwtPayload;
  query?: { restaurantId?: unknown };
  body?: { restaurantId?: unknown };
}

/**
 * Two questions for every request: may this person do this at all, and may they
 * do it in the cafe the request names.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @InjectModel(Restaurant.name)
    private readonly restaurantModel: Model<RestaurantDocument>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ScopedRequest>();
    const { user } = request;
    const required =
      this.reflector.getAllAndOverride<Permission[]>(PERMISSIONS_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];
    if (required.length) {
      if (!user) throw new ForbiddenException('Нужно войти');
      if (!required.every((p) => hasPermission(user, p))) {
        throw new ForbiddenException('Недостаточно прав для этого действия');
      }
    }
    if (user) {
      for (const named of [
        request.query?.restaurantId,
        request.body?.restaurantId,
      ]) {
        await this.assertOwnCafe(user, named);
      }
    }
    return true;
  }

  private async assertOwnCafe(user: JwtPayload, named: unknown) {
    // Anything that is not an id is turned away by validation or finds nothing.
    if (typeof named !== 'string' || !Types.ObjectId.isValid(named)) return;
    if (named === user.restaurantId) return;
    const allowed =
      canCrossRestaurants(user) &&
      (await this.restaurantModel
        .exists({
          _id: new Types.ObjectId(named),
          organizationId: new Types.ObjectId(user.organizationId),
        })
        .exec());
    if (!allowed) throw new ForbiddenException('Нет доступа к этому ресторану');
  }
}
