import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { hasFullAccess, roleRank } from '../../common/role-permissions';
import {
  BillEditRole,
  Restaurant,
  RestaurantDocument,
} from './restaurant.schema';

/** Cafe policy: обслуживание 10% (from printed menu). */
export const SERVICE_CHARGE_PERCENT = 10;

export interface HouseRules {
  servicePercent: number;
  roundToTenge: boolean;
  billEditMinRole: BillEditRole;
  discountLimits: Record<string, number>;
}

/**
 * The owner's rules for one restaurant, with every gap filled in — restaurants
 * created before the rules existed have none stored.
 */
@Injectable()
export class RestaurantPolicyService {
  constructor(
    @InjectModel(Restaurant.name)
    private readonly restaurantModel: Model<RestaurantDocument>,
  ) {}

  async rulesFor(restaurantId: Types.ObjectId | string): Promise<HouseRules> {
    const doc = await this.restaurantModel
      .findById(restaurantId)
      .select('serviceChargePercent policy')
      .exec();
    return houseRules(doc);
  }
}

export function houseRules(
  doc: Pick<Restaurant, 'serviceChargePercent' | 'policy'> | null,
): HouseRules {
  const pct = doc?.serviceChargePercent;
  const limits = doc?.policy?.discountLimits;
  return {
    servicePercent:
      typeof pct === 'number' && pct >= 0 ? pct : SERVICE_CHARGE_PERCENT,
    roundToTenge: doc?.policy?.roundToTenge ?? true,
    billEditMinRole: doc?.policy?.billEditMinRole ?? 'MANAGER',
    discountLimits: {
      SENIOR_WAITER: limits?.SENIOR_WAITER ?? 10,
      CASHIER: limits?.CASHIER ?? 10,
      MANAGER: limits?.MANAGER ?? 30,
    },
  };
}

/** Whether this role may still change a bill the guest has already seen. */
export function mayEditPrintedBill(role: string, rules: HouseRules): boolean {
  return roleRank(role) >= roleRank(rules.billEditMinRole);
}

/** Largest discount, in percent of the bill, this role may give. */
export function discountLimitFor(role: string, rules: HouseRules): number {
  if (hasFullAccess(role)) return 100;
  const { SENIOR_WAITER, CASHIER } = rules.discountLimits;
  return rules.discountLimits[role] ?? Math.min(SENIOR_WAITER, CASHIER);
}
