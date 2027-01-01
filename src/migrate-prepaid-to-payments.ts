/**
 * Move guest deposits from cash operations to Payment rows.
 *
 * Deposits used to be recorded only as a CASH_IN cash operation, so they never
 * appeared in the payment-method report and the payments on a check summed to
 * less than its total. They are Payment rows with `kind: PREPAY` now, which is
 * what every report and the shift cash total read.
 *
 * This script backfills existing orders: it creates the missing PREPAY payment
 * and removes the cash operation it replaces, so the drawer is not counted
 * twice. Closed shifts keep their stored expectedCashTiyns untouched — that is
 * the historical count and must not move.
 *
 *   npm run migrate:prepaid            # dry run, changes nothing
 *   npm run migrate:prepaid -- --apply # write
 */
import mongoose from 'mongoose';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { CashOpType, PaymentKind, PaymentMethod } from './common/enums';
import { preferPublicDns } from './common/utils/mongo-dns';
import { OrderSchema } from './modules/orders/order.schemas';
import { PaymentSchema } from './modules/payments/payment.schemas';
import { CashOperationSchema } from './modules/shifts/shift.schemas';

function loadEnv() {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnv();
preferPublicDns();

const APPLY = process.argv.includes('--apply');

async function migrate() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is required');

  await mongoose.connect(uri);
  const Order = mongoose.model('Order', OrderSchema);
  const Payment = mongoose.model('Payment', PaymentSchema);
  const CashOperation = mongoose.model('CashOperation', CashOperationSchema);

  const orders = await Order.find({ prepaidTiyns: { $gt: 0 } }).exec();
  console.log(`${orders.length} order(s) carry a deposit`);

  let created = 0;
  let removedOps = 0;
  let skipped = 0;

  for (const order of orders) {
    const existing = await Payment.findOne({
      orderId: order._id,
      kind: PaymentKind.PREPAY,
    }).exec();
    if (existing) {
      skipped += 1;
      continue;
    }

    const amountTiyns = Math.trunc(order.get('prepaidTiyns') as number);
    const method =
      (order.get('prepaidMethod') as PaymentMethod | null) ??
      PaymentMethod.CASH;
    const short = String(order._id).slice(-6);

    // The old cash operations referenced the order by its short id in `reason`.
    const ops = await CashOperation.find({
      restaurantId: order.get('restaurantId'),
      reason: { $regex: short + '$' },
    }).exec();
    const deposits = ops.filter((o) => o.get('type') === CashOpType.CASH_IN);
    const reversals = ops.filter((o) => o.get('type') === CashOpType.CASH_OUT);

    console.log(
      `${APPLY ? 'migrate' : 'would migrate'} order ${short}: ` +
        `${(amountTiyns / 100).toFixed(2)} ${method}, ` +
        `${deposits.length} deposit op(s), ${reversals.length} reversal op(s)`,
    );

    if (APPLY) {
      await Payment.create({
        orderId: order._id,
        organizationId: order.get('organizationId'),
        restaurantId: order.get('restaurantId'),
        shiftId: order.get('shiftId') ?? null,
        kind: PaymentKind.PREPAY,
        method,
        amountTiyns,
        splits: [{ method, amountTiyns }],
        receivedCashTiyns: method === PaymentMethod.CASH ? amountTiyns : null,
        changeTiyns: 0,
        // The original operator is not recorded on the order's deposit fields;
        // the waiter who owns the check is the closest attribution we have.
        createdBy: order.get('waiterId'),
        isRefunded: false,
        fiscalStatus: 'NONE',
      });

      // Only cash deposits ever moved the drawer, so only those would double
      // count once the payment exists.
      if (method === PaymentMethod.CASH) {
        const ids = [...deposits, ...reversals].map((o) => o._id);
        if (ids.length) {
          await CashOperation.deleteMany({ _id: { $in: ids } }).exec();
          removedOps += ids.length;
        }
      }
    } else if (method === PaymentMethod.CASH) {
      removedOps += deposits.length + reversals.length;
    }
    created += 1;
  }

  console.log(
    `\n${APPLY ? 'created' : 'would create'} ${created} payment(s), ` +
      `${APPLY ? 'removed' : 'would remove'} ${removedOps} cash operation(s), ` +
      `${skipped} already migrated`,
  );
  if (!APPLY) console.log('\ndry run — rerun with --apply to write');

  await mongoose.disconnect();
}

migrate().catch((err) => {
  console.error(err);
  process.exit(1);
});
