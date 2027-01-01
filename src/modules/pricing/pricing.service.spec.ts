import { OrderItemStatus } from '../../common/enums';
import { PricingService } from './pricing.service';
import { allocateProportionally } from '../../common/utils/payments';

/**
 * computeOrderTotals needs no database, so it is exercised directly. These are
 * the numbers every report reads, so the invariant they encode — total equals
 * subtotal minus discount plus service — is worth pinning down.
 */
describe('PricingService.computeOrderTotals', () => {
  const pricing = new PricingService(
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
  );

  const line = (lineTotalTiyns: number, status = OrderItemStatus.NEW) => ({
    lineTotalTiyns,
    status,
  });

  it('adds up active lines and applies the service charge after the discount', () => {
    const totals = pricing.computeOrderTotals(
      [line(10_000_00), line(5_000_00)],
      0,
      10,
    );
    expect(totals.subtotalTiyns).toBe(15_000_00);
    expect(totals.serviceChargeTiyns).toBe(1_500_00);
    expect(totals.totalTiyns).toBe(16_500_00);
  });

  it('ignores cancelled lines', () => {
    const totals = pricing.computeOrderTotals(
      [line(10_000_00), line(5_000_00, OrderItemStatus.CANCELLED)],
      0,
      10,
    );
    expect(totals.subtotalTiyns).toBe(10_000_00);
  });

  it('charges service on the discounted amount, not the gross', () => {
    const totals = pricing.computeOrderTotals([line(10_000_00)], 2_000_00, 10);
    expect(totals.discountTiyns).toBe(2_000_00);
    expect(totals.serviceChargeTiyns).toBe(800_00);
    expect(totals.totalTiyns).toBe(8_800_00);
  });

  it('never lets a discount exceed the subtotal', () => {
    const totals = pricing.computeOrderTotals([line(1_000_00)], 5_000_00, 10);
    expect(totals.discountTiyns).toBe(1_000_00);
    expect(totals.totalTiyns).toBe(0);
  });

  it('keeps total = subtotal − discount + service for arbitrary bills', () => {
    const cases: Array<[number[], number, number]> = [
      [[1_234_56, 7_890_12], 500_00, 10],
      [[99_99], 33_33, 15],
      [[1, 2, 3], 1, 10],
      [[10_000_00, 20_000_00, 30_000_00], 7_777_77, 12],
    ];
    for (const [lines, discount, percent] of cases) {
      const t = pricing.computeOrderTotals(
        lines.map((v) => line(v)),
        discount,
        percent,
      );
      expect(t.totalTiyns).toBe(
        t.subtotalTiyns - t.discountTiyns + t.serviceChargeTiyns,
      );
    }
  });

  /**
   * The per-product report rebuilds revenue from lines by allocating the
   * order-level discount and service charge across them. It must land on the
   * same total the dashboard shows, or the two reports disagree.
   */
  it('reconciles with the per-line allocation used by the products report', () => {
    const lineTotals = [3_333_00, 3_333_00, 3_334_00];
    const totals = pricing.computeOrderTotals(
      lineTotals.map((v) => line(v)),
      1_111_00,
      10,
    );

    const discountShares = allocateProportionally(
      totals.discountTiyns,
      lineTotals,
    );
    const serviceShares = allocateProportionally(
      totals.serviceChargeTiyns,
      lineTotals,
    );
    const net = lineTotals.reduce(
      (sum, gross, i) => sum + gross - discountShares[i] + serviceShares[i],
      0,
    );

    expect(net).toBe(totals.totalTiyns);
  });

  it('rounds the bill to whole tenge when the house rule says so', () => {
    const cases: Array<[number[], number, number]> = [
      [[1_234_00, 777_00], 201_10, 10],
      [[333_00], 23_31, 10],
      [[1_250_50], 0, 10],
    ];
    for (const [lines, discount, percent] of cases) {
      const t = pricing.computeOrderTotals(
        lines.map((v) => line(v)),
        discount,
        percent,
        true,
      );
      expect(t.totalTiyns % 100).toBe(0);
      expect(t.totalTiyns).toBe(
        t.subtotalTiyns - t.discountTiyns + t.serviceChargeTiyns,
      );
    }
  });

  it('adds nothing for rounding when there is no service charge', () => {
    const t = pricing.computeOrderTotals([line(1_250_50)], 0, 0, true);
    expect(t.serviceChargeTiyns).toBe(0);
    expect(t.totalTiyns).toBe(1_250_50);
  });
});
