'use strict';
/** Put the database back from a copy on the disk or in the cloud. */
const fs = require('node:fs');
const path = require('node:path');
const { backupLocal, localCopies } = require('./lib/backup-core');
const cloud = require('./lib/cloud');
const env = require('./lib/env');
const { migrate } = require('./lib/migrate');
const { explain, sha256File } = require('./lib/mongo');
const { isEmpty, replaceData } = require('./lib/replace-data');
const control = require('./lib/server-control');
const ui = require('./lib/ui');

const SHOW = 20;
const REASONS = {
  schedule: 'по расписанию',
  manual: 'вручную',
  'before-update': 'перед обновлением',
  'before-restore': 'перед восстановлением',
  'before-import': 'перед переносом',
  'after-import': 'после переноса',
};

ui.main(async () => {
  let copies = localCopies().map((c) => ({ ...c, where: 'диск' }));
  const { cloudUri } = env.secrets();
  if (cloudUri) {
    try {
      const onDisk = new Set(copies.map((c) => c.name));
      const remote = await cloud.listCopies(cloudUri);
      copies.push(
        ...remote
          .filter((c) => !onDisk.has(c.name))
          .map((c) => ({ ...c, where: 'облако' })),
      );
    } catch (err) {
      ui.warn(`Облачные копии сейчас недоступны: ${explain(err)}`);
    }
  }
  copies = copies.sort((a, b) => new Date(b.at) - new Date(a.at));
  if (!copies.length) throw new Error('Копий пока нет');

  ui.say('\nКопии, сначала новые:');
  copies.slice(0, SHOW).forEach((c, i) => {
    const note = REASONS[c.reason] ? `, ${REASONS[c.reason]}` : '';
    ui.say(
      `  ${String(i + 1).padStart(2)}. ${ui.when(c.at)}  заказов: ${c.counts?.orders ?? 0}, ${ui.megabytes(c.size)}, ${c.where}${note}`,
    );
  });
  if (copies.length > SHOW)
    ui.say(`  Более старые копии лежат в ${env.PATHS.backups}`);

  const n = Number(await ui.ask('Номер копии (Enter, чтобы выйти):'));
  if (!n) return 0;
  const copy = copies[n - 1];
  if (!copy) throw new Error('Такого номера нет');

  ui.warn(`Всё, что внесено после ${ui.when(copy.at)}, пропадёт из программы.`);
  if (!(await ui.confirm('Восстановить эту копию?'))) return 0;

  let { file } = copy;
  if (copy.where === 'облако') {
    fs.mkdirSync(env.PATHS.tmp, { recursive: true });
    file = path.join(env.PATHS.tmp, copy.name);
    await cloud.download(cloudUri, copy, file);
  }
  if ((await sha256File(file)) !== copy.sha256)
    throw new Error('Файл копии повреждён, выберите другую');

  await control.pause('restore');
  try {
    let safety = null;
    if (!(await isEmpty())) {
      safety = await backupLocal('before-restore');
      ui.ok(`Нынешнее состояние сохранено: ${safety.name}`);
    }
    try {
      await replaceData(file);
      for (const about of await migrate()) ui.ok(`Данные обновлены: ${about}`);
    } catch (err) {
      if (safety) await replaceData(safety.file);
      throw new Error(`${err.message}. Возвращено прежнее состояние`);
    }
  } finally {
    control.resume();
    if (copy.where === 'облако') fs.rmSync(file, { force: true });
  }
  ui.ok(`База восстановлена на ${ui.when(copy.at)}`);

  if (!env.currentVersion()) return 0;
  if (!(await control.waitHealthy({ seconds: 180 }))) {
    throw new Error(
      'Сервер не отвечает с этими данными. Вернуть как было: этот же пункт, копия «перед восстановлением»',
    );
  }
  ui.ok('Сервер работает. Сотрудникам нужно войти заново');
  return 0;
});
