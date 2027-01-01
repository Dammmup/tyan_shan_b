import { INestApplication, ValidationPipe } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { AddressInfo } from 'net';
import { Connection, Types } from 'mongoose';
import { io, Socket } from 'socket.io-client';
import { AppModule } from '../../src/app.module';
import { ROLE_PERMISSIONS } from '../../src/common/role-permissions';

/**
 * One cafe on a throwaway database, driven over HTTP the way the tills and
 * phones drive it. Data is written straight into the collections, so the same
 * tests can be run against an older version of the code.
 */
export type Who =
  | 'owner'
  | 'manager'
  | 'senior'
  | 'waiter'
  | 'waiter2'
  | 'cashier'
  | 'kitchen'
  | 'otherCashier'
  | 'strangerOwner';

export interface Answer {
  status: number;
  body: any;
}

const PASSWORD = 'correct horse';
const TENGE = 100;
const DATABASE_PREFIX = 'tyan_e2e_';

export class Cafe {
  readonly ids = {
    org: new Types.ObjectId(),
    strangerOrg: new Types.ObjectId(),
    restaurant: new Types.ObjectId(),
    otherRestaurant: new Types.ObjectId(),
    strangerRestaurant: new Types.ObjectId(),
    hall: new Types.ObjectId(),
    otherHall: new Types.ObjectId(),
    tables: [0, 1, 2, 3, 4, 5].map(() => new Types.ObjectId()),
    otherTable: new Types.ObjectId(),
    lagman: new Types.ObjectId(),
    shashlik: new Types.ObjectId(),
    tea: new Types.ObjectId(),
    category: new Types.ObjectId(),
  };
  readonly users = {} as Record<Who, Types.ObjectId>;
  readonly roles: Record<string, Types.ObjectId> = {};
  private readonly tokens = new Map<Who, string>();
  private readonly sockets: Socket[] = [];
  url = '';

  private constructor(
    readonly app: INestApplication,
    readonly db: Connection,
  ) {}

  static async open(): Promise<Cafe> {
    process.env.MONGODB_URI = testDatabaseUri();
    process.env.JWT_ACCESS_SECRET = randomBytes(24).toString('hex');
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = module.createNestApplication({ logger: ['error'] });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.listen(0, '127.0.0.1');
    const cafe = new Cafe(app, app.get<Connection>(getConnectionToken()));
    if (!cafe.db.name.startsWith(DATABASE_PREFIX)) {
      await app.close();
      throw new Error(`Это не тестовая база: ${cafe.db.name}`);
    }
    const { port } = app.getHttpServer().address() as AddressInfo;
    cafe.url = `http://127.0.0.1:${port}`;
    await cafe.furnish();
    return cafe;
  }

  async close(): Promise<void> {
    this.sockets.forEach((s) => s.disconnect());
    await this.db.dropDatabase();
    await this.app.close();
  }

  put(collection: string, ...docs: Array<Record<string, unknown>>) {
    const now = new Date();
    return this.db
      .collection(collection)
      .insertMany(docs.map((d) => ({ createdAt: now, updatedAt: now, ...d })));
  }

  find(collection: string, filter: Record<string, unknown> = {}) {
    return this.db.collection(collection).find(filter).toArray();
  }

  set(
    collection: string,
    id: Types.ObjectId | string,
    values: Record<string, unknown>,
  ) {
    return this.db
      .collection(collection)
      .updateOne({ _id: new Types.ObjectId(id) }, { $set: values });
  }

  private async furnish(): Promise<void> {
    const { ids } = this;
    const org = { organizationId: ids.org };
    const here = { ...org, restaurantId: ids.restaurant };
    await this.put(
      'organizations',
      { _id: ids.org, name: 'Тест', isActive: true },
      { _id: ids.strangerOrg, name: 'Чужая', isActive: true },
    );
    const fiscal = { mode: 'off' };
    await this.put(
      'restaurants',
      {
        _id: ids.restaurant,
        ...org,
        name: 'Тянь-Шань',
        isActive: true,
        timezone: 'Asia/Almaty',
        serviceChargePercent: 10,
        fiscal,
      },
      {
        _id: ids.otherRestaurant,
        ...org,
        name: 'Филиал',
        isActive: true,
        timezone: 'Asia/Almaty',
        serviceChargePercent: 10,
        fiscal,
      },
      {
        _id: ids.strangerRestaurant,
        organizationId: ids.strangerOrg,
        name: 'Чужой',
        isActive: true,
        timezone: 'Asia/Almaty',
        serviceChargePercent: 0,
        fiscal,
      },
    );
    for (const [name, permissions] of Object.entries(ROLE_PERMISSIONS)) {
      this.roles[name] = new Types.ObjectId();
      await this.put('roles', {
        _id: this.roles[name],
        ...org,
        name,
        permissions,
        isSystem: true,
      });
    }
    const strangerRole = new Types.ObjectId();
    await this.put('roles', {
      _id: strangerRole,
      organizationId: ids.strangerOrg,
      name: 'OWNER',
      permissions: ROLE_PERMISSIONS.OWNER,
      isSystem: true,
    });
    const passwordHash = await bcrypt.hash(PASSWORD, 4);
    const staff: Array<[Who, string, Types.ObjectId]> = [
      ['owner', 'OWNER', ids.restaurant],
      ['manager', 'MANAGER', ids.restaurant],
      ['senior', 'SENIOR_WAITER', ids.restaurant],
      ['waiter', 'WAITER', ids.restaurant],
      ['waiter2', 'WAITER', ids.restaurant],
      ['cashier', 'CASHIER', ids.restaurant],
      ['kitchen', 'KITCHEN', ids.restaurant],
      ['otherCashier', 'CASHIER', ids.otherRestaurant],
      ['strangerOwner', '', ids.strangerRestaurant],
    ];
    for (const [who, role, restaurantId] of staff) {
      this.users[who] = new Types.ObjectId();
      await this.put('users', {
        _id: this.users[who],
        email: email(who),
        name: who,
        passwordHash,
        roleId: role ? this.roles[role] : strangerRole,
        organizationId: role ? ids.org : ids.strangerOrg,
        restaurantId,
        status: 'ACTIVE',
        refreshTokens: [],
      });
    }
    await this.put(
      'halls',
      { _id: ids.hall, ...here, name: 'Зал', isActive: true, sortOrder: 0 },
      {
        _id: ids.otherHall,
        ...org,
        restaurantId: ids.otherRestaurant,
        name: 'Зал филиала',
        isActive: true,
        sortOrder: 0,
      },
    );
    const table = (
      _id: Types.ObjectId,
      name: string,
      hallId: Types.ObjectId,
      restaurantId: Types.ObjectId,
    ) => ({
      _id,
      name,
      hallId,
      ...org,
      restaurantId,
      positionX: 0,
      positionY: 0,
      width: 80,
      height: 80,
      seats: 4,
      status: 'FREE',
      currentOrderId: null,
      isActive: true,
    });
    await this.put(
      'tables',
      ...ids.tables.map((id, i) =>
        table(id, `Стол ${i + 1}`, ids.hall, ids.restaurant),
      ),
      table(ids.otherTable, 'Стол Б', ids.otherHall, ids.otherRestaurant),
    );
    await this.put('categories', {
      _id: ids.category,
      ...here,
      name: 'Меню',
      isActive: true,
      sortOrder: 0,
    });
    const dish = (
      _id: Types.ObjectId,
      name: string,
      tenge: number,
      productionCenter: string,
    ) => ({
      _id,
      name,
      categoryId: ids.category,
      ...here,
      basePriceTiyns: tenge * TENGE,
      productionCenter,
      availability: 'AVAILABLE',
      modifierGroupIds: [],
      trackStock: false,
      stockQty: 0,
      isActive: true,
    });
    await this.put(
      'products',
      dish(ids.lagman, 'Лагман', 2500, 'KITCHEN'),
      dish(ids.shashlik, 'Шашлык', 1500, 'GRILL'),
      dish(ids.tea, 'Чай', 500, 'BAR'),
    );
  }

  async token(who: Who): Promise<string> {
    const known = this.tokens.get(who);
    if (known) return known;
    const res = await this.raw('POST', '/auth/login', {
      email: email(who),
      password: PASSWORD,
    });
    if (!res.body?.accessToken) {
      throw new Error(`login ${who}: ${JSON.stringify(res)}`);
    }
    this.tokens.set(who, res.body.accessToken as string);
    return res.body.accessToken as string;
  }

  forget(who: Who): void {
    this.tokens.delete(who);
  }

  credentials(who: Who) {
    return { email: email(who), password: PASSWORD };
  }

  async raw(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Answer> {
    const res = await fetch(`${this.url}/api/v1${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Left as text.
    }
    return { status: res.status, body: parsed };
  }

  async as(
    who: Who,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Answer> {
    return this.raw(method, path, body, {
      authorization: `Bearer ${await this.token(who)}`,
    });
  }

  /** Like `as`, but a refusal fails the test with what the server said. */
  async ok(who: Who, method: string, path: string, body?: unknown) {
    const res = await this.as(who, method, path, body);
    if (res.status >= 300) {
      throw new Error(
        `${who} ${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`,
      );
    }
    return res.body;
  }

  // --- the everyday moves ---

  async openShift(cashTenge = 0): Promise<string> {
    const shift = await this.ok('cashier', 'POST', '/shifts/open', {
      openingCashTiyns: cashTenge * TENGE,
    });
    return shift._id as string;
  }

  async seat(table: number, who: Who = 'waiter'): Promise<string> {
    const res = await this.ok(who, 'POST', '/orders', {
      tableId: String(this.ids.tables[table]),
    });
    return res.order._id as string;
  }

  async add(
    orderId: string,
    dish: 'lagman' | 'shashlik' | 'tea',
    quantity = 1,
    who: Who = 'waiter',
  ): Promise<string> {
    const item = await this.ok(who, 'POST', `/orders/${orderId}/items`, {
      productId: String(this.ids[dish]),
      quantity,
    });
    return item._id as string;
  }

  send(orderId: string, who: Who = 'waiter') {
    return this.ok(who, 'POST', `/orders/${orderId}/suborders`, {});
  }

  precheck(orderId: string, who: Who = 'waiter') {
    return this.ok(who, 'POST', `/orders/${orderId}/precheck`, {});
  }

  deposit(orderId: string, tenge: number, who: Who = 'cashier', extra = {}) {
    return this.as(who, 'POST', `/orders/${orderId}/prepaid`, {
      amountTiyns: tenge * TENGE,
      method: 'CASH',
      ...extra,
    });
  }

  async bill(orderId: string) {
    const res = await this.ok('owner', 'GET', `/orders/${orderId}`);
    return res.order as {
      totalTiyns: number;
      subtotalTiyns: number;
      discountTiyns: number;
      prepaidTiyns: number;
      serviceChargeTiyns: number;
      status: string;
      tableId: string;
    };
  }

  /** Settle a bill with exactly these tenders. */
  pay(
    orderId: string,
    tenders: { cash?: number; card?: number; qr?: number },
    who: Who = 'cashier',
  ): Promise<Answer> {
    const splits = Object.entries(tenders)
      .filter(([, tenge]) => tenge > 0)
      .map(([method, tenge]) => ({
        method: method.toUpperCase(),
        amountTiyns: tenge * TENGE,
      }));
    const mixed = splits.length > 1;
    return this.as(who, 'POST', '/payments', {
      orderId,
      method: mixed ? 'SPLIT' : (splits[0]?.method ?? 'CASH'),
      amountTiyns: splits.reduce((sum, p) => sum + p.amountTiyns, 0),
      ...(mixed ? { splits } : {}),
    });
  }

  /** A live connection of a person or, given a key, of the printing computer. */
  async socket(auth: { who: Who } | { agentKey: string }): Promise<Socket> {
    const socket = io(this.url, {
      transports: ['websocket'],
      reconnection: false,
      autoConnect: false,
      auth:
        'who' in auth
          ? { token: await this.token(auth.who) }
          : { type: 'printer-agent', token: auth.agentKey },
    });
    this.sockets.push(socket);
    socket.connect();
    return socket;
  }

  /** Everything a socket hears from now on. */
  listen(socket: Socket) {
    const heard: Array<{ event: string; payload: any }> = [];
    socket.onAny((event: string, payload: unknown) => {
      heard.push({ event, payload });
    });
    return {
      all: heard,
      of: (event: string) => heard.filter((h) => h.event === event),
    };
  }

  async agentKey(): Promise<string> {
    const token = randomBytes(8).toString('hex');
    await this.put('printer_agent_tokens', {
      organizationId: this.ids.org,
      restaurantId: this.ids.restaurant,
      token,
      deviceName: 'Касса',
      isActive: true,
    });
    return token;
  }

  /** Count the drawer as empty and close; returns the closed shift. */
  closeShift(shiftId: string, extra: Record<string, unknown> = {}) {
    return this.as('cashier', 'POST', `/shifts/${shiftId}/close`, {
      actualCashTiyns: 0,
      ...extra,
    });
  }

  /** Fresh tables and no open shift, with staff and menu kept. */
  async reset(): Promise<void> {
    for (const name of [
      'orders',
      'order_items',
      'sub_orders',
      'kitchen_orders',
      'payments',
      'refunds',
      'shifts',
      'cash_operations',
      'print_jobs',
      'discounts',
      'audit_logs',
    ]) {
      await this.db.collection(name).deleteMany({});
    }
    await this.db
      .collection('tables')
      .updateMany({}, { $set: { status: 'FREE', currentOrderId: null } });
    await this.db.collection('products').updateMany(
      {},
      {
        $set: { trackStock: false, stockQty: 0, availability: 'AVAILABLE' },
        $unset: { stoppedBy: '' },
      },
    );
  }
}

function email(who: Who): string {
  return `${who.toLowerCase()}@test.local`;
}

/** Only ever a database on this machine: these tests drop what they use. */
function testDatabaseUri(): string {
  const base = process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
  const { hostname } = new URL(base);
  if (!['127.0.0.1', 'localhost', 'mongo'].includes(hostname)) {
    throw new Error(`Тесты не запускаются на чужой базе: ${hostname}`);
  }
  const name = `${DATABASE_PREFIX}${randomBytes(5).toString('hex')}`;
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

/** Poll until the condition holds; background work has no other signal. */
export async function eventually<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 8000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
