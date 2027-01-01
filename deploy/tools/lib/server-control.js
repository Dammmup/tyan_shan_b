'use strict';
/**
 * Stop and start the cafe server from a tool.
 *
 * The tool leaves a note in state/pause.json and the host process (host.js)
 * stops the server while the note is there. No Windows calls are needed, and a
 * tool that dies cannot leave the cafe without a server: the host ignores a
 * note whose process is gone.
 */
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { setTimeout: sleep } = require('node:timers/promises');
const env = require('./env');

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.setTimeout(1000);
    const done = (v) => {
      s.destroy();
      resolve(v);
    };
    s.on('connect', () => done(true));
    s.on('timeout', () => done(false));
    s.on('error', () => done(false));
  });
}

/** Answer of the server's health check, or null when it does not answer. */
function health(port, timeout = 5000) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/healthz', timeout },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

async function pause(reason) {
  const { port } = env.settings();
  env.writeJson(env.PATHS.pause, {
    pid: process.pid,
    reason,
    at: new Date().toISOString(),
  });
  for (let i = 0; i < 120; i++) {
    if (!(await portOpen(port))) return;
    await sleep(250);
  }
  resume();
  throw new Error('Сервер не остановился за 30 секунд');
}

function resume() {
  fs.rmSync(env.PATHS.pause, { force: true });
}

/** Wait until the server answers, and is the expected version if one is given. */
async function waitHealthy({ version, seconds = 90 } = {}) {
  const { port } = env.settings();
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    const h = await health(port);
    if (h?.ok && (!version || h.version === version)) return h;
    await sleep(500);
  }
  return null;
}

/** Is the process that left the pause note still there? */
function pauseActive() {
  const note = env.readJson(env.PATHS.pause);
  if (!note) return null;
  try {
    process.kill(note.pid, 0);
    return note;
  } catch (err) {
    // EPERM: it exists but belongs to the administrator.
    return err.code === 'EPERM' ? note : null;
  }
}

module.exports = { health, pause, pauseActive, portOpen, resume, waitHealthy };
