import { ProductionCenter } from '../enums';

export const CENTER_LABEL_RU: Record<string, string> = {
  [ProductionCenter.COLD]: 'Холодный цех',
  [ProductionCenter.KITCHEN]: 'Китайский / горячий цех',
  [ProductionCenter.BAR]: 'Бар',
  [ProductionCenter.GRILL]: 'Мангал',
  [ProductionCenter.DESSERT]: 'Десерты',
  [ProductionCenter.OTHER]: 'Прочее',
};

/** The name guests know; an internal name such as «Главный» never prints. */
export function cafeTitle(restaurantName?: string | null): string {
  const n = (restaurantName || '').trim();
  if (!n || /^главн/i.test(n)) return 'Кафе «Тянь-Шань»';
  return `Кафе «${n}»`;
}

/** Short number printed on tickets and called out at the counter. */
export function orderNumber(orderId: unknown): string {
  return String(orderId).slice(-6).toUpperCase();
}

/** «Лагман (острый, двойная порция) — без лука» */
export function dishLabel(item: {
  nameSnapshot: string;
  modifiers?: Array<{ nameSnapshot: string }>;
  note?: string | null;
}): string {
  const mods = (item.modifiers ?? [])
    .map((m) => m.nameSnapshot)
    .filter(Boolean)
    .join(', ');
  const note = item.note?.trim();
  return `${item.nameSnapshot}${mods ? ` (${mods})` : ''}${note ? ` — ${note}` : ''}`;
}
