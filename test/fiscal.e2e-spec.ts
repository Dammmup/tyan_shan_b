import { Cafe, eventually } from './support/cafe';
import { FakeWebkassa } from './support/fake-webkassa';

const T = 100;

describe('receipts and the fiscal shift', () => {
  let cafe: Cafe;
  let register: FakeWebkassa;
  let shift: string;

  beforeAll(async () => {
    process.env.WEBKASSA_TIMEOUT_MS = '1500';
    register = await FakeWebkassa.start();
    cafe = await Cafe.open();
  });
  afterAll(async () => {
    await cafe?.close();
    await register?.stop();
  });

  /** VAT is on here to check its arithmetic; the cafe itself works without. */
  const configure = (extra: Record<string, unknown> = {}) =>
    cafe.set('restaurants', cafe.ids.restaurant, {
      fiscal: {
        mode: 'webkassa',
        apiUrl: register.url,
        login: 'l',
        password: 'p',
        apiKey: 'test-key',
        cashboxUniqueNumber: 'BOX',
        vatEnabled: true,
        taxPercent: 16,
        ...extra,
      },
    });

  beforeEach(async () => {
    // Let the queue of the previous test finish before its data goes away.
    register.mode = 'ok';
    await settled();
    register.reset();
    await cafe.reset();
    await configure();
    shift = await cafe.openShift();
  });

  const unsent = () =>
    cafe.ok('cashier', 'GET', '/payments/fiscal/unsent') as Promise<any[]>;
  const settled = () =>
    eventually(
      async () => {
        const rows = await unsent();
        if (rows.length) {
          await cafe.as('cashier', 'POST', '/payments/fiscal/retry');
        }
        return rows;
      },
      (rows) => rows.length === 0,
      15_000,
    );

  const sellTea = async (table = 0) => {
    const order = await cafe.seat(table);
    await cafe.add(order, 'tea');
    const paid = await cafe.pay(order, { cash: 550 });
    expect(paid.status).toBe(201);
    return order;
  };

  it('a sale carries dishes, service charge, VAT and both tenders', async () => {
    const order = await cafe.seat(0);
    await cafe.add(order, 'lagman', 2);
    await cafe.add(order, 'tea');
    await cafe.pay(order, { cash: 3000, card: 3050 });
    await settled();
    expect(register.rejected).toEqual([]);
    const [sale] = register.accepted;
    expect(sale.total).toBe(6050 * T);
    expect(sale.body.Positions[0]).toMatchObject({
      PositionName: 'Лагман',
      Count: 2,
      Price: 2500,
      TaxPercent: 16,
      Tax: 689.66,
    });
    expect(sale.body.Payments).toEqual([
      { PaymentType: 0, Sum: 3000 },
      { PaymentType: 1, Sum: 3050 },
    ]);
  });

  it('a mobile payment has its own code, on the sale and on the refund', async () => {
    const order = await cafe.seat(0);
    const lagman = await cafe.add(order, 'lagman', 2);
    await cafe.add(order, 'tea');
    await cafe.pay(order, { cash: 1000, qr: 5050 });
    await settled();
    await cafe.ok('manager', 'POST', `/payments/orders/${order}/refund`, {
      reason: 'Остыл',
      items: [{ itemId: lagman, quantity: 1 }],
      method: 'QR',
    });
    await settled();
    expect(register.rejected).toEqual([]);
    expect(register.accepted.map((r) => r.body.Payments)).toEqual([
      [
        { PaymentType: 0, Sum: 1000 },
        { PaymentType: 4, Sum: 5050 },
      ],
      [{ PaymentType: 4, Sum: 2750 }],
    ]);
  });

  it('a payer without VAT gets receipts without it', async () => {
    await configure({ vatEnabled: false });
    await sellTea();
    await settled();
    expect(register.accepted[0].body.Positions[0]).toMatchObject({
      TaxType: 0,
      Tax: 0,
    });
  });

  it('prints the register’s own layout with the QR code', async () => {
    await sellTea();
    await settled();
    const slips = await eventually(
      () => cafe.find('print_jobs'),
      (jobs) => jobs.some((j) => j.payload.agent.ticketType === 'fiscal'),
    );
    const slip = slips.find((j) => j.payload.agent.ticketType === 'fiscal');
    expect(slip?.payload.agent.richLines).toContainEqual(
      expect.objectContaining({ kind: 'qr', value: 'https://consumer.test/1' }),
    );
  });

  it('a receipt can be found by its bill and printed again', async () => {
    const order = await sellTea();
    await settled();
    await cafe.ok('manager', 'POST', `/payments/orders/${order}/refund`, {
      reason: 'Остыл',
    });
    await settled();
    const receipts = (await cafe.ok(
      'cashier',
      'GET',
      `/payments/orders/${order}/receipts`,
    )) as any[];
    expect(receipts.map((r) => r.type)).toEqual(['payment', 'refund']);
    expect(receipts.every((r) => r.status === 'SENT' && r.number)).toBe(true);

    const before = (await cafe.find('print_jobs')).length;
    await cafe.ok(
      'cashier',
      'POST',
      `/payments/fiscal/${receipts[0].id}/print`,
    );
    expect(await cafe.find('print_jobs')).toHaveLength(before + 1);
    expect(
      (await cafe.as('kitchen', 'GET', `/payments/orders/${order}/receipts`))
        .status,
    ).toBe(403);
  });

  describe('with no connection', () => {
    it('sales go on and every receipt arrives later, once, in order', async () => {
      register.mode = 'down';
      await sellTea(0);
      await sellTea(1);
      const closed = await cafe.closeShift(shift);
      expect(closed.status).toBe(409);
      const forced = await cafe.closeShift(shift, {
        forceWithoutZReport: true,
      });
      expect(forced.body.status).toBe('CLOSED');
      expect(forced.body.expectedCashTiyns).toBe(1100 * T);
      expect(register.accepted).toHaveLength(0);
      await cafe.openShift();
      await sellTea(2);

      register.mode = 'ok';
      await settled();
      expect(register.kinds()).toEqual(['sale', 'sale', 'z', 'sale']);
    });

    it('a register that never answers does not hold the guest', async () => {
      register.mode = 'silent';
      const started = Date.now();
      await sellTea();
      expect(Date.now() - started).toBeLessThan(10_000);
      expect((await unsent()).length).toBe(1);
      register.mode = 'ok';
      await settled();
      expect(register.kinds()).toEqual(['sale']);
    });

    it('a lost answer does not make a second receipt', async () => {
      register.mode = 'lost-answer';
      await sellTea();
      register.mode = 'ok';
      await settled();
      expect(register.kinds()).toEqual(['sale']);
      const [payment] = await cafe.find('payments');
      expect(payment.fiscalStatus).toBe('SENT');
      expect(payment.fiscalReceiptNo).toBe('1000');
    });
  });

  describe('the shift', () => {
    it('closes with a Z-report', async () => {
      await sellTea();
      const closed = await cafe.closeShift(shift);
      expect(closed.status).toBe(201);
      await settled();
      expect(register.kinds()).toEqual(['sale', 'z']);
      const [row] = await cafe.find('shifts');
      expect(row.fiscalZReportNumber).toBe('7');
    });

    it('closes even when nothing was sold', async () => {
      const closed = await cafe.closeShift(shift);
      expect(closed.status).toBe(201);
      await settled();
      const [row] = await cafe.find('shifts');
      expect([row.status, row.fiscalStatus]).toEqual(['CLOSED', 'SENT']);
    });

    it('a register shift over 24 hours old is closed and the sale goes on', async () => {
      register.tired = true;
      register.shiftOpen = true;
      await sellTea();
      await settled();
      expect(register.kinds()).toEqual(['z', 'sale']);
    });

    it('asks before closing over guests who are still seated', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'tea');
      const asked = await cafe.closeShift(shift);
      expect(asked.status).toBe(409);
      expect(asked.body.code).toBe('OPEN_ORDERS');
      const closed = await cafe.closeShift(shift, { confirmOpenOrders: true });
      expect(closed.status).toBe(201);
      expect(closed.body.openOrdersAtClose).toBe(1);
    });

    it('reports cash put in and taken out', async () => {
      const move = (type: string, tenge: number) =>
        cafe.ok('cashier', 'POST', `/shifts/${shift}/cash`, {
          type,
          amountTiyns: tenge * T,
          reason: 'Размен',
        });
      await move('CASH_IN', 5000);
      await move('CASH_OUT', 2000);
      await settled();
      expect(register.accepted.map((d) => d.total)).toEqual([5000, -2000]);
    });
  });

  describe('deposits and refunds', () => {
    it('a deposit has its own receipt, if the owner chose so', async () => {
      await configure({ prepaymentReceipt: 'SEPARATE' });
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await cafe.deposit(order, 1000);
      await cafe.pay(order, { card: 4500 });
      await settled();
      expect(register.rejected).toEqual([]);
      expect(register.accepted.map((d) => d.total)).toEqual([
        1000 * T,
        4500 * T,
      ]);
    });

    it('otherwise the final receipt covers the whole bill, once', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await cafe.deposit(order, 1000);
      await cafe.pay(order, { card: 4500 });
      await settled();
      expect(register.accepted).toHaveLength(1);
      expect(register.accepted[0].body.Payments).toEqual([
        { PaymentType: 0, Sum: 1000 },
        { PaymentType: 1, Sum: 4500 },
      ]);
      const slips = await cafe.find('print_jobs', {
        'payload.type': 'fiscal',
      });
      expect(slips).toHaveLength(1);
      const sent = JSON.stringify(register.accepted[0].body);
      expect(sent).not.toMatch(/предоплат/i);
    });

    it('our own slip says how much of the total was the deposit', async () => {
      await configure({ mode: 'mock', vatEnabled: false });
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await cafe.deposit(order, 1000);
      await cafe.pay(order, { cash: 4500 });
      const slips = await cafe.find('print_jobs', { 'payload.type': 'fiscal' });
      expect(slips).toHaveLength(1);
      const text = slips[0].payload.lines.join('\n');
      expect(text).toMatch(/ИТОГО: +5 500 ₸/);
      expect(text).toMatch(/Наличные: +5 500 ₸/);
      expect(text).toMatch(/предоплата: +1 000 ₸/);
      expect(text).toContain('Без НДС');
    });

    it('a deposit that covers the whole bill still ends in one receipt', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await cafe.deposit(order, 5500);
      expect((await cafe.pay(order, { cash: 0 })).status).toBe(201);
      await settled();
      expect(register.rejected).toEqual([]);
      expect(register.accepted.map((d) => d.total)).toEqual([5500 * T]);
    });

    it('a deposit without a receipt is given back without one', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await cafe.deposit(order, 1000);
      await cafe.deposit(order, 400, 'manager');
      await cafe.ok('manager', 'POST', `/orders/${order}/cancel`);
      await settled();
      const refunds = await cafe.find('refunds');
      expect(refunds.map((r) => r.fiscalStatus)).toEqual(['NONE', 'NONE']);
      expect(register.accepted).toEqual([]);
      expect(register.rejected).toEqual([]);
      const slips = await cafe.find('print_jobs', {
        'payload.type': 'fiscal',
      });
      expect(slips).toEqual([]);
    });

    it('the whole bill goes back on one receipt, deposit included', async () => {
      const order = await cafe.seat(0);
      const lagman = await cafe.add(order, 'lagman', 2);
      await cafe.add(order, 'tea');
      await cafe.deposit(order, 1000);
      await cafe.pay(order, { card: 5050 });
      const url = `/payments/orders/${order}/refund`;
      await cafe.ok('manager', 'POST', url, {
        reason: 'Остыл',
        method: 'CARD',
        items: [{ itemId: lagman, quantity: 1 }],
      });
      await cafe.ok('manager', 'POST', url, { reason: 'Остальное' });
      await settled();
      expect(register.rejected).toEqual([]);
      expect(register.accepted.map((d) => [d.kind, d.total])).toEqual([
        ['sale', 6050 * T],
        ['refund', 2750 * T],
        ['refund', 3300 * T],
      ]);
      expect(register.accepted[2].body.Payments).toEqual([
        { PaymentType: 0, Sum: 1000 },
        { PaymentType: 1, Sum: 2300 },
      ]);
      const closed = await cafe.closeShift(shift);
      expect(closed.body.expectedCashTiyns).toBe(0);
    });

    it('a deposit that had its receipt is still counted in after a switch', async () => {
      await configure({ prepaymentReceipt: 'SEPARATE' });
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await cafe.deposit(order, 1000);
      await settled();
      await configure();
      await cafe.pay(order, { card: 4500 });
      await settled();
      expect(register.rejected).toEqual([]);
      expect(register.accepted.map((d) => d.total)).toEqual([
        1000 * T,
        4500 * T,
      ]);
    });

    it('a refund names the receipt it reverses', async () => {
      const order = await cafe.seat(0);
      const lagman = await cafe.add(order, 'lagman', 2);
      await cafe.add(order, 'tea');
      await cafe.pay(order, { cash: 6050 });
      const url = `/payments/orders/${order}/refund`;
      await cafe.ok('manager', 'POST', url, {
        reason: 'Остыл',
        items: [{ itemId: lagman, quantity: 1 }],
      });
      await cafe.ok('manager', 'POST', url, { reason: 'Остальное' });
      await settled();
      expect(register.rejected).toEqual([]);
      expect(register.accepted.map((d) => [d.kind, d.total])).toEqual([
        ['sale', 6050 * T],
        ['refund', 2750 * T],
        ['refund', 3300 * T],
      ]);
    });

    it('a deposit that had a receipt is returned with one', async () => {
      await configure({ prepaymentReceipt: 'SEPARATE' });
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      await cafe.deposit(order, 1000);
      await cafe.ok('manager', 'POST', `/orders/${order}/cancel`);
      await settled();
      expect(register.accepted.map((d) => [d.kind, d.total])).toEqual([
        ['sale', 1000 * T],
        ['refund', 1000 * T],
      ]);
    });
  });

  it('a discounted bill with a deposit and a partial refund still adds up', async () => {
    const { _id: discount } = await cafe.ok('owner', 'POST', '/discounts', {
      name: '7%',
      type: 'PERCENT',
      value: 7,
    });
    const order = await cafe.seat(0);
    const lagman = await cafe.add(order, 'lagman', 3);
    await cafe.add(order, 'shashlik');
    await cafe.add(order, 'tea');
    await cafe.ok('manager', 'POST', `/discounts/orders/${order}/apply`, {
      discountId: discount,
    });
    await cafe.deposit(order, 2000);
    const { totalTiyns } = await cafe.bill(order);
    const paid = await cafe.pay(order, {
      cash: 1000,
      card: totalTiyns / T - 3000,
    });
    expect(paid.status).toBe(201);
    const url = `/payments/orders/${order}/refund`;
    await cafe.ok('manager', 'POST', url, {
      reason: 'Остыл',
      method: 'CARD',
      items: [{ itemId: lagman, quantity: 1 }],
    });
    await cafe.ok('manager', 'POST', url, { reason: 'Остальное' });
    await settled();
    expect(register.rejected).toEqual([]);
    const sum = (kind: string) =>
      register.accepted
        .filter((d) => d.kind === kind)
        .reduce((s, d) => s + d.total, 0);
    expect(sum('sale')).toBe(totalTiyns);
    expect(sum('refund')).toBe(totalTiyns);
  });
});
