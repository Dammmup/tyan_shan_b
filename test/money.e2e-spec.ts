import { MoneyRecoveryService } from '../src/modules/payments/money-recovery.service';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { Cafe } from './support/cafe';

const T = 100;

describe('money', () => {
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

  const transfer = (
    orderId: string,
    table: number,
    who: 'waiter' | 'senior' | 'manager' = 'waiter',
    itemIds?: string[],
  ) =>
    cafe.as(who, 'POST', `/orders/${orderId}/transfer`, {
      targetTableId: String(cafe.ids.tables[table]),
      ...(itemIds ? { itemIds } : {}),
    });

  describe('moving tables', () => {
    it('keeps the deposit when the party moves to a free table', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await cafe.deposit(order, 1000);

      const moved = await transfer(order, 1);
      expect(moved.status).toBeLessThan(300);
      const target = moved.body.target.order;
      expect(target.prepaidTiyns).toBe(1000 * T);
      expect(target.totalTiyns).toBe(5500 * T);

      const paid = await cafe.pay(target._id, { cash: 4500 });
      expect(paid.status).toBe(201);
      const closed = await cafe.closeShift(shift);
      expect(closed.body.expectedCashTiyns).toBe(5500 * T);
    });

    it('carries deposit and discount into the bill the party joins', async () => {
      const host = await cafe.seat(0);
      await cafe.add(host, 'tea', 2);
      const guest = await cafe.seat(1);
      await cafe.add(guest, 'lagman', 2);
      await cafe.deposit(guest, 1000);

      const moved = await transfer(guest, 0, 'senior');
      expect(moved.status).toBeLessThan(300);
      const bill = await cafe.bill(host);
      expect(bill.prepaidTiyns).toBe(1000 * T);
      expect(bill.subtotalTiyns).toBe(6000 * T);
      const left = await cafe.bill(guest);
      expect([left.status, left.prepaidTiyns]).toEqual(['CANCELLED', 0]);
    });

    it('keeps the pre-check on the bill, so moving does not unlock it', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      const tea = await cafe.add(order, 'tea');
      await cafe.precheck(order);
      const moved = await transfer(order, 1);
      const target = moved.body.target.order._id as string;
      const res = await cafe.as(
        'waiter',
        'DELETE',
        `/orders/${target}/items/${tea}`,
      );
      expect(res.status).toBe(403);
    });
  });

  describe('after the pre-check', () => {
    it('a waiter can no longer shrink the bill, a manager can', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      const tea = await cafe.add(order, 'tea');
      await cafe.precheck(order);

      const path = `/orders/${order}/items/${tea}`;
      expect((await cafe.as('waiter', 'DELETE', path)).status).toBe(403);
      expect((await cafe.as('senior', 'DELETE', path)).status).toBe(403);
      const cancel = await cafe.as('waiter', 'POST', `/orders/${order}/cancel`);
      expect(cancel.status).toBe(403);
      expect((await transfer(order, 1, 'waiter', [tea])).status).toBe(403);
      expect((await cafe.bill(order)).subtotalTiyns).toBe(3000 * T);

      expect((await cafe.as('manager', 'DELETE', path)).status).toBe(200);
      expect((await cafe.bill(order)).subtotalTiyns).toBe(2500 * T);
    });

    it('the owner can let the senior waiter do it', async () => {
      await cafe.ok(
        'owner',
        'PATCH',
        `/restaurants/${String(cafe.ids.restaurant)}`,
        { policy: { billEditMinRole: 'SENIOR_WAITER' } },
      );
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      const tea = await cafe.add(order, 'tea');
      await cafe.precheck(order);
      const res = await cafe.as(
        'senior',
        'DELETE',
        `/orders/${order}/items/${tea}`,
      );
      expect(res.status).toBe(200);
      await cafe.ok(
        'owner',
        'PATCH',
        `/restaurants/${String(cafe.ids.restaurant)}`,
        { policy: { billEditMinRole: 'MANAGER' } },
      );
    });

    it('prints again when the bill has grown, not when it is the same', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      await cafe.precheck(order);
      const again = () =>
        cafe.as('waiter', 'POST', `/orders/${order}/precheck`, {});
      expect((await again()).status).toBe(400);
      await cafe.add(order, 'tea');
      expect((await again()).status).toBe(201);
    });
  });

  describe('deposits', () => {
    it('belong to the shift that took them and are returned with the order', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      await cafe.deposit(order, 1000);
      const cancelled = await cafe.as(
        'manager',
        'POST',
        `/orders/${order}/cancel`,
      );
      expect(cancelled.status).toBeLessThan(300);
      const closed = await cafe.closeShift(shift);
      expect(closed.body.expectedCashTiyns).toBe(0);
      const [refund] = await cafe.find('refunds');
      expect(refund.amountTiyns).toBe(1000 * T);
    });

    it('taken in an earlier shift stay in that shift when topped up', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await cafe.deposit(order, 1000);
      const first = await cafe.closeShift(shift, { confirmOpenOrders: true });
      expect(first.body.expectedCashTiyns).toBe(1000 * T);

      const second = await cafe.openShift();
      await cafe.deposit(order, 3000);
      const paid = await cafe.pay(order, { cash: 2500 });
      expect(paid.status).toBe(201);
      const closed = await cafe.closeShift(second);
      expect(closed.body.expectedCashTiyns).toBe(4500 * T);
    });

    it('a waiter may take one but not hand it back', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      expect((await cafe.deposit(order, 1000, 'waiter')).status).toBe(201);
      expect((await cafe.deposit(order, 0, 'waiter')).status).toBe(403);
      expect((await cafe.bill(order)).prepaidTiyns).toBe(1000 * T);
    });
  });

  describe('refunds', () => {
    const paidBill = async () => {
      const order = await cafe.seat(0);
      const lagman = await cafe.add(order, 'lagman', 2);
      await cafe.add(order, 'tea');
      await cafe.send(order);
      const { totalTiyns } = await cafe.bill(order);
      expect((await cafe.pay(order, { cash: totalTiyns / T })).status).toBe(
        201,
      );
      return { order, lagman, totalTiyns };
    };
    const refund = (order: string, body: object, who: any = 'manager') =>
      cafe.as(who, 'POST', `/payments/orders/${order}/refund`, body);

    it('give back a dish with its share of the service charge', async () => {
      const { order, lagman, totalTiyns } = await paidBill();
      const res = await refund(order, {
        reason: 'Остыл',
        items: [{ itemId: lagman, quantity: 1 }],
      });
      expect(res.status).toBe(201);
      const [row] = await cafe.find('refunds');
      expect(row.amountTiyns).toBe(2750 * T);
      const closed = await cafe.closeShift(shift);
      expect(closed.body.expectedCashTiyns).toBe(totalTiyns - 2750 * T);
    });

    it('of a mobile payment leave the drawer alone', async () => {
      const order = await cafe.seat(0);
      await cafe.deposit(order, 1000, 'cashier', { method: 'QR' });
      const lagman = await cafe.add(order, 'lagman', 2);
      expect((await cafe.pay(order, { cash: 500, qr: 4000 })).status).toBe(201);
      const some = {
        reason: 'Остыл',
        items: [{ itemId: lagman, quantity: 1 }],
      };
      // Paid two ways: someone has to say which one the money goes back by.
      expect((await refund(order, some)).status).toBe(400);
      const back = await refund(order, { ...some, method: 'QR' });
      expect(back.status).toBe(201);
      const closed = await cafe.closeShift(shift);
      expect(closed.body.expectedCashTiyns).toBe(500 * T);
    });

    it('never exceed what was paid, however often they are pressed', async () => {
      const { order, totalTiyns } = await paidBill();
      const answers = await Promise.all(
        [1, 2, 3].map(() => refund(order, { reason: 'Ошибка' })),
      );
      expect(answers.filter((a) => a.status === 201)).toHaveLength(1);
      const rows = await cafe.find('refunds');
      const sum = rows.reduce((s, r) => s + r.amountTiyns, 0);
      expect(sum).toBe(totalTiyns);
    });

    it('need the permission and a reason', async () => {
      const { order } = await paidBill();
      expect((await refund(order, { reason: 'Хочу' }, 'cashier')).status).toBe(
        403,
      );
      expect((await refund(order, {})).status).toBe(400);
    });

    it('cannot hand out cash the drawer does not have', async () => {
      const { order } = await paidBill();
      const taken = await cafe.as('cashier', 'POST', `/shifts/${shift}/cash`, {
        type: 'CASH_OUT',
        amountTiyns: 6000 * T,
        reason: 'Инкассация',
      });
      expect(taken.status).toBe(201);
      expect((await refund(order, { reason: 'Ошибка' })).status).toBe(400);
    });
  });

  describe('a power cut half-way', () => {
    const restart = () =>
      cafe.app.get(MoneyRecoveryService).onApplicationBootstrap();

    it('through a deposit keeps the money on the bill', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await cafe.deposit(order, 1000);
      const now = { prepaidTiyns: 0, prepaidMethod: null, moneyPending: true };
      await cafe.set('orders', order, now);
      await restart();
      const [saved] = await cafe.find('orders');
      expect(saved).toMatchObject({
        prepaidTiyns: 1000 * T,
        prepaidMethod: 'CASH',
      });
      expect((await cafe.pay(order, { cash: 4500 })).status).toBe(201);
    });

    it('through a returned deposit does not return it twice', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await cafe.deposit(order, 1000);
      await cafe.deposit(order, 400, 'manager');
      const [deposit] = await cafe.find('payments');
      await cafe.set('payments', String(deposit._id), { refundedTiyns: 0 });
      const now = { prepaidTiyns: 1000 * T, moneyPending: true };
      await cafe.set('orders', order, now);
      await restart();
      expect((await cafe.bill(order)).prepaidTiyns).toBe(400 * T);
      const [after] = await cafe.find('payments');
      expect(after.refundedTiyns).toBe(600 * T);
    });

    it('through a refund does not let the same dish go back again', async () => {
      const order = await cafe.seat(0);
      const lagman = await cafe.add(order, 'lagman', 2);
      const { totalTiyns } = await cafe.bill(order);
      await cafe.pay(order, { cash: totalTiyns / T });
      const body = {
        reason: 'Остыл',
        items: [{ itemId: lagman, quantity: 2 }],
      };
      const path = `/payments/orders/${order}/refund`;
      expect((await cafe.as('manager', 'POST', path, body)).status).toBe(201);
      const [sale] = await cafe.find('payments');
      const undone = { refundedTiyns: 0 };
      await cafe.set('payments', String(sale._id), undone);
      await cafe.set('order_items', lagman, { refundedQuantity: 0 });
      await cafe.set('orders', order, { ...undone, moneyPending: true });
      await restart();
      expect((await cafe.as('manager', 'POST', path, body)).status).toBe(400);
      const [saved] = await cafe.find('orders');
      expect(saved.refundedTiyns).toBe(totalTiyns);
      expect(saved.moneyPending).toBe(false);
    });

    it('through a payment closes the bill and frees the table', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      const { totalTiyns } = await cafe.bill(order);
      await cafe.pay(order, { cash: totalTiyns / T });
      await cafe.set('orders', order, { status: 'OPEN', paidAt: null });
      const busy = { status: 'OCCUPIED', currentOrderId: order };
      await cafe.set('tables', cafe.ids.tables[0], busy);
      await cafe.app.get(PaymentsService).onApplicationBootstrap();
      expect((await cafe.bill(order)).status).toBe('PAID');
      const floor = await cafe.ok('waiter', 'GET', '/tables');
      const table = floor.find(
        (t: { _id: string }) => t._id === String(cafe.ids.tables[0]),
      );
      expect(table.status).toBe('FREE');
      expect((await cafe.pay(order, { cash: 5500 })).status).toBe(400);
    });

    it('leaves no flag behind when nothing went wrong', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await cafe.deposit(order, 1000);
      await cafe.deposit(order, 400, 'manager');
      const other = await cafe.seat(1);
      await cafe.add(other, 'tea');
      expect((await transfer(order, 1, 'manager')).status).toBeLessThan(300);
      const orders = await cafe.find('orders');
      expect(orders.map((o) => o.moneyPending)).toEqual([false, false]);
    });
  });

  describe('several people at once', () => {
    it('adds dishes in parallel without losing any from the total', async () => {
      const order = await cafe.seat(0);
      await Promise.all(
        Array.from({ length: 8 }, () => cafe.add(order, 'tea')),
      );
      expect((await cafe.bill(order)).subtotalTiyns).toBe(8 * 500 * T);
    });

    it('never leaves an unpaid dish on a paid bill', async () => {
      for (let round = 0; round < 6; round += 1) {
        const order = await cafe.seat(round % 6);
        await cafe.add(order, 'lagman');
        await Promise.all([
          cafe.pay(order, { cash: 2750 }),
          cafe.as('waiter', 'POST', `/orders/${order}/items`, {
            productId: String(cafe.ids.tea),
            quantity: 1,
          }),
        ]);
        const bill = await cafe.bill(order);
        if (bill.status !== 'PAID') continue;
        const items = await cafe.find('order_items');
        const mine = items.filter((i) => String(i.orderId) === order);
        expect(mine.reduce((s, i) => s + i.lineTotalTiyns, 0)).toBe(2500 * T);
      }
    });

    it('takes the money for a bill once', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      const answers = await Promise.all(
        [1, 2, 3].map(() => cafe.pay(order, { cash: 2750 })),
      );
      expect(answers.filter((a) => a.status === 201)).toHaveLength(1);
      expect(await cafe.find('payments')).toHaveLength(1);
    });

    it('opens one order per table', async () => {
      const ids = await Promise.all([cafe.seat(0), cafe.seat(0, 'waiter2')]);
      expect(ids[0]).toBe(ids[1]);
      expect(await cafe.find('orders')).toHaveLength(1);
    });
  });

  describe('discounts', () => {
    const discount = async (value: number, type = 'PERCENT') =>
      (
        await cafe.ok('manager', 'POST', '/discounts', {
          name: `Скидка ${value}`,
          type,
          value,
        })
      )._id as string;
    const apply = (order: string, discountId: string, who: any) =>
      cafe.as(who, 'POST', `/discounts/orders/${order}/apply`, { discountId });

    it('are limited by role, whether percent or amount', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      const all = await discount(100);
      const sum = await discount(5000 * T, 'FIXED');
      const ten = await discount(10);
      for (const id of [all, sum]) {
        expect((await apply(order, id, 'cashier')).status).toBe(403);
        expect((await apply(order, id, 'manager')).status).toBe(403);
      }
      expect((await apply(order, ten, 'cashier')).status).toBe(201);
      expect((await cafe.bill(order)).totalTiyns).toBe(4950 * T);
      expect((await apply(order, all, 'owner')).status).toBe(201);
    });

    it('can be taken off, and not changed after the pre-check', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      const ten = await discount(10);
      await apply(order, ten, 'cashier');
      const clear = (who: any) =>
        cafe.as(who, 'DELETE', `/discounts/orders/${order}`);
      expect((await clear('cashier')).status).toBe(200);
      expect((await cafe.bill(order)).totalTiyns).toBe(5500 * T);

      await cafe.precheck(order);
      expect((await apply(order, ten, 'cashier')).status).toBe(403);
      expect((await apply(order, ten, 'manager')).status).toBe(201);
    });
  });

  describe('the drawer', () => {
    it('cannot go below zero', async () => {
      const out = (tenge: number) =>
        cafe.as('cashier', 'POST', `/shifts/${shift}/cash`, {
          type: 'CASH_OUT',
          amountTiyns: tenge * T,
          reason: 'Закуп',
        });
      expect((await out(1)).status).toBe(400);
      await cafe.ok('cashier', 'POST', `/shifts/${shift}/cash`, {
        type: 'CASH_IN',
        amountTiyns: 5000 * T,
        reason: 'Размен',
      });
      const answers = await Promise.all([out(3000), out(3000)]);
      expect(answers.filter((a) => a.status === 201)).toHaveLength(1);
    });

    it('is opened once', async () => {
      await cafe.closeShift(shift);
      const open = () =>
        cafe.as('cashier', 'POST', '/shifts/open', { openingCashTiyns: 0 });
      const answers = await Promise.all([open(), open(), open()]);
      expect(answers.filter((a) => a.status === 201)).toHaveLength(1);
      expect(
        (await cafe.find('shifts')).filter((s) => s.status === 'OPEN'),
      ).toHaveLength(1);
    });
  });

  it('bills whole tenge only', async () => {
    await cafe.set('products', cafe.ids.tea, { basePriceTiyns: 333 * T });
    const order = await cafe.seat(0);
    await cafe.add(order, 'tea');
    const { totalTiyns } = await cafe.bill(order);
    expect(totalTiyns).toBe(366 * T);
    await cafe.set('products', cafe.ids.tea, { basePriceTiyns: 500 * T });
  });
});
