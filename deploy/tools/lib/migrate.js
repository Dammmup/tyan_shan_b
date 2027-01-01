'use strict';
/**
 * Bring the data up to the code: runs the scripts from migrations.json, in
 * order, each one once. A listed script that this version does not have is
 * skipped: later versions bring old data up to date themselves when they start. What has run is remembered inside the database itself,
 * so restoring an old copy or moving data from the cloud runs them again.
 */
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const env = require('./env');
const { withClient } = require('./mongo');

const DONE = 'deploy_migrations';

function fingerprint(dist, step) {
  const hash = createHash('sha256');
  for (const f of step.rerunWhenChanged ?? []) {
    hash.update(fs.readFileSync(path.join(dist, f)));
  }
  return step.rerunWhenChanged ? hash.digest('hex') : 'once';
}

function runScript(dist, step, uri) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(dist, step.script), ...(step.args ?? [])],
      {
        // An empty working folder, so no stray .env is picked up.
        cwd: env.PATHS.tmp,
        env: { ...process.env, NO_COLOR: '1', MONGODB_URI: uri },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (code) => {
      fs.appendFileSync(
        path.join(env.PATHS.logs, 'migrations.log'),
        `\n=== ${new Date().toISOString()} ${step.id} (${code})\n${out}`,
      );
      if (code === 0) resolve(out);
      else
        reject(
          new Error(
            `Шаг «${step.about}» не выполнен, подробности в logs\\migrations.log`,
          ),
        );
    });
  });
}

/** Steps that still have to run for the given version of the app. */
async function pending(appDir = env.APP_DIR, uri = env.appUri()) {
  const dist = path.join(env.serverDir(appDir), 'dist');
  const steps =
    env.readJson(path.join(appDir, 'migrations.json'), null) ??
    env.readJson(path.join(appDir, 'deploy', 'migrations.json'), []);
  return withClient(uri, async (client) => {
    const db = client.db(env.DB_NAME);
    // Nothing to migrate before the first restaurant exists.
    if (!(await db.collection('organizations').countDocuments())) return [];
    const done = new Map(
      (await db.collection(DONE).find().toArray()).map((d) => [
        d._id,
        d.fingerprint,
      ]),
    );
    return steps
      .filter((step) => fs.existsSync(path.join(dist, step.script)))
      .map((step) => ({ ...step, dist, fingerprint: fingerprint(dist, step) }))
      .filter((step) => done.get(step.id) !== step.fingerprint);
  });
}

/** @returns {Promise<string[]>} what was done, in words */
async function migrate(appDir = env.APP_DIR) {
  const uri = env.appUri();
  const steps = await pending(appDir, uri);
  fs.mkdirSync(env.PATHS.tmp, { recursive: true });
  for (const step of steps) {
    await runScript(step.dist, step, uri);
    await withClient(uri, (client) =>
      client
        .db(env.DB_NAME)
        .collection(DONE)
        .updateOne(
          { _id: step.id },
          { $set: { fingerprint: step.fingerprint, at: new Date() } },
          { upsert: true },
        ),
    );
  }
  return steps.map((s) => s.about);
}

module.exports = { migrate, pending };
