import { Cafe } from './support/cafe';

const T = 100;

describe('reports', () => {
  let cafe: Cafe;
  let shift: string;

  beforeAll(async () => {
    cafe = await Cafe.open();
  });
  afterAll(() => cafe?.close());
  beforeEach(async () => {
    await cafe.reset();
    shift = await cafe.openShift();
  });

  const report = (path: string) => cafe.ok('owner', 'GET', `/reports/${path}`);
  const sell = async (
    table: number,
    dish: 'lagman' | 'tea',
    who: 'waiter' | 'senior' = 'waiter',
  ) => {
    const order = await cafe.seat(table, who);
    const item = await cafe.add(order, dish, 1, who);
    const { totalTiyns } = await cafe.bill(order);
    expect((await cafe.pay(order, { cash: totalTiyns / T })).status).toBe(201);
    return { order, item };
  };

  it('take refunds off the revenue and show them apart', async () => {
    const { order, item } = await sell(0, 'lagman');
    await sell(1, 'tea');
    await cafe.ok('manager', 'POST', `/payments/orders/${order}/refund`, {
      reason: 'Остыл',
      items: [{ itemId: item, quantity: 1 }],
    });

    const { summary } = await report('dashboard/today');
    expect(summary).toMatchObject({
      revenueTiyns: 3300 * T,
      refundsTiyns: 2750 * T,
      netRevenueTiyns: 550 * T,
      reconciliationDeltaTiyns: 0,
    });
    for (const path of ['by-products', 'by-waiters', 'by-payment-methods']) {
      const { total } = await report(path);
      expect([path, total.netTiyns]).toEqual([path, 550 * T]);
    }
    const drawer = (await report(`shifts/${shift}`)).drawer;
    expect(drawer.expectedTiyns).toBe(550 * T);
  });

  it('work out the average check from the sums', async () => {
    await sell(0, 'lagman');
    await sell(1, 'tea', 'senior');
    await sell(2, 'tea', 'senior');
    const { total } = await report('by-waiters');
    expect(total.averageCheckTiyns).toBe(Math.round((3850 * T) / 3));
  });

  it('agree with the money when a deposit came in an earlier shift', async () => {
    const order = await cafe.seat(0);
    await cafe.add(order, 'lagman');
    await cafe.deposit(order, 1500);
    await cafe.deposit(order, 1000, 'manager');
    await cafe.closeShift(shift, { confirmOpenOrders: true });
    const next = await cafe.openShift();
    await cafe.pay(order, { card: 1750 });

    const first = await report(`shifts/${shift}`);
    const second = await report(`shifts/${next}`);
    expect(first.summary.reconciliationDeltaTiyns).toBe(0);
    expect(first.drawer.expectedTiyns).toBe(1000 * T);
    expect(second.summary).toMatchObject({
      revenueTiyns: 2750 * T,
      prepaidTiyns: 1000 * T,
      reconciliationDeltaTiyns: 0,
    });
  });

  it('do not count a bill joined to another table as a cancellation', async () => {
    const host = await cafe.seat(0);
    await cafe.add(host, 'tea');
    const guest = await cafe.seat(1);
    await cafe.add(guest, 'lagman');
    await cafe.ok('senior', 'POST', `/orders/${guest}/transfer`, {
      targetTableId: String(cafe.ids.tables[0]),
    });
    const { summary } = await report('cancellations');
    expect(summary.ordersCancelled).toBe(0);
  });

  it('survive a time zone that does not exist', async () => {
    await cafe.set('restaurants', cafe.ids.restaurant, {
      timezone: 'Almaty',
    });
    const res = await cafe.as('owner', 'GET', '/reports/dashboard/today');
    expect(res.status).toBe(200);
    expect(res.body.scope.timezone).toBe('Asia/Almaty');
    await cafe.set('restaurants', cafe.ids.restaurant, {
      timezone: 'Asia/Almaty',
    });
  });

  it('list as many checks as asked, and total them all', async () => {
    await sell(0, 'tea');
    await sell(1, 'tea');
    await sell(2, 'tea');
    const res = await report('dashboard/today?limit=2');
    expect(res.paidOrders).toHaveLength(2);
    expect(res.ordersPaid).toBe(3);
  });

  it('the log names people and tables', async () => {
    const order = await cafe.seat(3);
    await cafe.add(order, 'tea');
    await cafe.ok('waiter', 'POST', `/orders/${order}/cancel`);
    const rows = await cafe.ok('owner', 'GET', '/audit?actions=ORDER_CANCEL');
    expect(rows[0]).toMatchObject({
      action: 'ORDER_CANCEL',
      userName: 'waiter',
    });
    expect(rows[0].entityName).toContain('Стол 4');
  });
});
