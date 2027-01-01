import { Logger } from '@nestjs/common';
import { Connection, Schema, SchemaTypes, Types } from 'mongoose';
import {
  CashOpType,
  PaymentKind,
  PaymentMethod,
  Permission,
} from '../../common/enums';
import { ROLE_PERMISSIONS } from '../../common/role-permissions';
import { DEFAULT_VAT_PERCENT } from '../restaurants/restaurant.schema';

type Row = Record<string, unknown> & { _id: Types.ObjectId };

export interface Migration {
  /** Stored once applied. Never change or reuse one. */
  id: string;
  title: string;
  /** Returns what it did, for the log. Safe to run again after a power cut. */
  run: (db: Connection) => Promise<string>;
}

const rows = (db: Connection, name: string, filter: object) =>
  db.collection<Row>(name).find(filter).toArray();

// --- ids stored as text ----------------------------------------------------

const HEX_ID = /^[0-9a-f]{24}$/i;

/** Every place a schema keeps a reference, as `collection` → dotted paths. */
function referencePaths(schema: Schema, prefix = ''): string[] {
  const found: string[] = [];
  schema.eachPath((path, type) => {
    const at = prefix + path;
    const inner = (type as { schema?: Schema }).schema;
    const caster = (type as { embeddedSchemaType?: { instance?: string } })
      .embeddedSchemaType;
    if (inner) found.push(...referencePaths(inner, `${at}.`));
    else if (
      type.instance === SchemaTypes.ObjectId.schemaName ||
      caster?.instance === SchemaTypes.ObjectId.schemaName
    ) {
      found.push(at);
    }
  });
  return found;
}

/** Turn text ids into real ones along a path; true if anything changed. */
function convert(value: unknown, path: string[]): boolean {
  if (Array.isArray(value)) {
    return value.map((v) => convert(v, path)).some(Boolean);
  }
  if (!value || typeof value !== 'object') return false;
  const holder = value as Record<string, unknown>;
  const [key, ...rest] = path;
  if (rest.length) return convert(holder[key], rest);

  const toId = (v: unknown) =>
    typeof v === 'string' && HEX_ID.test(v) ? new Types.ObjectId(v) : v;
  const current = holder[key];
  const next = Array.isArray(current) ? current.map(toId) : toId(current);
  const changed = Array.isArray(current)
    ? current.some((v, i) => v !== (next as unknown[])[i])
    : next !== current;
  if (changed) holder[key] = next;
  return changed;
}

async function objectIds(db: Connection): Promise<string> {
  let changed = 0;
  for (const model of Object.values(db.models)) {
    const paths = referencePaths(model.schema).filter((p) => p !== '_id');
    for (const path of paths) {
      const docs = await rows(db, model.collection.name, {
        [path]: { $type: 'string' },
      });
      for (const doc of docs) {
        if (!convert(doc, path.split('.'))) continue;
        const root = path.split('.')[0];
        await db
          .collection<Row>(model.collection.name)
          .updateOne({ _id: doc._id }, { $set: { [root]: doc[root] } });
        changed += 1;
      }
    }
  }
  return `исправлено ссылок: ${changed}`;
}

// --- deposits --------------------------------------------------------------

/** One bill may now have several deposit rows, so the old index has to go. */
async function paymentIndexes(db: Connection): Promise<string> {
  const payments = db.collection('payments');
  const indexes = await payments.indexes().catch(() => []);
  const dropped: string[] = [];
  for (const index of indexes) {
    const keys = Object.keys(index.key);
    const limitsPayments =
      index.unique && keys[0] === 'orderId' && index.name !== '_id_';
    if (!limitsPayments || !index.name) continue;
    await payments.dropIndex(index.name);
    dropped.push(index.name);
  }
  return dropped.length ? `удалены индексы: ${dropped.join(', ')}` : 'не нужно';
}

/**
 * Deposits were once only a cash operation. Each becomes a payment row, and the
 * cash operation it replaces moves to an archive collection, so the drawer does
 * not count the same money twice. Totals stored on closed shifts stay as is.
 */
async function depositsToPayments(db: Connection): Promise<string> {
  const orders = await rows(db, 'orders', { prepaidTiyns: { $gt: 0 } });
  let created = 0;
  for (const order of orders) {
    const known = await db
      .collection('payments')
      .findOne({ orderId: order._id, kind: PaymentKind.PREPAY });
    if (known) continue;
    const amountTiyns = Math.trunc(Number(order.prepaidTiyns));
    const method =
      (order.prepaidMethod as PaymentMethod | null) ?? PaymentMethod.CASH;
    const short = String(order._id).slice(-6);
    const operations =
      method === PaymentMethod.CASH
        ? await rows(db, 'cash_operations', {
            restaurantId: order.restaurantId,
            reason: { $regex: `${short}$` },
          })
        : [];
    const taken = operations.find((o) => o.type === CashOpType.CASH_IN);
    const at = (taken?.createdAt as Date) ?? (order.createdAt as Date);
    await db.collection('payments').insertOne({
      orderId: order._id,
      organizationId: order.organizationId,
      restaurantId: order.restaurantId,
      shiftId: taken?.shiftId ?? order.shiftId ?? null,
      kind: PaymentKind.PREPAY,
      method,
      amountTiyns,
      splits: [{ method, amountTiyns }],
      receivedCashTiyns: method === PaymentMethod.CASH ? amountTiyns : null,
      changeTiyns: 0,
      createdBy: taken?.createdBy ?? order.waiterId,
      isRefunded: false,
      refundedTiyns: 0,
      fiscalStatus: 'NONE',
      createdAt: at,
      updatedAt: at,
    });
    if (operations.length) {
      await db
        .collection('migrated_cash_operations')
        .insertMany(operations)
        .catch(() => undefined);
      await db
        .collection('cash_operations')
        .deleteMany({ _id: { $in: operations.map((o) => o._id) } });
    }
    created += 1;
  }
  return `предоплат перенесено: ${created}`;
}

/** Earlier versions lost track of these; sending them now needs a person. */
async function oldReceipts(db: Connection): Promise<string> {
  const res = await db.collection('payments').updateMany(
    { fiscalStatus: 'PENDING', createdAt: { $lt: new Date() } },
    {
      $set: {
        fiscalStatus: 'ERROR',
        fiscalError:
          'Прежняя версия не дождалась ответа. Проверьте чек в кабинете Webkassa и отправьте ещё раз, если его там нет.',
      },
    },
  );
  return `чеков на проверку: ${res.modifiedCount}`;
}

// --- settings --------------------------------------------------------------

async function vat(db: Connection): Promise<string> {
  const restaurants = db.collection('restaurants');
  const res = await restaurants.updateMany(
    { 'fiscal.taxPercent': 12 },
    { $set: { 'fiscal.taxPercent': DEFAULT_VAT_PERCENT } },
  );
  await restaurants.updateMany(
    { 'fiscal.taxType': { $exists: true } },
    { $unset: { 'fiscal.taxType': '' } },
  );
  return `НДС 12% заменён на ${DEFAULT_VAT_PERCENT}%: ${res.modifiedCount}`;
}

/**
 * The cafe is not registered for VAT and gives no receipt for a deposit. Both
 * stay in the settings and can be switched on again.
 */
async function receiptRules(db: Connection): Promise<string> {
  const res = await db.collection('restaurants').updateMany(
    { fiscal: { $type: 'object' } },
    {
      $set: {
        'fiscal.vatEnabled': false,
        'fiscal.prepaymentReceipt': 'WITH_FINAL',
      },
    },
  );
  return `без НДС и без чека на предоплату: ${res.modifiedCount}`;
}

// --- people ----------------------------------------------------------------

/** PINs are kept only as hashes; a PIN shared by two people let neither in. */
async function pins(db: Connection): Promise<string> {
  const users = db.collection<Row>('users');
  const withPin = await rows(db, 'users', {
    pinCode: { $exists: true },
    status: 'ACTIVE',
  });
  const byPin = new Map<string, Row[]>();
  for (const user of withPin) {
    const key = `${String(user.organizationId)}:${String(user.pinCode)}`;
    byPin.set(key, [...(byPin.get(key) ?? []), user]);
  }
  const shared = [...byPin.values()].filter((g) => g.length > 1).flat();
  if (shared.length) {
    await users.updateMany(
      { _id: { $in: shared.map((u) => u._id) } },
      { $unset: { pinHash: '' } },
    );
  }
  await users.updateMany(
    { pinCode: { $exists: true } },
    { $unset: { pinCode: '' } },
  );
  return shared.length
    ? `одинаковый PIN сброшен, задайте новый: ${shared.map((u) => String(u.name)).join(', ')}`
    : 'PIN в открытом виде удалены';
}

/** Managers no longer pass every check by their title, so the role has to
 * list what they do. Anything the owner added to a role stays. */
async function roles(db: Connection): Promise<string> {
  const collection = db.collection<Row>('roles');
  let changed = 0;
  for (const role of await rows(db, 'roles', { isSystem: true })) {
    const name = String(role.name);
    const defaults = ROLE_PERMISSIONS[name];
    if (!defaults) continue;
    const current = (role.permissions as string[]) ?? [];
    const next = new Set(current);
    if (['OWNER', 'ADMIN', 'MANAGER'].includes(name)) {
      defaults.forEach((p) => next.add(p));
    }
    if (['WAITER', 'SENIOR_WAITER'].includes(name)) {
      next.delete(Permission.TABLE_MANAGE);
    }
    if (next.size === current.length && current.every((p) => next.has(p))) {
      continue;
    }
    await collection.updateOne(
      { _id: role._id },
      { $set: { permissions: [...next] } },
    );
    changed += 1;
  }
  return `ролей обновлено: ${changed}`;
}

// --- menu ------------------------------------------------------------------

/** Dishes that stopped because they ran out should resume when restocked. */
async function stopReasons(db: Connection): Promise<string> {
  const res = await db.collection('products').updateMany(
    {
      availability: 'STOPPED',
      trackStock: true,
      stockQty: { $lte: 0 },
      stoppedBy: { $exists: false },
    },
    { $set: { stoppedBy: 'AUTO' } },
  );
  return `блюд: ${res.modifiedCount}`;
}

export const MIGRATIONS: Migration[] = [
  { id: '001-object-ids', title: 'Ссылки между записями', run: objectIds },
  { id: '002-payment-indexes', title: 'Индексы оплат', run: paymentIndexes },
  { id: '003-deposits', title: 'Старые предоплаты', run: depositsToPayments },
  { id: '004-old-receipts', title: 'Зависшие чеки', run: oldReceipts },
  { id: '005-vat-16', title: 'Ставка НДС', run: vat },
  { id: '006-pins', title: 'PIN сотрудников', run: pins },
  { id: '007-roles', title: 'Права ролей', run: roles },
  { id: '008-stop-reasons', title: 'Стоп-лист', run: stopReasons },
  { id: '009-receipt-rules', title: 'Правила чеков', run: receiptRules },
];

/** Apply what has not been applied yet, in order. Returns one line for each. */
export async function migrate(
  db: Connection,
  log = new Logger('Migrations'),
): Promise<string[]> {
  const done = db.collection<{ _id: string; appliedAt: Date; result: string }>(
    'migrations',
  );
  const report: string[] = [];
  for (const migration of MIGRATIONS) {
    if (await done.findOne({ _id: migration.id })) continue;
    const result = await migration.run(db);
    await done.insertOne({ _id: migration.id, appliedAt: new Date(), result });
    const line = `${migration.title}: ${result}`;
    log.log(line);
    report.push(line);
  }
  return report;
}
