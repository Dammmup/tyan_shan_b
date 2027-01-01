import { PaymentMethod } from '../enums';
import {
  allocateProportionally,
  cashTotalTiyns,
  totalsByMethod,
} from './payments';

describe('totalsByMethod', () => {
  it('reports plain payments under their own method', () => {
    const totals = totalsByMethod([
      { method: PaymentMethod.CASH, amountTiyns: 500_00 },
      { method: PaymentMethod.CARD, amountTiyns: 300_00 },
      { method: PaymentMethod.CASH, amountTiyns: 200_00 },
    ]);
    expect(totals.CASH).toEqual({ count: 2, amountTiyns: 700_00 });
    expect(totals.CARD).toEqual({ count: 1, amountTiyns: 300_00 });
  });

  it('expands a split into real tender instead of a SPLIT bucket', () => {
    const totals = totalsByMethod([
      {
        method: PaymentMethod.SPLIT,
        amountTiyns: 1000_00,
        splits: [
          { method: PaymentMethod.CASH, amountTiyns: 400_00 },
          { method: PaymentMethod.CARD, amountTiyns: 600_00 },
        ],
      },
    ]);
    expect(totals.SPLIT).toBeUndefined();
    expect(totals.CASH.amountTiyns).toBe(400_00);
    expect(totals.CARD.amountTiyns).toBe(600_00);
  });

  it('counts a split check once, against its larger part', () => {
    const totals = totalsByMethod([
      {
        method: PaymentMethod.SPLIT,
        amountTiyns: 1000_00,
        splits: [
          { method: PaymentMethod.CASH, amountTiyns: 400_00 },
          { method: PaymentMethod.CARD, amountTiyns: 600_00 },
        ],
      },
    ]);
    expect(totals.CASH.count + totals.CARD.count).toBe(1);
    expect(totals.CARD.count).toBe(1);
  });

  it('counts cash in the drawer including the cash half of splits', () => {
    expect(
      cashTotalTiyns([
        { method: PaymentMethod.CASH, amountTiyns: 250_00 },
        { method: PaymentMethod.CARD, amountTiyns: 900_00 },
        {
          method: PaymentMethod.SPLIT,
          amountTiyns: 500_00,
          splits: [
            { method: PaymentMethod.CASH, amountTiyns: 100_00 },
            { method: PaymentMethod.CARD, amountTiyns: 400_00 },
          ],
        },
      ]),
    ).toBe(350_00);
  });
});

describe('allocateProportionally', () => {
  it('splits an amount in proportion to the weights', () => {
    expect(allocateProportionally(100_00, [50_00, 50_00])).toEqual([
      50_00, 50_00,
    ]);
    expect(allocateProportionally(100_00, [75_00, 25_00])).toEqual([
      75_00, 25_00,
    ]);
  });

  it('never loses a tiyn to rounding', () => {
    const shares = allocateProportionally(1000, [333, 333, 334]);
    expect(shares.reduce((s, v) => s + v, 0)).toBe(1000);
  });

  it('puts the rounding remainder on the largest line', () => {
    const shares = allocateProportionally(10, [1, 1, 100]);
    expect(shares.reduce((s, v) => s + v, 0)).toBe(10);
    expect(shares[2]).toBeGreaterThan(shares[0]);
  });

  it('returns zeros when there is nothing to spread', () => {
    expect(allocateProportionally(0, [10, 20])).toEqual([0, 0]);
    expect(allocateProportionally(500, [0, 0])).toEqual([0, 0]);
  });
});
