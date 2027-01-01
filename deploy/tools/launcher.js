'use strict';
/**
 * The process that Windows starts. Copied to <root>/launcher.js once and then
 * left alone, so it holds nothing but this: keep the host of the current
 * version running.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = process.env.TS_ROOT || __dirname;
const log = (text) => {
  const line = `${new Date().toISOString()} ${text}\n`;
  try {
    fs.mkdirSync(path.join(ROOT, 'logs'), { recursive: true });
    fs.appendFileSync(path.join(ROOT, 'logs', 'launcher.log'), line);
  } catch {
    /* the disk may be full; running matters more than logging */
  }
};

let delay = 1000;
function run() {
  let version;
  try {
    version = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'app', 'current.json'), 'utf8'),
    ).version;
  } catch (err) {
    log(`no current version: ${err.message}`);
    setTimeout(run, 5000);
    return;
  }
  const started = Date.now();
  const host = spawn(
    process.execPath,
    [path.join(ROOT, 'app', version, 'tools', 'host.js')],
    {
      env: { ...process.env, TS_ROOT: ROOT },
      // The open channel tells the host when this process is gone.
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
    },
  );
  let stderr = '';
  host.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
  host.on('error', (err) => log(`host did not start: ${err.message}`));
  host.on('close', (code) => {
    if (Date.now() - started > 60_000) delay = 1000;
    if (stderr.trim()) log(stderr.trim());
    log(`host ${version} ended (${code}), next start in ${delay} ms`);
    setTimeout(run, delay);
    delay = Math.min(delay * 2, 15_000);
  });
}

log(`launcher started, Node.js ${process.version}`);
run();
