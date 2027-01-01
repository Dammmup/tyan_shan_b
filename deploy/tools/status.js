'use strict';
/** Is everything running? Exit code 0 when yes, 2 when something needs attention. */
const fs = require('node:fs');
const path = require('node:path');
const { demoAccounts, withModels } = require('./lib/accounts-core');
const env = require('./lib/env');
const { WHERE, liveRestaurants, unsentReceipts } = require('./lib/fiscal');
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

async function checkReceipts(db) {
  const live = await liveRestaurants(db);
  if (!live.length) {
    if (env.readJson(env.PATHS.importState)?.trial)
      attention(
        'Пробная установка: чеки в Webkassa не отправляются',
        'Для настоящей работы повторите перенос данных, пункт 6',
      );
    else attention('Webkassa не включена, чеки в ОФД не уходят', WHERE);
    return;
  }
  if (live.some((r) => r.incomplete))
    bad('Webkassa включена, но заполнены не все её данные', WHERE);
  else if (live.some((r) => r.test))
    attention('У Webkassa указан тестовый адрес, чеки ненастоящие', WHERE);

  const { refused, waiting } = await unsentReceipts(db, live);
  if (refused)
    bad(
      `Чеков с ошибкой: ${refused}`,
      'Причина написана в окне кассы, там же кнопка «Отправить сейчас»',
    );
  if (waiting)
    attention(
      `Чеков ждут отправки: ${waiting}`,
      'Они уйдут сами, когда появится интернет',
    );
  if (!refused && !waiting) ui.ok('Все чеки отправлены в Webkassa');
}

async function checkDatabase() {
  await withModels(async (models) => {
    const db = models.connection.db;
    await checkReceipts(db);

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
        'Смените в «Тянь-Шань управление», пункт 7',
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
