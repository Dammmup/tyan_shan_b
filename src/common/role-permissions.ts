import { Permission } from './enums';

/** Canonical role → permissions map (seed + sync:roles). */
export const ROLE_PERMISSIONS: Record<string, Permission[]> = {
  OWNER: Object.values(Permission),
  ADMIN: Object.values(Permission),
  MANAGER: [
    Permission.USER_MANAGE,
    Permission.MENU_MANAGE,
    Permission.MENU_STOPLIST,
    Permission.HALL_MANAGE,
    Permission.TABLE_MANAGE,
    Permission.ORDER_CREATE,
    Permission.ORDER_VIEW,
    Permission.ORDER_CANCEL,
    Permission.ORDER_DISCOUNT,
    Permission.KITCHEN_VIEW,
    Permission.KITCHEN_MANAGE,
    Permission.PAYMENT_CREATE,
    Permission.PAYMENT_REFUND,
    Permission.SHIFT_OPEN,
    Permission.SHIFT_CLOSE,
    Permission.SHIFT_CASH,
    Permission.PRINTER_MANAGE,
    Permission.PRINT_JOB_MANAGE,
    Permission.REPORT_VIEW,
    Permission.AUDIT_VIEW,
    Permission.DISCOUNT_MANAGE,
  ],
  /** Senior waiter: discounts + cancel after punch. */
  SENIOR_WAITER: [
    Permission.ORDER_CREATE,
    Permission.ORDER_VIEW,
    Permission.ORDER_CANCEL,
    Permission.ORDER_DISCOUNT,
    Permission.PAYMENT_CREATE,
    Permission.MENU_STOPLIST,
  ],
  /**
   * Regular waiter: no discounts; cancel only NEW items (enforced in service).
   * Settles checks at the table — that is the point of the handheld — but never
   * opens or closes the shift, so the drawer stays the cashier's responsibility.
   */
  WAITER: [
    Permission.ORDER_CREATE,
    Permission.ORDER_VIEW,
    Permission.ORDER_CANCEL,
    Permission.PAYMENT_CREATE,
    Permission.MENU_STOPLIST,
  ],
  CASHIER: [
    Permission.ORDER_VIEW,
    Permission.ORDER_DISCOUNT,
    Permission.PAYMENT_CREATE,
    Permission.SHIFT_OPEN,
    Permission.SHIFT_CLOSE,
    Permission.SHIFT_CASH,
    Permission.REPORT_VIEW,
  ],
  KITCHEN: [Permission.KITCHEN_VIEW, Permission.KITCHEN_MANAGE],
  BAR: [Permission.KITCHEN_VIEW, Permission.KITCHEN_MANAGE],
};

/** Names the system gives a meaning to; a custom role may not take one. */
export const SYSTEM_ROLE_NAMES = Object.keys(ROLE_PERMISSIONS);

/** Seniority. A person may only manage people who rank below them. */
const ROLE_RANK: Record<string, number> = {
  OWNER: 100,
  ADMIN: 90,
  MANAGER: 60,
  SENIOR_WAITER: 40,
  CASHIER: 30,
  WAITER: 20,
  KITCHEN: 10,
  BAR: 10,
};

export function roleRank(role: string): number {
  return ROLE_RANK[role] ?? 20;
}

/** Owner and administrator hold every permission, whatever the role row says. */
export function hasFullAccess(role: string): boolean {
  return role === 'OWNER' || role === 'ADMIN';
}

export function hasPermission(
  user: { role: string; permissions?: string[] },
  permission: Permission,
): boolean {
  return (
    hasFullAccess(user.role) || Boolean(user.permissions?.includes(permission))
  );
}

/**
 * Whether the user stands above a role: may edit its holders and hand it out.
 * Nobody can give away, or take over, a permission they do not have themselves.
 */
export function outranks(
  user: { role: string; permissions?: string[] },
  role: { name: string; permissions?: string[] },
): boolean {
  if (user.role === 'OWNER') return true;
  if (roleRank(role.name) >= roleRank(user.role)) return false;
  return (
    hasFullAccess(user.role) ||
    (role.permissions ?? []).every((p) => user.permissions?.includes(p))
  );
}

/** Can cancel sent/cooking items and apply discounts without admin. */
export function canManageSentItems(role: string): boolean {
  return roleRank(role) >= roleRank('SENIOR_WAITER');
}

export function canApplyOrderDiscount(
  role: string,
  permissions: string[],
): boolean {
  return hasPermission({ role, permissions }, Permission.ORDER_DISCOUNT);
}
