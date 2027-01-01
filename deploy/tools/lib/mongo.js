'use strict';
/** Everything the tools do with MongoDB: connect, dump, restore, compare. */
const { createHash, randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const dns = require('node:dns');
const fs = require('node:fs');
const path = require('node:path');
const env = require('./env');

const mongo = env.loadMongo();

async function withClient(uri, fn, options = {}) {
  const client = new mongo.MongoClient(uri, {
    serverSelectionTimeoutMS: 15_000,
    ...options,
  });
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/**
 * Turn mongodb+srv:// into a plain address list.
 *
 * Many home and cafe routers drop the SRV and TXT lookups that Atlas addresses
 * need ("querySrv ECONNREFUSED"), and mongodump has no way to choose another
 * DNS server. So the lookup happens here, through public resolvers first.
 */
async function plainUri(uri) {
  const m =
    /^mongodb\+srv:\/\/(?:([^@/]*)@)?([^/?]+)(?:\/([^?]*))?(?:\?(.*))?$/.exec(
      uri.trim(),
    );
  if (!m) return uri.trim();
  const [, auth, host, db = '', query = ''] = m;

  const attempts = [['1.1.1.1', '8.8.8.8'], null];
  let lastError;
  for (const servers of attempts) {
    const resolver = new dns.promises.Resolver({ timeout: 4000, tries: 2 });
    if (servers) resolver.setServers(servers);
    try {
      const srv = await resolver.resolveSrv(`_mongodb._tcp.${host}`);
      const txt = await resolver.resolveTxt(host).catch(() => []);
      const params = new URLSearchParams(txt.map((t) => t.join('')).join('&'));
      for (const [k, v] of new URLSearchParams(query)) params.set(k, v);
      if (!params.has('tls') && !params.has('ssl')) params.set('tls', 'true');
      if (!params.has('authSource')) params.set('authSource', 'admin');
      const hosts = srv.map((r) => `${r.name}:${r.port}`).join(',');
      return `mongodb://${auth ? `${auth}@` : ''}${hosts}/${db}?${params}`;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `Не удалось найти облачную базу по адресу ${host}: ${lastError.code || lastError.message}`,
  );
}

/** The database name written in an address, if any. */
function dbInUri(uri) {
  const m = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]*)/.exec(uri.trim());
  return m && m[1] ? decodeURIComponent(m[1]) : null;
}

/** Address without the password, safe to print and to keep in logs. */
const maskUri = (uri) => uri.replace(/\/\/([^:@/]+):[^@/]*@/, '//$1:***@');

/** Explain a connection failure in words the person can act on. */
function explain(err) {
  const text = `${err.codeName || ''} ${err.message || err}`;
  if (/bad auth|Authentication failed|AuthenticationFailed/i.test(text)) {
    return 'Atlas не принял имя или пароль из строки подключения';
  }
  if (
    /whitelist|allowlist|Server selection timed out|ReplicaSetNoPrimary|ECONNRESET|alert internal error/i.test(
      text,
    )
  ) {
    return (
      'Облачная база не отвечает. Проверьте интернет и раздел Network Access в Atlas: ' +
      'адрес этого компьютера должен быть разрешён'
    );
  }
  if (/ENOTFOUND|EAI_AGAIN|ETIMEOUT|ECONNREFUSED/i.test(text))
    return 'Нет связи с облачной базой, проверьте интернет';
  return err.message || String(err);
}

/** Run mongodump / mongorestore. The password goes through a file, not the command line. */
async function runTool(name, uri, args) {
  fs.mkdirSync(env.PATHS.tmp, { recursive: true });
  const config = path.join(
    env.PATHS.tmp,
    `${name}-${randomBytes(6).toString('hex')}.yaml`,
  );
  fs.writeFileSync(config, `uri: ${JSON.stringify(uri)}\n`, { mode: 0o600 });
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(env.bin(name), [`--config=${config}`, ...args], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      let log = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => {
        log = (log + d).slice(-20_000);
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) return resolve(log);
        const last = log.trim().split(/\r?\n/).slice(-3).join(' | ');
        reject(
          new Error(`${name} завершился с ошибкой (${code}): ${maskUri(last)}`),
        );
      });
    });
  } finally {
    fs.rmSync(config, { force: true });
  }
}

const dump = (uri, db, file) =>
  runTool('mongodump', uri, [`--db=${db}`, `--archive=${file}`, '--gzip']);

/** Restore one database from an archive, under the same or another name. */
const restore = (uri, file, from, to) =>
  runTool('mongorestore', uri, [
    `--archive=${file}`,
    '--gzip',
    '--drop',
    '--stopOnError',
    `--nsInclude=${from}.*`,
    `--nsFrom=${from}.*`,
    `--nsTo=${to}.*`,
  ]);

async function collections(db) {
  const list = await db.listCollections({}, { nameOnly: true }).toArray();
  return list
    .filter((c) => c.type !== 'view' && !c.name.startsWith('system.'))
    .map((c) => c.name)
    .sort();
}

async function counts(db) {
  const out = {};
  for (const name of await collections(db))
    out[name] = await db.collection(name).countDocuments();
  return out;
}

/** A fingerprint of every document, to prove that two databases hold the same. */
async function fingerprints(db) {
  const out = {};
  for (const name of await collections(db)) {
    const hash = createHash('sha256');
    let n = 0;
    const cursor = db
      .collection(name)
      .find({}, { raw: true })
      .sort({ _id: 1 })
      .batchSize(500);
    for await (const doc of cursor) {
      hash.update(doc);
      n += 1;
    }
    out[name] = { n, hash: hash.digest('hex') };
  }
  return out;
}

const total = (c) => Object.values(c).reduce((s, n) => s + n, 0);

async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

module.exports = {
  collections,
  counts,
  dbInUri,
  dump,
  explain,
  fingerprints,
  maskUri,
  mongo,
  plainUri,
  restore,
  sha256File,
  total,
  withClient,
};
