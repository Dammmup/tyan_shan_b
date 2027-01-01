/** Money helpers — always integer tiyns (1 tenge = 100 tiyns). Never use float. */
export function tengeToTiyns(tenge: number): number {
  return Math.round(tenge * 100);
}

export function tiynsToTengeDisplay(tiyns: number): number {
  return Math.trunc(tiyns) / 100;
}

/** "12 500 ₸" — the one way amounts are written on tickets and in messages. */
export function formatTenge(tiyns: number): string {
  const value = Math.trunc(tiyns) || 0;
  const [intPart, frac = '00'] = Math.abs(value / 100)
    .toFixed(2)
    .split('.');
  const spaced = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const sign = value < 0 ? '−' : '';
  return `${sign}${spaced}${frac === '00' ? '' : `,${frac}`} ₸`;
}

/** Nearest whole tenge, in tiyns. There is no coin below one tenge. */
export function roundToTenge(tiyns: number): number {
  return Math.round(tiyns / 100) * 100;
}

export function applyPercentDiscount(
  amountTiyns: number,
  percent: number,
): number {
  const p = Math.max(0, Math.min(100, Math.trunc(percent)));
  return Math.trunc((amountTiyns * (100 - p)) / 100);
}

/** Apply percent markup (e.g. service charge) to tiyns amount. */
export function applyPercentMarkup(
  amountTiyns: number,
  percent: number,
): number {
  const p = Math.max(0, Math.min(100, Math.trunc(percent)));
  return Math.trunc((Math.trunc(amountTiyns) * p) / 100);
}

export function applyFixedDiscount(
  amountTiyns: number,
  discountTiyns: number,
): number {
  return Math.max(0, Math.trunc(amountTiyns) - Math.trunc(discountTiyns));
}
