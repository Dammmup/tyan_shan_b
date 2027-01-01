import { PaymentMethod, Tender, TENDERS } from '../enums';

/** Minimal shape both Mongoose documents and lean objects satisfy. */
export interface PaymentLike {
  method: PaymentMethod | string;
  amountTiyns: number;
  splits?: Array<{ method: PaymentMethod | string; amountTiyns: number }>;
}

export interface MethodTotal {
  count: number;
  amountTiyns: number;
}

/**
 * Break payments down to real tender types.
 * A SPLIT row is never reported as its own method — it is expanded into its
 * parts so that every report answers "how much cash" the same way.
 */
export function totalsByMethod(
  payments: PaymentLike[],
): Record<string, MethodTotal> {
  const out: Record<string, MethodTotal> = {};
  const add = (method: string, amount: number, countsAsRow: boolean) => {
    const key = method || 'OTHER';
    if (!out[key]) out[key] = { count: 0, amountTiyns: 0 };
    if (countsAsRow) out[key].count += 1;
    out[key].amountTiyns += Math.trunc(amount) || 0;
  };

  for (const p of payments) {
    if ((p.method as PaymentMethod) === PaymentMethod.SPLIT) {
      const parts = p.splits ?? [];
      // A split check is one guest transaction: count it against the part that
      // carried the larger amount, so counts still sum to the number of checks.
      let leadIndex = 0;
      for (let i = 1; i < parts.length; i += 1) {
        if (
          (parts[i]?.amountTiyns || 0) > (parts[leadIndex]?.amountTiyns || 0)
        ) {
          leadIndex = i;
        }
      }
      parts.forEach((part, i) => {
        add(String(part.method), part.amountTiyns, i === leadIndex);
      });
      continue;
    }
    add(String(p.method), p.amountTiyns, true);
  }
  return out;
}

/** Cash actually landing in the drawer (splits included, change excluded). */
export function cashTotalTiyns(payments: PaymentLike[]): number {
  return totalsByMethod(payments)[PaymentMethod.CASH]?.amountTiyns ?? 0;
}

/**
 * Spread an order-level adjustment (discount, service charge) over its lines in
 * proportion to their value, so that the per-product report sums back to the
 * order total exactly. The rounding remainder lands on the largest line.
 */
export function allocateProportionally(
  amountTiyns: number,
  weights: number[],
): number[] {
  const total = Math.trunc(amountTiyns) || 0;
  const weightSum = weights.reduce((s, w) => s + (Math.trunc(w) || 0), 0);
  if (!total || weightSum <= 0) return weights.map(() => 0);

  const shares = weights.map((w) =>
    Math.trunc((total * (Math.trunc(w) || 0)) / weightSum),
  );
  let remainder = total - shares.reduce((s, v) => s + v, 0);
  if (remainder !== 0) {
    let biggest = 0;
    for (let i = 1; i < weights.length; i += 1) {
      if ((weights[i] || 0) > (weights[biggest] || 0)) biggest = i;
    }
    shares[biggest] = (shares[biggest] || 0) + remainder;
    remainder = 0;
  }
  return shares;
}

/**
 * Same split, but in whole tenge whenever the amount is whole tenge, so that a
 * share of it can be handed back in cash.
 */
export function allocateWholeTenge(
  amountTiyns: number,
  weights: number[],
): number[] {
  const total = Math.trunc(amountTiyns) || 0;
  if (total % 100 !== 0) return allocateProportionally(total, weights);
  return allocateProportionally(total / 100, weights).map((v) => v * 100);
}

/** What came in by each way of paying, without empty ones. */
export function tenderParts(
  docs: PaymentLike[],
): Array<{ method: Tender; amountTiyns: number }> {
  const totals = totalsByMethod(docs);
  return TENDERS.map((method) => ({
    method,
    amountTiyns: totals[method]?.amountTiyns ?? 0,
  })).filter((p) => p.amountTiyns > 0);
}

/** The same, the way a receipt lists it. */
export interface TenderSums {
  cashTiyns: number;
  cardTiyns: number;
  /** Absent on receipts issued before mobile payments were accepted. */
  qrTiyns?: number;
}

const SUM_KEY: Record<Tender, keyof TenderSums> = {
  [PaymentMethod.CASH]: 'cashTiyns',
  [PaymentMethod.CARD]: 'cardTiyns',
  [PaymentMethod.QR]: 'qrTiyns',
};

export function tenderSums(docs: PaymentLike[]): Required<TenderSums> {
  const sums = { cashTiyns: 0, cardTiyns: 0, qrTiyns: 0 };
  for (const p of tenderParts(docs)) sums[SUM_KEY[p.method]] = p.amountTiyns;
  return sums;
}

export function tenderTotal(sums: TenderSums): number {
  return sums.cashTiyns + sums.cardTiyns + (sums.qrTiyns ?? 0);
}
