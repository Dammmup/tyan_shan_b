/**
 * A short working shift, driven the way the tablets do it: waiter, kitchen,
 * cashier and the print agent, each with its own sign-in and socket.
 *
 *   node shift.mjs <url> <agent token> [orders] [folder with socket.io-client]
 *
 * For test databases with the demo accounts only.
 */
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const [url, agentToken, count = '5', modules = '.'] = process.argv.slice(2);
const { io } = createRequire(path.resolve(modules, 'package.json'))(
  'socket.io-client',
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(token, method, route, body) {
  const res = await fetch(`${url}/api/v1${route}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(`${method} ${route}: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
const pin = async (code) =>
  (await call(null, 'POST', '/auth/login-pin', { pin: code })).accessToken;

const waiter = await pin('1111');
const cashier = await pin('2222');
const cook = await pin('3333');

const seen = { kitchen: 0, paid: 0, printed: 0 };
const connect = (auth) =>
  new Promise((resolve, reject) => {
    const s = io(url, { transports: ['websocket'], auth, reconnection: false });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
const kitchenSocket = await connect({ token: cook });
kitchenSocket.on('KITCHEN_ORDER_CREATED', () => (seen.kitchen += 1));
const cashierSocket = await connect({ token: cashier });
cashierSocket.on('ORDER_PAID', () => (seen.paid += 1));
const agentSocket = agentToken
  ? await connect({ type: 'printer-agent', token: agentToken })
  : null;
const printed = new Set();
agentSocket?.on('PRINT_JOB', (job) => {
  printed.add(job.jobId);
  seen.printed = printed.size;
  agentSocket.emit('print:ack', { jobId: job.jobId, status: 'PRINTED' });
});

if (!(await call(cashier, 'GET', '/shifts/current'))) {
  await call(cashier, 'POST', '/shifts/open', { openingCashTiyns: 5_000_000 });
}
const tables = (await call(waiter, 'GET', '/tables')).filter(
  (t) => t.status === 'FREE',
);
const products = await call(waiter, 'GET', '/menu/products');
let revenue = 0;
const ids = [];
for (let i = 0; i < Number(count); i++) {
  const table = tables[i % tables.length];
  const made = await call(waiter, 'POST', '/orders', {
    tableId: table._id,
    guests: 2,
    items: products
      .slice(0, 3)
      .map((p, n) => ({ productId: p._id, quantity: n + 1 })),
  });
  const id = made._id ?? made.order?._id;
  ids.push(id);
  const details = await call(waiter, 'GET', `/orders/${id}`);
  const items = details.items ?? details.order?.items ?? [];
  await call(waiter, 'POST', `/orders/${id}/suborders`, {
    itemIds: items.map((x) => x._id),
  });
  for (const ticket of (await call(cook, 'GET', '/kitchen')).filter(
    (k) => k.orderId === id || k.orderId?._id === id,
  )) {
    for (const step of ['accept', 'cooking', 'ready', 'served']) {
      await call(cook, 'POST', `/kitchen/${ticket._id}/${step}`).catch(
        () => undefined,
      );
    }
  }
  await call(waiter, 'POST', `/orders/${id}/precheck`);
  const due = await call(waiter, 'GET', `/orders/${id}`);
  const total = (due.order ?? due).totalTiyns;
  await call(cashier, 'POST', '/payments', {
    orderId: id,
    method: i % 2 ? 'CARD' : 'CASH',
    amountTiyns: total,
    ...(i % 2 ? {} : { receivedCashTiyns: total }),
  });
  revenue += total;
  // Everything written here was confirmed to the cashier and must survive a power cut.
  if (process.env.ACK_FILE) appendFileSync(process.env.ACK_FILE, `${id}\n`);
}
await sleep(700);
for (const s of [kitchenSocket, cashierSocket, agentSocket]) s?.close();
console.log(
  JSON.stringify({
    orders: ids.length,
    revenueTiyns: revenue,
    ...seen,
    last: ids.at(-1),
  }),
);
if (seen.paid < ids.length || !seen.kitchen || (agentToken && !seen.printed))
  process.exitCode = 1;
