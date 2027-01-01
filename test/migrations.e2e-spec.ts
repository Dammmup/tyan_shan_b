import * as bcrypt from 'bcrypt';
import { Types } from 'mongoose';
import { MIGRATIONS, migrate } from '../src/modules/migrations/migrations';
import { Cafe } from './support/cafe';

const T = 100;

/** Data as earlier versions left it, then the first start of this one. */
describe('a database written by an earlier version', () => {
  let cafe: Cafe;
  const order = new Types.ObjectId();
  const shift = new Types.ObjectId();
  const discount = new Types.ObjectId();

  beforeAll(async () => {
    cafe = await Cafe.open();
    const { ids, users } = cafe;
    const here = { organizationId: ids.org, restaurantId: ids.restaurant };
    await cafe.db.collection('migrations').deleteMany({});

    await cafe.set('restaurants', ids.restaurant, {
      fiscal: {
        mode: 'mock',
        vatEnabled: true,
        prepaymentReceipt: 'SEPARATE',
        taxPercent: 12,
        taxType: 100,
      },
    });
    await cafe.set('roles', cafe.roles.MANAGER, {
      permissions: ['USER_MANAGE', 'ORDER_VIEW'],
    });
    await cafe.set('roles', cafe.roles.WAITER, {
      permissions: [
        'ORDER_CREATE',
        'ORDER_VIEW',
        'ORDER_CANCEL',
        'PAYMENT_CREATE',
        'TABLE_MANAGE',
        'KITCHEN_VIEW',
      ],
    });
    const pinHash = await bcrypt.hash('5555', 4);
    await cafe.set('users', users.waiter, { pinHash, pinCode: '5555' });
    await cafe.set('users', users.waiter2, { pinHash, pinCode: '5555' });
    await cafe.set('users', users.senior, {
      pinHash: await bcrypt.hash('6677', 4),
      pinCode: '6677',
    });
    await cafe.set('products', ids.tea, {
      trackStock: true,
      stockQty: 0,
      availability: 'STOPPED',
    });

    // An open bill with text ids and a deposit kept only as a cash operation.
    await cafe.put('shifts', {
      _id: shift,
      ...here,
      openedBy: String(users.cashier),
      status: 'OPEN',
      openingCashTiyns: 1000 * T,
      openedAt: new Date(),
    });
    await cafe.put('discounts', {
      _id: discount,
      ...here,
      name: '10%',
      type: 'PERCENT',
      value: 10,
      maxPercentAllowed: 100,
      isActive: true,
    });
    await cafe.put('orders', {
      _id: order,
      ...here,
      hallId: String(ids.hall),
      tableId: ids.tables[0],
      waiterId: String(users.waiter),
      shiftId: shift,
      status: 'OPEN',
      guests: 2,
      subtotalTiyns: 5000 * T,
      discountId: String(discount),
      discountTiyns: 500 * T,
      serviceChargeTiyns: 450 * T,
      totalTiyns: 4950 * T,
      prepaidTiyns: 1000 * T,
      prepaidMethod: 'CASH',
    });
    await cafe.put('order_items', {
      orderId: order,
      ...here,
      productId: String(ids.lagman),
      nameSnapshot: 'Лагман',
      priceSnapshot: 2500 * T,
      quantity: 2,
      lineTotalTiyns: 5000 * T,
      modifiers: [
        {
          modifierId: String(new Types.ObjectId()),
          nameSnapshot: 'Острый',
          priceSnapshot: 0,
        },
      ],
      productionCenter: 'KITCHEN',
      status: 'NEW',
    });
    await cafe.put('cash_operations', {
      shiftId: shift,
      ...here,
      type: 'CASH_IN',
      amountTiyns: 1000 * T,
      reason: `Предоплата ${String(order).slice(-6)}`,
      createdBy: users.cashier,
    });
    await cafe.put('payments', {
      orderId: new Types.ObjectId(),
      ...here,
      kind: 'SALE',
      method: 'CARD',
      amountTiyns: 700 * T,
      splits: [],
      createdBy: users.cashier,
      fiscalStatus: 'PENDING',
    });
    await cafe.db
      .collection('payments')
      .createIndex({ orderId: 1, kind: 1 }, { unique: true });

    await migrate(cafe.db);
  });
  afterAll(() => cafe?.close());

  it('applies every step once', async () => {
    expect(await cafe.find('migrations')).toHaveLength(MIGRATIONS.length);
    expect(await migrate(cafe.db)).toEqual([]);
  });

  it('turns text ids into real ones, nested ones too', async () => {
    const [bill] = await cafe.find('orders', { _id: order });
    expect(bill.hallId).toBeInstanceOf(Types.ObjectId);
    expect(bill.discountId).toBeInstanceOf(Types.ObjectId);
    const [item] = await cafe.find('order_items', { orderId: order });
    expect(item.productId).toBeInstanceOf(Types.ObjectId);
    expect(item.modifiers[0].modifierId).toBeInstanceOf(Types.ObjectId);
  });

  it('counts the old deposit once', async () => {
    const [deposit] = await cafe.find('payments', { orderId: order });
    expect(deposit).toMatchObject({ kind: 'PREPAY', amountTiyns: 1000 * T });
    expect(String(deposit.shiftId)).toBe(String(shift));
    expect(await cafe.find('cash_operations')).toHaveLength(0);
    expect(await cafe.find('migrated_cash_operations')).toHaveLength(1);
    const { drawer } = await cafe.ok('owner', 'GET', '/shifts/close-blockers');
    expect(drawer.expectedTiyns).toBe(2000 * T);
  });

  it('sets VAT to 16% and drops the setting that is worked out now', async () => {
    const [row] = await cafe.find('restaurants', { _id: cafe.ids.restaurant });
    expect(row.fiscal.taxPercent).toBe(16);
    expect(row.fiscal).not.toHaveProperty('taxType');
  });

  it('switches VAT and the receipt for a deposit off, once', async () => {
    const fiscal = async () =>
      (await cafe.find('restaurants', { _id: cafe.ids.restaurant }))[0].fiscal;
    expect(await fiscal()).toMatchObject({
      vatEnabled: false,
      prepaymentReceipt: 'WITH_FINAL',
    });
    // The owner may turn it back on; the next start leaves that alone.
    const path = `/restaurants/${String(cafe.ids.restaurant)}`;
    await cafe.ok('owner', 'PATCH', path, {
      fiscal: { vatEnabled: true, prepaymentReceipt: 'SEPARATE' },
    });
    await migrate(cafe.db);
    expect(await fiscal()).toMatchObject({
      vatEnabled: true,
      prepaymentReceipt: 'SEPARATE',
    });
  });

  it('keeps PINs only as hashes and clears the ones two people shared', async () => {
    const people = await cafe.find('users');
    expect(people.some((u) => 'pinCode' in u)).toBe(false);
    const pinOf = (who: 'waiter' | 'waiter2' | 'senior') =>
      people.find((u) => u._id.equals(cafe.users[who]))?.pinHash;
    expect([pinOf('waiter'), pinOf('waiter2')]).toEqual([undefined, undefined]);
    const signed = await cafe.raw('POST', '/auth/login-pin', { pin: '6677' });
    expect(signed.status).toBe(201);
  });

  it('gives managers what their title used to, keeps what the owner added', async () => {
    const roles = await cafe.find('roles', { organizationId: cafe.ids.org });
    const of = (name: string) =>
      roles.find((r) => r.name === name)?.permissions as string[];
    expect(of('MANAGER')).toContain('PAYMENT_REFUND');
    expect(of('WAITER')).toContain('KITCHEN_VIEW');
    expect(of('WAITER')).not.toContain('TABLE_MANAGE');
  });

  it('leaves receipts it cannot vouch for to a person', async () => {
    const [old] = await cafe.find('payments', { kind: 'SALE' });
    expect(old.fiscalStatus).toBe('ERROR');
  });

  it('lets a sold-out dish come back with the next delivery', async () => {
    const id = String(cafe.ids.tea);
    const dish = await cafe.ok(
      'manager',
      'PATCH',
      `/menu/products/${id}/stock`,
      {
        delta: 5,
      },
    );
    expect(dish.availability).toBe('AVAILABLE');
  });

  it('carries the open bill through to payment', async () => {
    const id = String(order);
    await cafe.add(id, 'tea');
    expect(await cafe.bill(id)).toMatchObject({
      discountTiyns: 550 * T,
      totalTiyns: 5445 * T,
      prepaidTiyns: 1000 * T,
    });
    expect((await cafe.deposit(id, 2000)).status).toBe(201);
    expect((await cafe.pay(id, { cash: 3445 })).status).toBe(201);
    const closed = await cafe.closeShift(String(shift));
    expect(closed.body.expectedCashTiyns).toBe(6445 * T);
  });
});
