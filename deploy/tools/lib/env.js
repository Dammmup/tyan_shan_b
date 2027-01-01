'use strict';
/**
 * Where things live on the cafe computer, and which settings they use.
 *
 *   <root>/launcher.js          started by the scheduled task, never changes
 *   <root>/app/current.json     which version is running
 *   <root>/app/<version>/       server, site, tools, migrations.json
 *   <root>/runtime/             Node.js, MongoDB, MongoDB Database Tools
 *   <root>/config/              settings.json, secrets.json, admin.json
 *   <root>/data/db              the database
 *   <root>/backups/             verified copies
 *   <root>/state/               small files the processes exchange
 *   <root>/logs/
 */
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const APP_DIR = path.resolve(__dirname, '..', '..');
const ROOT = path.resolve(
  process.env.TS_ROOT || path.join(APP_DIR, '..', '..'),
);

const at = (...parts) => path.join(ROOT, ...parts);

const PATHS = {
  root: ROOT,
  app: at('app'),
  current: at('app', 'current.json'),
  runtime: at('runtime'),
  config: at('config'),
  settings: at('config', 'settings.json'),
  secrets: at('config', 'secrets.json'),
  admin: at('config', 'admin.json'),
  serverEnv: at('config', 'server.env'),
  printAgent: at('config', 'print-agent.json'),
  mongodCfg: at('config', 'mongod.cfg'),
  keyFile: at('config', 'mongo.key'),
  db: at('data', 'db'),
  backups: at('backups'),
  state: at('state'),
  pause: at('state', 'pause.json'),
  health: at('state', 'health.json'),
  backupState: at('state', 'backup.json'),
  importState: at('state', 'import.json'),
  tmp: at('state', 'tmp'),
  logs: at('logs'),
};

const DB_NAME = 'tyan-shan';
const CHECK_DB = 'tyan-shan-check';
const CLOUD_DB = 'tyan_shan_backups';
const REPLICA_SET = 'tyanshan';

function readJson(file, fallback = null) {
  try {
    // Notepad and PowerShell like to put a BOM in front.
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return fallback;
    throw err;
  }
}

/** On Windows another process, often the antivirus, may hold a file for a moment. */
function rename(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= 40 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
        fs.rmSync(from, { force: true });
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** Replace a file in one step, so a power cut never leaves half of it. */
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  rename(tmp, file);
}

function settings() {
  const s = readJson(PATHS.settings);
  if (!s) throw new Error(`Нет файла настроек ${PATHS.settings}`);
  return s;
}

function secrets() {
  const s = readJson(PATHS.secrets);
  if (!s) throw new Error(`Нет файла с ключами ${PATHS.secrets}`);
  return s;
}

function dbUri(user, password, port, db = DB_NAME) {
  return (
    `mongodb://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/${db}` +
    `?authSource=admin&replicaSet=${REPLICA_SET}`
  );
}

const appUri = () =>
  dbUri('tyanshan_app', secrets().dbAppPassword, settings().dbPort);
const backupUri = () =>
  dbUri('tyanshan_backup', secrets().dbBackupPassword, settings().dbPort, '');
/** Only readable by administrators: used by the tools, never by the server. */
const adminUri = () => {
  const a = readJson(PATHS.admin);
  if (!a) throw new Error('Запустите от имени администратора');
  return dbUri('tyanshan_admin', a.dbAdminPassword, settings().dbPort, '');
};

/** The server folder next to these tools, or the repository while developing. */
function serverDir(appDir = APP_DIR) {
  const packaged = path.join(appDir, 'server');
  return fs.existsSync(path.join(packaged, 'package.json'))
    ? packaged
    : path.resolve(appDir);
}

/** mongodb and bcrypt come from the server's own node_modules. */
const serverRequire = createRequire(path.join(serverDir(), 'package.json'));
function loadMongo() {
  try {
    return serverRequire('mongodb');
  } catch {
    return createRequire(serverRequire.resolve('mongoose'))('mongodb');
  }
}

/** mongod / mongodump / mongorestore: named in settings.json by the installer. */
function bin(name) {
  const dirs = [settings().toolsBin, settings().mongoBin].filter(Boolean);
  for (const dir of dirs) {
    for (const file of [`${name}.exe`, name]) {
      const full = path.join(path.isAbsolute(dir) ? dir : at(dir), file);
      if (fs.existsSync(full)) return full;
    }
  }
  throw new Error(`Не найдена программа ${name}`);
}

const currentVersion = () => readJson(PATHS.current);

module.exports = {
  APP_DIR,
  CHECK_DB,
  CLOUD_DB,
  DB_NAME,
  PATHS,
  REPLICA_SET,
  ROOT,
  adminUri,
  appUri,
  at,
  backupUri,
  bin,
  currentVersion,
  loadMongo,
  readJson,
  rename,
  secrets,
  serverDir,
  serverRequire,
  settings,
  writeJson,
};
