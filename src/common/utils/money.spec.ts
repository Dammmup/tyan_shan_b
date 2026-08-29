import {
  applyFixedDiscount,
  applyPercentDiscount,
  applyPercentMarkup,
  tengeToTiyns,
  tiynsToTengeDisplay,
} from './money';

describe('money helpers', () => {
  it('converts tenge <-> tiyns without float drift', () => {
    expect(tengeToTiyns(100)).toBe(10000);
    expect(tiynsToTengeDisplay(10000)).toBe(100);
    expect(tengeToTiyns(99.99)).toBe(9999);
  });

  it('applies percent discount and markup on integer tiyns', () => {
    expect(applyPercentDiscount(10000, 10)).toBe(9000);
    expect(applyPercentMarkup(10000, 10)).toBe(1000);
    expect(applyFixedDiscount(10000, 1500)).toBe(8500);
  });
});
