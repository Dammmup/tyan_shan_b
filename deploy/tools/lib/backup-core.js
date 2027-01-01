'use strict';
/** Make a copy of the database, prove that it restores, then keep it. */
const fs = require('node:fs');
const path = require('node:path');
const env = require('./env');
const cloud = require('./cloud');
const {
  counts,
  dump,
  explain,
  restore,
  sha256File,
  total,
  withClient,
} = require('./mongo');
const { isEmpty } = require('./replace-data');
const { toDelete } = require('./retention');
const { two } = require('./ui');

const { PATHS, DB_NAME, CHECK_DB } = env;
const LOCK = path.join(PATHS.state, 'backup.lock');
const ARCHIVE = /^tyan-shan-.*\.archive\.gz$/;

function patchState(part, values) {
  const state = env.readJson(PATHS.backupState, {});
  state[part] = { ...state[part], ...values };
  env.writeJson(PATHS.backupState, state);
}

function lock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      return () => fs.rmSync(LOCK, { force: true });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const pid = Number(fs.readFileSync(LOCK, 'utf8'));
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (e) {
        alive = e.code === 'EPERM';
      }
      const stale = Date.now() - fs.statSync(LOCK).mtimeMs > 3600_000;
      if (alive && pid && !stale)
        throw new Error('Копия уже делается, подождите минуту');
      fs.rmSync(LOCK, { force: true });
    }
  }
  throw new Error('Не удалось начать копирование');
}

/** Copies on this computer, newest first. */
function localCopies() {
  if (!fs.existsSync(PATHS.backups)) return [];
  return fs
    .readdirSync(PATHS.backups)
    .filter((f) => ARCHIVE.test(f))
    .map((name) => {
      const meta = env.readJson(path.join(PATHS.backups, `${name}.json`));
      return meta && { ...meta, name, file: path.join(PATHS.backups, name) };
    })
    .filter(Boolean)
    .sort((a, b) => new Date(b.at) - new Date(a.at));
}

/** Restore into a scratch database and compare the number of documents. */
async function verify(file, before, after) {
  const uri = env.backupUri();
  await withClient(uri, async (client) => {
    const check = client.db(CHECK_DB);
    await check.dropDatabase();
    try {
      await restore(uri, file, DB_NAME, CHECK_DB);
      const restored = await counts(check);
      for (const name of new Set([
        ...Object.keys(before),
        ...Object.keys(after),
      ])) {
        const a = before[name] ?? 0;
        const b = after[name] ?? 0;
        const got = restored[name] ?? 0;
        if (got < Math.min(a, b) || got > Math.max(a, b)) {
          throw new Error(
            `Проверка копии не прошла: в «${name}» ${got} записей вместо ${b}`,
          );
        }
      }
    } finally {
      await check.dropDatabase().catch(() => undefined);
    }
  });
}

async function makeCopy(reason) {
  const now = new Date();
  const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}_${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  const name = `tyan-shan-${stamp}.archive.gz`;
  const file = path.join(PATHS.backups, name);
  const partial = `${file}.partial`;
  const uri = env.backupUri();

  fs.mkdirSync(PATHS.backups, { recursive: true });
  try {
    const count = () => withClient(uri, (c) => counts(c.db(DB_NAME)));
    const before = await count();
    await dump(uri, DB_NAME, partial);
    const after = await count();
    await verify(partial, before, after);

    const fd = fs.openSync(partial, 'r+');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    const meta = {
      name,
      at: now.toISOString(),
      reason,
      appVersion: env.currentVersion()?.version ?? null,
      size: fs.statSync(partial).size,
      sha256: await sha256File(partial),
      counts: after,
      verified: true,
    };
    env.rename(partial, file);
    env.writeJson(`${file}.json`, meta);
    return { ...meta, file };
  } finally {
    fs.rmSync(partial, { force: true });
  }
}

function copyToExtra(copy, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, copy.name);
  fs.copyFileSync(copy.file, target);
  fs.copyFileSync(`${copy.file}.json`, `${target}.json`);
}

function prune(dir, keepDays) {
  const copies = fs
    .readdirSync(dir)
    .filter((f) => ARCHIVE.test(f))
    .map((name) => ({
      name,
      at: env.readJson(path.join(dir, `${name}.json`))?.at,
    }))
    .filter((c) => c.at);
  for (const old of toDelete(copies, { keepDays })) {
    fs.rmSync(path.join(dir, old.name), { force: true });
    fs.rmSync(path.join(dir, `${old.name}.json`), { force: true });
  }
}

/** A copy on the disk. Throws when it could not be made or did not restore. */
async function backupLocal(reason) {
  const unlock = lock();
  const { backup } = env.settings();
  patchState('local', { lastAttemptAt: new Date().toISOString() });
  // A new computer waits for its data: an empty copy would only be in the way.
  if (reason === 'schedule' && (await isEmpty())) {
    unlock();
    return null;
  }
  try {
    const copy = await makeCopy(reason);
    prune(PATHS.backups, backup.keepDays);
    patchState('local', {
      lastOkAt: copy.at,
      lastFile: copy.name,
      lastError: null,
      size: copy.size,
      documents: total(copy.counts),
    });
    if (backup.extraDir) {
      try {
        copyToExtra(copy, backup.extraDir);
        prune(backup.extraDir, backup.keepDays);
        patchState('extra', { lastOkAt: copy.at, lastError: null });
      } catch (err) {
        patchState('extra', { lastError: err.message });
      }
    }
    return copy;
  } catch (err) {
    patchState('local', { lastError: err.message });
    throw err;
  } finally {
    unlock();
  }
}

/** Send the newest copy to the cloud. Throws with a readable reason. */
async function backupCloud() {
  const { cloudUri } = env.secrets();
  if (!cloudUri) return null;
  const [copy] = localCopies();
  if (!copy) throw new Error('Ещё нет ни одной копии на диске');
  patchState('cloud', { lastAttemptAt: new Date().toISOString() });
  try {
    await cloud.upload(
      cloudUri,
      copy.file,
      copy,
      env.settings().backup.cloudKeepDays,
    );
    patchState('cloud', {
      lastOkAt: copy.at,
      lastFile: copy.name,
      lastError: null,
    });
    return copy;
  } catch (err) {
    const message = explain(err);
    patchState('cloud', { lastError: message });
    throw new Error(message);
  }
}

module.exports = { backupCloud, backupLocal, localCopies, patchState };
