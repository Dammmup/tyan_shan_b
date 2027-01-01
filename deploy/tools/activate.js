'use strict';
/**
 * Switch the cafe to the version these tools came with.
 *
 * With data already in the database: copy first, migrate, start, check, and
 * put everything back as it was if the new version does not start.
 *
 *   node activate.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { backupLocal } = require('./lib/backup-core');
const env = require('./lib/env');
const { migrate } = require('./lib/migrate');
const { isEmpty, replaceData } = require('./lib/replace-data');
const control = require('./lib/server-control');
const ui = require('./lib/ui');

const { PATHS } = env;
const KEEP_VERSIONS = 3;

/** Tabs that are still open ask for the old script names after an update. */
function keepOldAssets(fromVersion, toDir) {
  const from = path.join(PATHS.app, fromVersion, 'site', 'assets');
  const to = path.join(toDir, 'site', 'assets');
  if (!fs.existsSync(from) || !fs.existsSync(to)) return;
  for (const f of fs.readdirSync(from)) {
    const target = path.join(to, f);
    if (!fs.existsSync(target)) fs.copyFileSync(path.join(from, f), target);
  }
}

function removeOldVersions(keep) {
  const versions = fs
    .readdirSync(PATHS.app, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        fs.existsSync(path.join(PATHS.app, d.name, 'version.json')),
    )
    .map((d) => ({
      name: d.name,
      at: fs.statSync(path.join(PATHS.app, d.name)).mtimeMs,
    }))
    .sort((a, b) => b.at - a.at);
  for (const v of versions.slice(KEEP_VERSIONS)) {
    if (keep.includes(v.name)) continue;
    try {
      fs.rmSync(path.join(PATHS.app, v.name), { recursive: true, force: true });
    } catch {
      /* next time */
    }
  }
}

async function putBack(copy) {
  try {
    await replaceData(copy.file);
  } catch (err) {
    throw new Error(
      `Не удалось вернуть данные (${err.message}). Не открывайте смену. ` +
        `Запустите «Управление», пункт «Восстановить из копии», и выберите ${copy.name}`,
    );
  }
}

ui.main(async () => {
  const { version } = env.readJson(path.join(env.APP_DIR, 'version.json'));
  const before = env.currentVersion();
  const sameVersion = before?.version === version;

  await control.pause('update');
  let copy = null;
  try {
    if (!(await isEmpty())) {
      ui.say('Делаю копию базы перед обновлением...');
      copy = await backupLocal('before-update');
      ui.ok(`Копия сделана и проверена: ${copy.name}`);
      for (const about of await migrate()) ui.ok(`Данные обновлены: ${about}`);
    }
    if (before && !sameVersion) keepOldAssets(before.version, env.APP_DIR);
    fs.copyFileSync(path.join(__dirname, 'launcher.js'), env.at('launcher.js'));
    env.writeJson(PATHS.current, {
      version,
      previous: sameVersion
        ? (before.previous ?? null)
        : (before?.version ?? null),
      at: new Date().toISOString(),
    });
  } catch (err) {
    if (copy) await putBack(copy);
    control.resume();
    throw new Error(
      `${err.message}. Осталась прежняя версия, данные не изменились`,
    );
  }
  control.resume();

  // First installation: the scheduled task does not exist yet.
  if (!before) {
    ui.ok(`Версия ${version} установлена`);
    return 0;
  }

  if (
    await control.waitHealthy({
      version,
      seconds: Number(process.env.TS_HEALTH_SECONDS) || 120,
    })
  ) {
    ui.ok(`Работает версия ${version}`);
    removeOldVersions([version, before.version]);
    return 0;
  }
  if (sameVersion)
    throw new Error('Сервер не отвечает, подробности в logs\\server-*.log');

  ui.warn(`Версия ${version} не запустилась, возвращаю ${before.version}`);
  await control.pause('rollback');
  // The server may have changed the data itself while it was starting.
  if (copy) await putBack(copy);
  env.writeJson(PATHS.current, before);
  control.resume();
  const back = await control.waitHealthy({
    version: before.version,
    seconds: 120,
  });
  if (!back)
    throw new Error('Прежняя версия тоже не отвечает. Пришлите архив журналов');
  throw new Error(
    `Вернулась версия ${before.version}, данные как до обновления. Пришлите архив журналов`,
  );
});
