'use strict';
/** node --test deploy/test/rules.test.js : rules that decide what is kept and what is shown. */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { toDelete } = require('../tools/lib/retention');
const { warningsFor } = require('../tools/lib/warnings');

const HOUR = 3600_000;
const now = new Date(2027, 0, 31, 22, 0);
const ago = (hours) => new Date(now.getTime() - hours * HOUR).toISOString();
const copies = (hours, size) =>
  hours.map((h) => ({ name: String(h), at: ago(h), size }));
const names = (list) => list.map((c) => Number(c.name));

test('two days of copies stay in full, then one a day, then none', () => {
  const all = copies(Array.from({ length: 6 * 40 }, (_, i) => i * 4));
  const drop = new Set(names(toDelete(all, { keepDays: 30, now })));
  const kept = names(all).filter((h) => !drop.has(h));
  assert.deepEqual(
    kept.slice(0, 12),
    [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44],
  );
  // The evening copy is the last one of its day.
  assert.ok(kept.includes(5 * 24) && !kept.includes(5 * 24 + 4));
  assert.ok(Math.max(...kept) < 30 * 24 && kept.length > 12 + 25);
});

test('old copies are not wiped after a long break', () => {
  const drop = toDelete(copies([2400, 2404, 2408, 2412, 2416, 2420]), {
    keepDays: 30,
    now,
  });
  assert.deepEqual(names(drop), [2420]);
});

test('the cloud limit drops the oldest copies, never the newest', () => {
  const drop = toDelete(copies([1, 2, 3, 4], 100), {
    keepDays: 30,
    now,
    maxBytes: 250,
  });
  assert.deepEqual(names(drop), [3, 4]);
  assert.deepEqual(
    toDelete(copies([1], 900), { keepDays: 30, now, maxBytes: 250 }),
    [],
  );
});

const base = {
  now: now.getTime(),
  upSeconds: 3600,
  settings: {
    installedAt: ago(1000),
    address: '192.168.1.50',
    port: 80,
    backup: {},
  },
  backup: { local: { lastOkAt: ago(3) }, cloud: { lastOkAt: ago(3) } },
  cloudOn: true,
  freeGb: 100,
  addresses: ['192.168.1.50'],
  lan: '192.168.1.50',
};
const codes = (patch) => warningsFor({ ...base, ...patch }).map((w) => w.code);

test('nothing to say when all is well', () => assert.deepEqual(codes({}), []));

test('stale copies are reported, but not right after switching on', () => {
  const backup = { local: { lastOkAt: ago(30) }, cloud: { lastOkAt: ago(60) } };
  assert.deepEqual(codes({ backup }), ['BACKUP_LOCAL', 'BACKUP_CLOUD']);
  assert.deepEqual(codes({ backup, cloudOn: false }), ['BACKUP_LOCAL']);
  assert.deepEqual(codes({ backup, upSeconds: 60 }), []);
  assert.deepEqual(codes({ backup: {} }), ['BACKUP_LOCAL', 'BACKUP_CLOUD']);
});

test('a changed address is reported, a missing network is not', () => {
  const [w] = warningsFor({
    ...base,
    addresses: ['192.168.1.77'],
    lan: '192.168.1.77',
  });
  assert.deepEqual(
    [w.was, w.now],
    ['http://192.168.1.50', 'http://192.168.1.77'],
  );
  assert.deepEqual(codes({ addresses: [], lan: null }), []);
});

test('a filling disk is reported', () =>
  assert.deepEqual(codes({ freeGb: 4.2 }), ['DISK_LOW']));
