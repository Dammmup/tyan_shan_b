'use strict';
/**
 * The program that prints tickets (printer-agent).
 *
 *   node print-agent.js            show the address and key it needs
 *   node print-agent.js <folder>   start it together with the server
 */
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { withModels } = require('./lib/accounts-core');
const env = require('./lib/env');
const ui = require('./lib/ui');

/** The file that "npm start" would run. */
function entryOf(dir) {
  const pkg = env.readJson(path.join(dir, 'package.json'));
  if (!pkg) throw new Error(`В папке ${dir} нет package.json`);
  const start = /^node\s+([^\s&|]+)\s*$/.exec(pkg.scripts?.start ?? '');
  for (const candidate of [
    start?.[1],
    pkg.main,
    'dist/index.js',
    'dist/main.js',
    'index.js',
  ]) {
    if (!candidate) continue;
    for (const file of [candidate, `${candidate}.js`]) {
      const full = path.resolve(dir, file);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    }
  }
  throw new Error(
    'Не понял, каким файлом запускается printer-agent. Пришлите его папку в чат',
  );
}

ui.main(async () => {
  const s = env.settings();
  // Same computer, so this address works whatever the router does.
  const url = `http://127.0.0.1${s.port === 80 ? '' : `:${s.port}`}`;
  const token = await withModels(async ({ AgentToken, Restaurant }) => {
    const existing = await AgentToken.findOne({ isActive: true })
      .sort({ lastSeenAt: -1 })
      .lean();
    if (existing) return existing.token;
    const r = await Restaurant.findOne({ isActive: true }).lean();
    if (!r) throw new Error('В базе ещё нет кафе');
    const created = randomBytes(32).toString('hex');
    await AgentToken.create({
      organizationId: r.organizationId,
      restaurantId: r._id,
      token: created,
      deviceName: 'cafe-computer',
      isActive: true,
    });
    return created;
  });

  const dir = process.argv[2];
  if (!dir) {
    ui.say(`\n  Адрес сервера для printer-agent: ${ui.bold(url)}`);
    ui.say(`  Ключ: ${token}`);
    return 0;
  }
  const entry = entryOf(path.resolve(dir));
  env.writeJson(env.PATHS.printAgent, {
    enabled: true,
    cwd: path.resolve(dir),
    args: [entry],
    env: {},
  });
  ui.ok(
    `printer-agent запускается вместе с сервером: ${path.relative(dir, entry)}`,
  );
  ui.warn(`Проверьте в его файле .env адрес сервера: должен быть ${url}`);
  return 0;
});
