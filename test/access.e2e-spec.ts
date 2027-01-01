import { createHash } from 'crypto';
import { Types } from 'mongoose';
import { Cafe, eventually, Who } from './support/cafe';

describe('who may do what', () => {
  let cafe: Cafe;

  beforeAll(async () => {
    cafe = await Cafe.open();
  });
  afterAll(() => cafe?.close());

  const path = (who: Who) => `/users/${String(cafe.users[who])}`;
  const role = (name: string) => String(cafe.roles[name]);
  const hire = async (roleName = 'WAITER', by: Who = 'owner') => {
    const email = `new${Math.random().toString(36).slice(2)}@test.local`;
    const body = await cafe.ok(by, 'POST', '/users', {
      email,
      name: 'Новый',
      password: 'longenough1',
      roleId: role(roleName),
    });
    return { id: body.id as string, email };
  };
  const signIn = async (email: string, password = 'longenough1') =>
    (await cafe.raw('POST', '/auth/login', { email, password })).body;
  const withToken = (token: string, method: string, url: string, body?: any) =>
    cafe.raw(method, url, body, { authorization: `Bearer ${token}` });

  describe('managers', () => {
    it('cannot raise themselves or others above themselves', async () => {
      const owner = { roleId: role('OWNER') };
      expect(
        (await cafe.as('manager', 'PATCH', path('manager'), owner)).status,
      ).toBe(403);
      expect(
        (await cafe.as('manager', 'PATCH', path('waiter'), owner)).status,
      ).toBe(403);
      const hired = await cafe.as('manager', 'POST', '/users', {
        email: 'x@test.local',
        name: 'X',
        password: 'longenough1',
        ...owner,
      });
      expect(hired.status).toBe(403);
    });

    it('cannot take over the owner', async () => {
      for (const [method, url, body] of [
        ['POST', `${path('owner')}/pin`, { pin: '739251' }],
        ['POST', `${path('owner')}/password`, {}],
        ['DELETE', path('owner'), undefined],
        ['PATCH', path('owner'), { name: 'Y' }],
      ] as const) {
        expect((await cafe.as('manager', method, url, body)).status).toBe(403);
      }
    });

    it('cannot rewrite roles or the rules the owner set for them', async () => {
      const permissions = ['ORDER_VIEW'];
      const roles = await cafe.as(
        'manager',
        'PATCH',
        `/roles/${role('WAITER')}`,
        { permissions },
      );
      expect(roles.status).toBe(403);
      const rules = await cafe.as(
        'manager',
        'PATCH',
        `/restaurants/${String(cafe.ids.restaurant)}`,
        { policy: { discountLimits: { MANAGER: 100 } } },
      );
      expect(rules.status).toBe(403);
    });

    it('still hire waiters and see whom they may edit', async () => {
      const { id } = await hire('WAITER', 'manager');
      const rows = await cafe.ok('manager', 'GET', '/users');
      const can = (userId: string) =>
        rows.find((r: any) => r.id === userId)?.canManage;
      expect(can(id)).toBe(true);
      expect(can(String(cafe.users.owner))).toBe(false);
      const roles = await cafe.ok('manager', 'GET', '/roles');
      expect(
        roles
          .filter((r: any) => r.assignable)
          .map((r: any) => r.name)
          .sort(),
      ).toEqual(['BAR', 'CASHIER', 'KITCHEN', 'SENIOR_WAITER', 'WAITER']);
    });
  });

  describe('the owner', () => {
    it('cannot be left out of their own cafe', async () => {
      expect((await cafe.as('owner', 'DELETE', path('owner'))).status).toBe(
        403,
      );
      const demoted = await cafe.as('owner', 'PATCH', path('owner'), {
        roleId: role('WAITER'),
      });
      expect(demoted.status).toBe(403);
    });

    it('cannot make a role that passes for a system one', async () => {
      const res = await cafe.as('owner', 'POST', '/roles', {
        name: 'Admin',
        permissions: ['ORDER_VIEW'],
      });
      expect(res.status).toBe(400);
    });
  });

  describe('PINs', () => {
    it('are never shown and never shared', async () => {
      const first = await hire();
      const second = await hire();
      const set = (id: string, pin: string) =>
        cafe.as('owner', 'POST', `/users/${id}/pin`, { pin });
      expect((await set(first.id, '7392')).status).toBe(201);
      expect((await set(second.id, '7392')).status).toBe(400);
      expect((await set(second.id, '1234')).status).toBe(400);
      const text = JSON.stringify(await cafe.ok('owner', 'GET', '/users'));
      expect(text).not.toContain('7392');
      expect(text).not.toContain('pinCode');

      const made = await cafe.ok(
        'owner',
        'POST',
        `/users/${second.id}/pin`,
        {},
      );
      const signed = await cafe.raw('POST', '/auth/login-pin', {
        pin: made.generatedPin,
      });
      expect(signed.body.user.id).toBe(second.id);
    });

    it('are longer for people who run the cafe', async () => {
      const set = (pin: string) =>
        cafe.as('owner', 'POST', `${path('manager')}/pin`, { pin });
      expect((await set('7391')).status).toBe(400);
      expect((await set('739164')).status).toBe(201);
      cafe.forget('manager');
    });
  });

  describe('changes of access', () => {
    it('a dismissed employee stops at once, on every screen', async () => {
      const { id, email } = await hire();
      const session = await signIn(email);
      const me = () => withToken(session.accessToken, 'GET', '/tables');
      expect((await me()).status).toBe(200);
      await cafe.ok('owner', 'DELETE', `/users/${id}`);
      expect((await me()).status).toBe(401);
      const renewed = await cafe.raw('POST', '/auth/refresh', {
        refreshToken: session.refreshToken,
      });
      expect(renewed.status).toBe(401);
    });

    it('a new role applies from the next request', async () => {
      const { id, email } = await hire();
      const session = await signIn(email);
      const shifts = () =>
        withToken(session.accessToken, 'GET', '/shifts?limit=1');
      expect((await shifts()).status).toBe(403);
      await cafe.ok('owner', 'PATCH', `/users/${id}`, {
        roleId: role('CASHIER'),
      });
      expect((await shifts()).status).toBe(200);
    });

    it('cuts the live connection of a dismissed employee', async () => {
      const socket = await cafe.socket({ who: 'waiter2' });
      const heard = cafe.listen(socket);
      await eventually(
        () => Promise.resolve(heard.of('SESSION_READY').length),
        (n) => n > 0,
      );
      await cafe.ok('owner', 'DELETE', path('waiter2'));
      const connected = await eventually(
        () => Promise.resolve(socket.connected),
        (c) => !c,
      );
      expect(connected).toBe(false);
    });

    it('a forgotten password is replaced by the manager', async () => {
      const { id, email } = await hire();
      const made = await cafe.ok(
        'manager',
        'POST',
        `/users/${id}/password`,
        {},
      );
      expect((await signIn(email)).accessToken).toBeUndefined();
      const session = await signIn(email, made.generatedPassword);
      expect(session.accessToken).toBeDefined();
    });

    it('changing a password signs out the other devices, not this one', async () => {
      const { email } = await hire();
      const [here, there] = [await signIn(email), await signIn(email)];
      const changed = await withToken(
        here.accessToken,
        'POST',
        '/auth/change-password',
        { currentPassword: 'longenough1', newPassword: 'longenough2' },
      );
      expect(changed.status).toBe(201);
      const tables = (token: string) => withToken(token, 'GET', '/tables');
      expect((await tables(there.accessToken)).status).toBe(401);
      expect((await tables(changed.body.accessToken)).status).toBe(200);
    });
  });

  describe('signing in', () => {
    it('two tabs renewing together both stay signed in', async () => {
      const { email } = await hire();
      const { refreshToken } = await signIn(email);
      const renew = () => cafe.raw('POST', '/auth/refresh', { refreshToken });
      const answers = await Promise.all([renew(), renew()]);
      expect(answers.map((a) => a.status)).toEqual([201, 201]);
      const again = await cafe.raw('POST', '/auth/refresh', {
        refreshToken: answers[0].body.refreshToken,
      });
      expect(again.status).toBe(201);
    });

    it('devices signed in with the previous version stay signed in', async () => {
      const token = 'from-the-previous-version';
      await cafe.set('users', cafe.users.cashier, {
        refreshTokens: [createHash('sha256').update(token).digest('hex')],
      });
      const renew = () =>
        cafe.raw('POST', '/auth/refresh', { refreshToken: token });
      expect((await renew()).status).toBe(201);
      expect((await renew()).status).toBe(401);
    });

    it('stops password guessing', async () => {
      const { id, email } = await hire();
      const guess = () =>
        cafe.raw('POST', '/auth/login', { email, password: 'wrong-guess' });
      for (let i = 0; i < 10; i += 1) {
        expect((await guess()).status).toBe(401);
      }
      expect((await guess()).status).toBe(429);
      const log = await cafe.find('audit_logs', {
        userId: new Types.ObjectId(id),
        action: { $in: ['AUTH_LOGIN_FAILED', 'AUTH_LOGIN_LOCKED'] },
      });
      expect(log).toHaveLength(10);
    });
  });

  describe('other cafes', () => {
    const other = () => String(cafe.ids.otherRestaurant);

    it('ordinary staff are kept to their own', async () => {
      const wrong: Array<[string, string, unknown?]> = [
        ['GET', `/tables?restaurantId=${other()}`],
        ['GET', `/orders?restaurantId=${other()}`],
        ['POST', '/orders', { tableId: String(cafe.ids.otherTable) }],
      ];
      for (const [method, url, body] of wrong) {
        const { status } = await cafe.as('waiter', method, url, body);
        expect([403, 404]).toContain(status);
      }
    });

    it('a cashier cannot touch an order or a shift of another branch', async () => {
      await cafe.openShift();
      const order = await cafe.seat(0);
      await cafe.add(order, 'tea');
      const shift = (await cafe.find('shifts'))[0];
      const tries: Array<[string, string, unknown?]> = [
        ['GET', `/orders/${order}`],
        ['POST', `/orders/${order}/prepaid`, { amountTiyns: 100 }],
        ['POST', `/shifts/${String(shift._id)}/close`, { actualCashTiyns: 0 }],
        [
          'POST',
          `/shifts/${String(shift._id)}/cash`,
          { type: 'CASH_IN', amountTiyns: 100, reason: 'тест' },
        ],
      ];
      for (const [method, url, body] of tries) {
        const { status } = await cafe.as('otherCashier', method, url, body);
        expect(status).toBe(404);
      }
      const paid = await cafe.pay(order, { cash: 550 }, 'otherCashier');
      expect(paid.status).toBe(404);
    });

    it('an owner cannot reach into another organisation', async () => {
      const table = await cafe.as('strangerOwner', 'POST', '/tables', {
        name: 'Чужой стол',
        hallId: String(cafe.ids.hall),
      });
      expect(table.status).toBe(404);
      const hall = await cafe.as('strangerOwner', 'POST', '/halls', {
        name: 'Чужой зал',
        restaurantId: String(cafe.ids.restaurant),
      });
      expect(hall.status).toBe(403);
      const user = await cafe.as('strangerOwner', 'POST', '/users', {
        email: 'spy@test.local',
        name: 'Spy',
        password: 'longenough1',
        roleId: role('OWNER'),
      });
      expect(user.status).toBe(400);
    });

    it('sockets follow only cafes of their own organisation', async () => {
      const socket = await cafe.socket({ who: 'strangerOwner' });
      const heard = cafe.listen(socket);
      await eventually(
        () => Promise.resolve(heard.of('SESSION_READY').length),
        (n) => n > 0,
      );
      const join = (room: string) => socket.emitWithAck('join', { room });
      const mine = String(cafe.ids.restaurant);
      expect(await join(`restaurant:${mine}`)).toMatchObject({ ok: false });
      expect(await join(`agent:${mine}`)).toMatchObject({ ok: false });
      const own = String(cafe.ids.strangerRestaurant);
      expect(await join(`restaurant:${own}`)).toMatchObject({ ok: true });
    });
  });

  describe('everyday roles', () => {
    it('a waiter cannot edit the floor plan', async () => {
      const res = await cafe.as('waiter', 'POST', '/tables', {
        name: 'Лишний',
        hallId: String(cafe.ids.hall),
      });
      expect(res.status).toBe(403);
    });

    it('only the owner sees how receipts are set up', async () => {
      const fiscal = async (who: Who) =>
        (await cafe.ok(who, 'GET', '/restaurants'))[0].fiscal;
      expect(await fiscal('kitchen')).toEqual({ mode: 'off' });
      expect(await fiscal('owner')).toHaveProperty('hasPassword');
    });

    it('refuses values it cannot store', async () => {
      const table = `/tables/${String(cafe.ids.tables[4])}`;
      expect(
        (await cafe.as('owner', 'PATCH', table, { status: 'BROKEN' })).status,
      ).toBe(400);
      const zone = await cafe.as(
        'owner',
        'PATCH',
        `/restaurants/${String(cafe.ids.restaurant)}`,
        { timezone: 'Moon/Crater' },
      );
      expect(zone.status).toBe(400);
    });
  });
});
