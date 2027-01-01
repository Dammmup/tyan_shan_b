'use strict';
/** Is everything running? Exit code 0 when yes, 2 when something needs attention. */
const fs = require('node:fs');
const path = require('node:path');
const { demoAccounts, withModels } = require('./lib/accounts-core');
const env = require('./lib/env');
const { interfaces, lanAddress, siteUrl } = require('./lib/net');
const { health, pauseActive, portOpen } = require('./lib/server-control');
const ui = require('./lib/ui');

const HOUR = 3600_000;
let problems = 0;
const bad = (text, hint) => {
  problems += 1;
  ui.fail(text);
  if (hint) ui.say(`         ${hint}`);
};
const attention = (text, hint) => {
  problems += 1;
  ui.warn(text);
  if (hint) ui.say(`         ${hint}`);
};
const age = (iso) => (iso ? Date.now() - new Date(iso).getTime() : Infinity);

async function checkDatabase() {
  await withModels(async (models) => {
    const db = models.connection.db;
    // Any state that is not one of the three finished ones is still owed.
    const owed = await db.collection('payments').countDocuments({
      fiscalStatus: { $exists: true, $nin: ['NONE', 'MOCK', 'SENT'] },
    });
    if (owed)
      attention(
        `Чеков не передано в Webkassa: ${owed}`,
        'Передайте их в окне кассы, когда есть интернет',
      );
    else ui.ok('Непереданных чеков нет');
    if (
      env.readJson(env.PATHS.importState)?.trial &&
      !(await db
        .collection('restaurants')
        .countDocuments({ 'fiscal.mode': /^webkassa$/i }))
    )
      attention(
        'Пробная установка: чеки в Webkassa не отправляются',
        'Для настоящей работы повторите перенос данных, пункт 6',
      );

    const agent = await models.AgentToken.findOne({ isActive: true })
      .sort({ lastSeenAt: -1 })
      .lean();
    const waiting = await db.collection('print_jobs').countDocuments({
      status: { $in: ['PENDING', 'FAILED'] },
      createdAt: { $gte: new Date(Date.now() - 12 * HOUR) },
    });
    if (waiting)
      attention(
        `Не напечатано талонов за 12 часов: ${waiting}`,
        'Проверьте принтер и printer-agent',
      );
    else
      ui.ok(
        `Все талоны напечатаны, printer-agent подключался: ${ui.when(agent?.lastSeenAt)}`,
      );

    const demo = await demoAccounts(models);
    const open = demo.filter((d) => d.password);
    if (open.length) {
      bad(
        `Входы с демо-паролем: ${open.map((d) => d.email).join(', ')}`,
        'Смените в «Тянь-Шань управление», пункт 7',
      );
    }
    const pins = demo.filter((d) => d.pin);
    if (pins.length) {
      attention(
        `PIN из демо-данных: ${pins.map((d) => `${d.name} (${d.pin})`).join(', ')}`,
        'Смените их в разделе «Сотрудники»',
      );
    }
  });
}

ui.main(async () => {
  const s = env.settings();
  const version = env.currentVersion()?.version;
  ui.say(
    `\nПроверка ${ui.when(new Date())}, версия ${version ?? 'не установлена'}\n`,
  );

  const h = await health(s.port);
  if (pauseActive()) ui.warn('Сервер остановлен на время обслуживания');
  else if (h?.ok) ui.ok('Сервер и сайт работают');
  else
    bad(
      'Сервер не отвечает',
      'Подождите минуту: он запускается сам. Не помогло: перезагрузите компьютер',
    );

  if (await portOpen(s.dbPort)) {
    ui.ok('База данных работает');
    await checkDatabase().catch((err) =>
      bad(`База не отвечает на запросы: ${err.message}`),
    );
  } else {
    bad(
      'База данных не запущена',
      'Перезагрузите компьютер. Не помогло: пришлите архив журналов',
    );
  }

  const lan = await lanAddress();
  if (!lan) bad('Компьютер не подключён к сети кафе');
  else if (interfaces().some((i) => i.address === s.address))
    ui.ok(`Адрес для планшетов: ${siteUrl(s.address, s.port)}`);
  else
    attention(
      `Адрес изменился: был ${siteUrl(s.address, s.port)}, стал ${siteUrl(lan.address, s.port)}`,
      'Закрепите старый адрес в роутере или откройте новый на планшетах',
    );

  const b = env.readJson(env.PATHS.backupState, {});
  if (age(b.local?.lastOkAt) < 26 * HOUR)
    ui.ok(`Копия на диске проверена: ${ui.when(b.local.lastOkAt)}`);
  else bad(`Копия на диске: ${ui.when(b.local?.lastOkAt)}`, b.local?.lastError);
  if (!env.secrets().cloudUri)
    attention(
      'Копия в облаке не настроена',
      'Если сломается диск, продажи пропадут',
    );
  else if (age(b.cloud?.lastOkAt) < 50 * HOUR)
    ui.ok(`Копия в облаке проверена: ${ui.when(b.cloud.lastOkAt)}`);
  else bad(`Копия в облаке: ${ui.when(b.cloud?.lastOkAt)}`, b.cloud?.lastError);
  if (s.backup.extraDir) {
    if (b.extra?.lastError)
      bad(
        `Вторая папка копий: ${ui.when(b.extra.lastOkAt)}`,
        b.extra.lastError,
      );
    else ui.ok(`Вторая папка копий: ${ui.when(b.extra?.lastOkAt)}`);
  }

  const disk = fs.statfsSync(env.ROOT);
  const free = (disk.bavail * disk.bsize) / 1024 ** 3;
  if (free < 5)
    bad(
      `Мало места на диске: ${free.toFixed(1)} ГБ`,
      'Освободите место, иначе касса остановится',
    );
  else ui.ok(`Свободно на диске: ${free.toFixed(0)} ГБ`);

  ui.say(
    problems
      ? `\nТребует внимания: ${problems}. Журналы: ${path.join(env.ROOT, 'logs')}`
      : '\nВсё работает.',
  );
  return problems ? 2 : 0;
});
