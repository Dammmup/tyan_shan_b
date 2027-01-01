'use strict';
/**
 * Keeps the cafe running: server, print agent, copies, warnings.
 *
 * - starts the server when the database answers, and again whenever it stops
 *   or hangs;
 * - makes a copy of the database every few hours and sends it to the cloud
 *   when there is internet;
 * - writes state/health.json, which the site shows to the owner and cashier.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const env = require('./lib/env');
const { interfaces, lanAddress, siteUrl } = require('./lib/net');
const { health, pauseActive, portOpen } = require('./lib/server-control');
const { two } = require('./lib/ui');
const { warningsFor } = require('./lib/warnings');

const { PATHS } = env;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LOG_DAYS = 14;

// ---------------------------------------------------------------- logs

function logStream(name) {
  return (text) => {
    const d = new Date();
    const day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
    const time = `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
    const lines = String(text)
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => `${time} ${l}\n`)
      .join('');
    try {
      fs.appendFileSync(path.join(PATHS.logs, `${name}-${day}.log`), lines);
    } catch {
      /* a full disk must not stop the till */
    }
  };
}
const log = logStream('host');

function pruneLogs() {
  for (const f of fs.readdirSync(PATHS.logs)) {
    const file = path.join(PATHS.logs, f);
    try {
      const old = Date.now() - fs.statSync(file).mtimeMs > LOG_DAYS * 24 * HOUR;
      if (old && /^(server|host|backup|agent)-.*\.log$|^mongod\.log\./.test(f))
        fs.rmSync(file);
    } catch {
      /* in use */
    }
  }
  try {
    if (fs.statSync(path.join(PATHS.logs, 'launcher.log')).size > 2_000_000) {
      fs.truncateSync(path.join(PATHS.logs, 'launcher.log'));
    }
  } catch {
    /* not there yet */
  }
}

// ---------------------------------------------------------------- a child that is kept alive

class Kept {
  constructor(name, build) {
    this.name = name;
    this.build = build;
    this.log = logStream(name);
    this.child = null;
    this.delay = 1000;
    this.nextStart = 0;
  }

  get running() {
    return this.child !== null;
  }

  start() {
    if (this.child || Date.now() < this.nextStart) return;
    const spec = this.build();
    if (!spec) return;
    const child = spawn(process.execPath, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    this.child = child;
    this.startedAt = Date.now();
    child.stdout.on('data', this.log);
    child.stderr.on('data', this.log);
    child.on('error', (err) => this.log(`не запустился: ${err.message}`));
    child.on('close', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      if (Date.now() - this.startedAt > MINUTE) this.delay = 1000;
      this.nextStart = Date.now() + this.delay;
      this.delay = Math.min(this.delay * 2, 15_000);
      log(`${this.name} остановился (${code ?? signal})`);
    });
    log(`${this.name} запущен, pid ${child.pid}`);
  }

  stop() {
    if (this.child) this.child.kill('SIGKILL');
  }
}

// ---------------------------------------------------------------- server and print agent

/** Lines like NAME=value from config/server.env, for rarely needed settings. */
function extraEnv() {
  const out = {};
  if (!fs.existsSync(PATHS.serverEnv)) return out;
  for (const line of fs
    .readFileSync(PATHS.serverEnv, 'utf8')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)) {
    const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

const server = new Kept('server', () => {
  const { version } = env.currentVersion();
  const appDir = path.join(PATHS.app, version);
  const s = env.settings();
  const keys = env.secrets();
  return {
    args: [
      path.join(__dirname, 'server-child.js'),
      path.join(appDir, 'server'),
    ],
    cwd: path.join(appDir, 'server'),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      NO_COLOR: '1',
      JWT_ACCESS_EXPIRES: '15m',
      JWT_REFRESH_EXPIRES: '7d',
      FISCAL_MODE: 'off',
      CORS_ORIGIN: siteUrl(s.address ?? 'localhost', s.port),
      ...extraEnv(),
      PORT: String(s.port),
      MONGODB_URI: env.appUri(),
      JWT_ACCESS_SECRET: keys.jwtAccessSecret,
      JWT_REFRESH_SECRET: keys.jwtRefreshSecret,
      SITE_DIR: path.join(appDir, 'site'),
      APP_VERSION: version,
      LOCAL_HEALTH_FILE: PATHS.health,
    },
  };
});

const agent = new Kept('agent', () => {
  const a = env.readJson(PATHS.printAgent);
  if (!a?.enabled) return null;
  return {
    args: a.args,
    cwd: a.cwd,
    env: { ...process.env, NO_COLOR: '1', ...a.env },
  };
});

const ownVersion = env.currentVersion()?.version;
let misses = 0;

async function superviseServer() {
  const pause = pauseActive();
  if (pause) {
    server.stop();
    agent.stop();
    misses = 0;
    return;
  }
  // An update switched the version: let the launcher start the new host.
  if (env.currentVersion()?.version !== ownVersion) {
    log('новая версия, перезапускаюсь');
    shutdown(0);
  }
  if (!server.running) {
    misses = 0;
    if (await portOpen(env.settings().dbPort)) {
      if (!pauseActive()) server.start();
    }
  }
  if (!agent.running) agent.start();
}

/** A server that has not answered for about 40 seconds is stuck: start it again. */
async function watchServer() {
  if (!server.running || Date.now() - server.startedAt < 90_000) return;
  if (await health(env.settings().port)) {
    misses = 0;
    return;
  }
  misses += 1;
  if (misses >= 4) {
    log('сервер не отвечает, перезапускаю');
    misses = 0;
    server.stop();
  }
}

// ---------------------------------------------------------------- copies

let backupJob = null;
function runBackup(flag) {
  const out = logStream('backup');
  backupJob = spawn(
    process.execPath,
    [path.join(__dirname, 'backup.js'), flag],
    {
      env: { ...process.env, TS_ROOT: env.ROOT, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  const timer = setTimeout(() => backupJob?.kill('SIGKILL'), 30 * MINUTE);
  backupJob.stdout.on('data', out);
  backupJob.stderr.on('data', out);
  backupJob.on('error', (err) => out(err.message));
  backupJob.on('close', () => {
    clearTimeout(timer);
    backupJob = null;
    void writeHealth();
  });
}

const since = (iso) => (iso ? Date.now() - new Date(iso).getTime() : Infinity);

function scheduleBackups() {
  if (backupJob || pauseActive() || !server.running) return;
  const { backup, installedAt } = env.settings();
  const state = env.readJson(PATHS.backupState, {});
  const { local = {}, cloud = {} } = state;
  if (since(installedAt) < 10 * MINUTE && !local.lastOkAt) return;

  if (since(local.lastOkAt) >= backup.everyHours * HOUR) {
    if (since(local.lastAttemptAt) >= 15 * MINUTE) runBackup('--local');
    return;
  }
  // Behind the disk copy because there was no internet: try every 15 minutes.
  const behind = local.lastOkAt && cloud.lastOkAt !== local.lastOkAt;
  if (
    env.secrets().cloudUri &&
    behind &&
    since(cloud.lastAttemptAt) >= 15 * MINUTE
  ) {
    runBackup('--cloud');
  }
}

// ---------------------------------------------------------------- warnings

function freeGb() {
  try {
    const disk = fs.statfsSync(env.ROOT);
    return (disk.bavail * disk.bsize) / 1024 ** 3;
  } catch {
    return null;
  }
}

async function writeHealth() {
  const warnings = warningsFor({
    upSeconds: process.uptime(),
    settings: env.settings(),
    backup: env.readJson(PATHS.backupState, {}),
    cloudOn: Boolean(env.secrets().cloudUri),
    freeGb: freeGb(),
    addresses: interfaces().map((i) => i.address),
    lan: (await lanAddress())?.address ?? null,
  });
  env.writeJson(PATHS.health, {
    at: new Date().toISOString(),
    version: ownVersion,
    warnings,
  });
}

// ---------------------------------------------------------------- run

function shutdown(code) {
  server.stop();
  agent.stop();
  backupJob?.kill('SIGKILL');
  process.exit(code);
}
// The launcher is gone (stopped task, shutdown): leave nothing behind.
process.on('disconnect', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

/** One step at a time, and a failed step never stops the next one. */
function every(ms, step) {
  const run = async () => {
    try {
      await step();
    } catch (err) {
      log(`${step.name}: ${err.message}`);
    }
    setTimeout(run, ms);
  };
  void run();
}

log(`старт, версия ${ownVersion}, Node.js ${process.version}`);
every(1000, superviseServer);
every(5000, watchServer);
every(MINUTE, scheduleBackups);
every(MINUTE, writeHealth);
every(6 * HOUR, pruneLogs);
