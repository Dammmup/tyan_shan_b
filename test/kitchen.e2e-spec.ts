import { Types } from 'mongoose';
import { Cafe, eventually } from './support/cafe';

describe('kitchen, printing and stock', () => {
  let cafe: Cafe;

  beforeAll(async () => {
    cafe = await Cafe.open();
  });
  afterAll(() => cafe?.close());
  beforeEach(async () => {
    await cafe.reset();
    await cafe.openShift();
  });

  const board = (who: 'kitchen' | 'owner' = 'kitchen') =>
    cafe.ok(who, 'GET', '/kitchen') as Promise<any[]>;
  const product = async (id: Types.ObjectId) => {
    const [doc] = await cafe.find('products', { _id: id });
    return doc;
  };

  describe('the board', () => {
    it('shows new work however many old tickets there are', async () => {
      const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
      await cafe.put(
        'kitchen_orders',
        ...Array.from({ length: 230 }, () => ({
          orderId: new Types.ObjectId(),
          subOrderId: new Types.ObjectId(),
          organizationId: cafe.ids.org,
          restaurantId: cafe.ids.restaurant,
          tableId: cafe.ids.tables[5],
          productionCenter: 'KITCHEN',
          status: 'SERVED',
          itemIds: [],
          createdAt: old,
        })),
      );
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      await cafe.send(order);
      const rows = await board();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        orderId: order,
        tableName: 'Стол 1',
        waiterName: 'waiter',
      });
    });

    it('marks a dish taken off a ticket and drops an empty ticket', async () => {
      const order = await cafe.seat(0);
      const lagman = await cafe.add(order, 'lagman');
      await cafe.ok('waiter', 'POST', `/orders/${order}/items`, {
        productId: String(cafe.ids.lagman),
        quantity: 2,
        note: 'без лука',
      });
      await cafe.send(order);
      await cafe.ok('senior', 'DELETE', `/orders/${order}/items/${lagman}`);
      const [ticket] = await board();
      expect(ticket.items).toEqual([
        expect.objectContaining({ quantity: 1, cancelled: true }),
        expect.objectContaining({
          quantity: 2,
          cancelled: false,
          note: 'без лука',
        }),
      ]);
      await cafe.ok('senior', 'POST', `/orders/${order}/cancel`);
      expect(await board()).toHaveLength(0);
    });

    it('tells the kitchen on paper not to cook a cancelled dish', async () => {
      const order = await cafe.seat(0);
      const lagman = await cafe.add(order, 'lagman');
      await cafe.send(order);
      await cafe.ok('senior', 'DELETE', `/orders/${order}/items/${lagman}`);
      const slips = await cafe.find('print_jobs');
      const texts = slips.map((j) => j.payload.agent.lines.join('\n'));
      expect(texts.filter((t) => t.includes('НЕ ГОТОВИТЬ'))).toHaveLength(1);
    });

    it('lets go of ready dishes once the bill is paid, not of cooking', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      await cafe.add(order, 'tea');
      await cafe.send(order);
      const tickets = await board();
      const kitchen = tickets.find((t) => t.productionCenter === 'KITCHEN');
      for (const step of ['accept', 'cooking', 'ready']) {
        await cafe.ok('kitchen', 'POST', `/kitchen/${kitchen._id}/${step}`);
      }
      expect(await board()).toHaveLength(2);
      expect((await cafe.pay(order, { cash: 3300 })).status).toBe(201);
      const left = await board();
      expect(left.map((t) => t.productionCenter)).toEqual(['BAR']);
    });
  });

  describe('sending', () => {
    it('makes one ticket however often the button is pressed', async () => {
      await cafe.set('products', cafe.ids.lagman, {
        trackStock: true,
        stockQty: 10,
      });
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman', 2);
      await Promise.all(
        [1, 2, 3].map(() =>
          cafe.as('waiter', 'POST', `/orders/${order}/suborders`, {}),
        ),
      );
      expect(await cafe.find('kitchen_orders')).toHaveLength(1);
      expect(await cafe.find('print_jobs')).toHaveLength(1);
      expect((await product(cafe.ids.lagman)).stockQty).toBe(8);
    });

    it('keeps the order status in step with the kitchen', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      await cafe.send(order);
      const status = async () => (await cafe.bill(order)).status;
      expect(await status()).toBe('IN_PROGRESS');
      const [ticket] = await board();
      await cafe.ok('kitchen', 'POST', `/kitchen/${ticket._id}/accept`);
      await cafe.ok('kitchen', 'POST', `/kitchen/${ticket._id}/cooking`);
      await cafe.ok('kitchen', 'POST', `/kitchen/${ticket._id}/ready`);
      expect(await status()).toBe('READY');
      await cafe.ok('waiter', 'POST', `/orders/${order}/served`, {});
      expect(await status()).toBe('SERVED');
      expect(await board()).toHaveLength(0);
    });

    it('calls the waiter when dishes are ready', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      await cafe.send(order);
      const socket = await cafe.socket({ who: 'waiter' });
      const heard = cafe.listen(socket);
      await eventually(
        () => Promise.resolve(heard.of('SESSION_READY').length),
        (n) => n > 0,
      );
      const [ticket] = await board();
      await cafe.ok('kitchen', 'POST', `/kitchen/${ticket._id}/ready`);
      const calls = await eventually(
        () => Promise.resolve(heard.of('DISHES_READY')),
        (c) => c.length > 0,
      );
      expect(calls[0].payload).toMatchObject({
        orderId: order,
        tableName: 'Стол 1',
        waiterId: String(cafe.users.waiter),
        items: ['1× Лагман'],
      });
    });

    it('forgives a second tap after a lost answer', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      await cafe.send(order);
      const [ticket] = await board();
      const ready = () =>
        cafe.as('kitchen', 'POST', `/kitchen/${ticket._id}/ready`);
      expect((await ready()).status).toBe(201);
      expect((await ready()).status).toBe(201);
    });
  });

  describe('stock', () => {
    it('does not invent goods when more was sold than counted', async () => {
      await cafe.set('products', cafe.ids.lagman, {
        trackStock: true,
        stockQty: 1,
      });
      const order = await cafe.seat(0);
      const item = await cafe.add(order, 'lagman', 3);
      await cafe.send(order);
      await cafe.ok('senior', 'DELETE', `/orders/${order}/items/${item}`);
      const after = await product(cafe.ids.lagman);
      expect(after.stockQty).toBe(1);
      expect(after.availability).toBe('AVAILABLE');
    });

    it('does not put a cooked dish back', async () => {
      await cafe.set('products', cafe.ids.lagman, {
        trackStock: true,
        stockQty: 5,
      });
      const order = await cafe.seat(0);
      const item = await cafe.add(order, 'lagman');
      await cafe.send(order);
      const [ticket] = await board();
      await cafe.ok('kitchen', 'POST', `/kitchen/${ticket._id}/accept`);
      await cafe.ok('senior', 'DELETE', `/orders/${order}/items/${item}`);
      expect((await product(cafe.ids.lagman)).stockQty).toBe(4);
    });

    it('leaves a dish that a person stopped alone', async () => {
      await cafe.set('products', cafe.ids.lagman, {
        trackStock: true,
        stockQty: 5,
      });
      const order = await cafe.seat(0);
      const item = await cafe.add(order, 'lagman');
      await cafe.send(order);
      const id = String(cafe.ids.lagman);
      await cafe.ok('manager', 'PATCH', `/menu/products/${id}/stop-list`, {
        availability: 'STOPPED',
      });
      await cafe.ok('senior', 'DELETE', `/orders/${order}/items/${item}`);
      await cafe.ok('manager', 'PATCH', `/menu/products/${id}/stock`, {
        delta: 10,
      });
      expect((await product(cafe.ids.lagman)).availability).toBe('STOPPED');
    });

    it('tells every screen that a dish has run out', async () => {
      await cafe.set('products', cafe.ids.lagman, {
        trackStock: true,
        stockQty: 1,
      });
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      const heard = cafe.listen(await cafe.socket({ who: 'waiter' }));
      await eventually(
        () => Promise.resolve(heard.of('SESSION_READY').length),
        (n) => n > 0,
      );
      await cafe.send(order);
      const [news] = await eventually(
        () => Promise.resolve(heard.of('MENU_CHANGED')),
        (events) => events.length > 0,
      );
      expect(news.payload).toMatchObject({
        entityId: String(cafe.ids.lagman),
      });
      expect((await product(cafe.ids.lagman)).availability).toBe('STOPPED');
    });

    it('counts two deliveries entered at once', async () => {
      const id = String(cafe.ids.tea);
      await Promise.all(
        [3, 4, 5].map((delta) =>
          cafe.ok('manager', 'PATCH', `/menu/products/${id}/stock`, { delta }),
        ),
      );
      expect((await product(cafe.ids.tea)).stockQty).toBe(12);
    });
  });

  describe('modifiers', () => {
    it('reach the bill and the ticket, and their rules hold', async () => {
      const group = await cafe.ok('manager', 'POST', '/menu/modifier-groups', {
        name: 'Острота',
        required: true,
        minSelect: 1,
        maxSelect: 1,
      });
      const [mild, hot] = await Promise.all(
        ['Неострый', 'Острый'].map((name) =>
          cafe.ok('manager', 'POST', '/menu/modifiers', {
            name,
            groupId: group._id,
            priceTiyns: 10000,
          }),
        ),
      );
      const id = String(cafe.ids.shashlik);
      await cafe.ok('manager', 'PATCH', `/menu/products/${id}`, {
        modifierGroupIds: [group._id],
      });
      const order = await cafe.seat(0);
      const add = (modifierIds: string[]) =>
        cafe.as('waiter', 'POST', `/orders/${order}/items`, {
          productId: id,
          quantity: 1,
          modifierIds,
        });
      expect((await add([])).status).toBe(400);
      expect((await add([mild._id, hot._id])).status).toBe(400);
      const added = await add([hot._id]);
      expect(added.status).toBe(201);
      expect(added.body.lineTotalTiyns).toBe(160000);

      await cafe.send(order);
      const [job] = await cafe.find('print_jobs');
      expect(job.payload.agent.lines.join('\n')).toContain('Острый');
      await cafe.set('products', cafe.ids.shashlik, { modifierGroupIds: [] });
    });
  });

  describe('the printer', () => {
    it('prints what was raised while it was offline', async () => {
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      await cafe.add(order, 'tea');
      await cafe.send(order);
      expect(await cafe.ok('waiter', 'GET', '/printers/status')).toMatchObject({
        online: false,
        pending: 2,
      });

      const agent = await cafe.socket({ agentKey: await cafe.agentKey() });
      const heard = cafe.listen(agent);
      const jobs = await eventually(
        () => Promise.resolve(heard.of('PRINT_JOB')),
        (j) => j.length >= 2,
      );
      expect(jobs).toHaveLength(2);
      for (const { payload } of jobs) {
        await agent.emitWithAck('print:ack', {
          jobId: payload.jobId,
          status: 'PRINTED',
        });
      }
      expect(await cafe.ok('waiter', 'GET', '/printers/status')).toMatchObject({
        online: true,
        pending: 0,
      });
      agent.disconnect();
      const status = await eventually(
        () => cafe.ok('waiter', 'GET', '/printers/status'),
        (s) => !s.online,
      );
      expect(status.online).toBe(false);
    });

    it('can tell a wanted reprint from a job sent twice', async () => {
      const agent = await cafe.socket({ agentKey: await cafe.agentKey() });
      const heard = cafe.listen(agent);
      await eventually(
        () => cafe.ok('waiter', 'GET', '/printers/status'),
        (s) => s.online,
      );
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      await cafe.send(order);
      const [first] = await eventually(
        () => Promise.resolve(heard.of('PRINT_JOB')),
        (j) => j.length > 0,
      );
      const { jobId, attempt } = first.payload;
      await cafe.ok('manager', 'POST', `/printers/print-jobs/${jobId}/retry`);
      const [, again] = await eventually(
        () => Promise.resolve(heard.of('PRINT_JOB')),
        (j) => j.length > 1,
      );
      expect(again.payload).toMatchObject({ jobId, attempt: attempt + 1 });
    });

    it('hears nothing but its own jobs', async () => {
      const agent = await cafe.socket({ agentKey: await cafe.agentKey() });
      const heard = cafe.listen(agent);
      await eventually(
        () => cafe.ok('waiter', 'GET', '/printers/status'),
        (s) => s.online,
      );
      const order = await cafe.seat(0);
      await cafe.add(order, 'lagman');
      await cafe.send(order);
      await eventually(
        () => Promise.resolve(heard.of('PRINT_JOB')),
        (j) => j.length > 0,
      );
      expect(new Set(heard.all.map((h) => h.event))).toEqual(
        new Set(['PRINT_JOB']),
      );
    });
  });
});
