'use strict';
/** node --test deploy/test/atlas-address.test.js */
const assert = require('node:assert/strict');
const dns = require('node:dns');
const { test } = require('node:test');
const { dbInUri, maskUri, plainUri } = require('../tools/lib/mongo');

const asked = [];
/** A resolver that fails through public DNS, as behind a strict router. */
class Resolver {
  setServers(servers) {
    this.servers = servers;
  }
  async resolveSrv(name) {
    asked.push([name, this.servers ?? 'system']);
    if (this.servers)
      throw Object.assign(new Error('querySrv ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      });
    return [
      { name: 'c-00.abc.mongodb.net', port: 27017 },
      { name: 'c-01.abc.mongodb.net', port: 27017 },
    ];
  }
  async resolveTxt() {
    return [['authSource=admin&replicaSet=atlas-x-shard-0']];
  }
}

test('mongodb+srv becomes a plain list, with the second DNS when the first fails', async () => {
  const real = dns.promises.Resolver;
  dns.promises.Resolver = Resolver;
  try {
    const uri = await plainUri(
      'mongodb+srv://me:p%40ss@c.abc.mongodb.net/cafe?retryWrites=true&w=majority',
    );
    assert.equal(
      uri,
      'mongodb://me:p%40ss@c-00.abc.mongodb.net:27017,c-01.abc.mongodb.net:27017/cafe' +
        '?authSource=admin&replicaSet=atlas-x-shard-0&retryWrites=true&w=majority&tls=true',
    );
    assert.deepEqual(
      asked.map((a) => a[1]),
      [['1.1.1.1', '8.8.8.8'], 'system'],
    );
  } finally {
    dns.promises.Resolver = real;
  }
});

test('plain addresses stay as they are', async () => {
  assert.equal(
    await plainUri(' mongodb://127.0.0.1:1/x '),
    'mongodb://127.0.0.1:1/x',
  );
});

test('the database name is found and the password is hidden', () => {
  assert.equal(dbInUri('mongodb+srv://a:b@h.net/cafe?x=1'), 'cafe');
  assert.equal(dbInUri('mongodb+srv://a:b@h.net/?x=1'), null);
  assert.equal(dbInUri('mongodb+srv://a:b@h.net'), null);
  assert.equal(maskUri('mongodb://a:secret@h/x'), 'mongodb://a:***@h/x');
});
