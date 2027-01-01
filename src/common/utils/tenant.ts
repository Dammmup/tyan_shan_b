import { Types } from 'mongoose';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { JwtPayload } from '../interfaces/jwt-payload.interface';

export function toObjectId(id: string, label = 'id'): Types.ObjectId {
  if (!Types.ObjectId.isValid(id)) {
    throw new BadRequestException(`Invalid ${label}`);
  }
  return new Types.ObjectId(id);
}

/** Staff who look after the whole organisation rather than one cafe. */
export function canCrossRestaurants(
  user: Pick<JwtPayload, 'role' | 'permissions'>,
): boolean {
  return (
    user.role === 'OWNER' ||
    user.role === 'ADMIN' ||
    Boolean(user.permissions?.includes('RESTAURANT_MANAGE'))
  );
}

export function resolveRestaurantId(
  user: JwtPayload,
  queryRestaurantId?: string,
): string {
  if (!queryRestaurantId || queryRestaurantId === user.restaurantId) {
    if (!user.restaurantId) {
      throw new BadRequestException('restaurantId is required');
    }
    return user.restaurantId;
  }
  if (!canCrossRestaurants(user)) {
    throw new ForbiddenException('Нет доступа к другому ресторану');
  }
  return queryRestaurantId;
}

export function tenantFilter(
  user: JwtPayload,
  restaurantId?: string,
): { organizationId: Types.ObjectId; restaurantId: Types.ObjectId } {
  const rid = resolveRestaurantId(user, restaurantId);
  return {
    organizationId: toObjectId(user.organizationId, 'organizationId'),
    restaurantId: toObjectId(rid, 'restaurantId'),
  };
}

/** Organisation scope, narrowed to the user's own cafe for ordinary staff. */
export function scopeFilter(user: JwtPayload): {
  organizationId: Types.ObjectId;
  restaurantId?: Types.ObjectId;
} {
  const organizationId = toObjectId(user.organizationId, 'organizationId');
  if (canCrossRestaurants(user)) return { organizationId };
  if (!user.restaurantId) {
    throw new ForbiddenException('Сотрудник не привязан к ресторану');
  }
  return {
    organizationId,
    restaurantId: toObjectId(user.restaurantId, 'restaurantId'),
  };
}

/** Filter that finds one document by id only if the user may touch it. */
export function docFilter(user: JwtPayload, id: string, label = 'id') {
  return { _id: toObjectId(id, label), ...scopeFilter(user) };
}
