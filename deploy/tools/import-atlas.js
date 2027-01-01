'use strict';
/**
 * Move the cafe's data from Atlas to this computer.
 *
 * Atlas is only read, never changed, so this can be rehearsed on any day and
 * repeated after the cafe closes. Each run replaces the local database with
 * what is in Atlas at that moment, and refuses to do so silently once sales
 * have been made here.
 */
const fs = require('node:fs');
const path = require('node:path');
const { closeDemoAccounts } = require('./lib/accounts-core');
const { backupLocal, backupCloud } = require('./lib/backup-core');
const env = require('./lib/env');
const { migrate } = require('./lib/migrate');
const {
  collections,
  counts,
  dbInUri,
  dump,
  explain,
  fingerprints,
  maskUri,
  plainUri,
  total,
  withClient,
} = require('./lib/mongo');
const { clearData, isEmpty, replaceData } = require('./lib/replace-data');
const control = require('./lib/server-control');
const ui = require('./lib/ui');

const PHRASE = 'УДАЛИТЬ ПРОДАЖИ';
const NAMES = {
  orders: 'заказы',
  payments: 'оплаты',
  products: 'блюда',
  users: 'сотрудники',
  shifts: 'смены',
};

async function newest(db, name) {
  const [doc] = await db
    .collection(name)
    .find({}, { projection: { createdAt: 1 } })
    .sort({ createdAt: -1 })
    .limit(1)
    .toArray();
  return doc?.createdAt ?? null;
}

/** The database in the cluster that holds the cafe. */
async function findDatabase(client, wanted) {
  const isCafe = async (name) => {
    const names = await collections(client.db(name));
    return names.includes('organizations') && names.includes('users');
  };
  if (wanted && (await isCafe(wanted))) return wanted;
  const { databases } = await client
    .db('admin')
    .command({ listDatabases: 1, nameOnly: true });
  const found = [];
  for (const { name } of databases) {
    if (['admin', 'local', 'config', env.CLOUD_DB].includes(name)) continue;
    if (await isCafe(name)) found.push(name);
  }
  if (!found.length)
    throw new Error('В этом кластере Atlas нет базы «Тянь-Шань»');
  if (found.length === 1) return found[0];
  ui.say('\nВ Atlas несколько подходящих баз:');
  for (const [i, name] of found.entries()) {
    const c = await counts(client.db(name));
    ui.say(
      `  ${i + 1}. ${name}: заказов ${c.orders ?? 0}, последний ${ui.when(await newest(client.db(name), 'orders'))}`,
    );
  }
  const choice = found[Number(await ui.ask('Номер базы:')) - 1];
  if (!choice) throw new Error('Такого номера нет');
  return choice;
}

/** Sales made on this computer since the last move: the move would erase them. */
async function localSales() {
  const since = env.readJson(env.PATHS.importState)?.at;
  return withClient(env.appUri(), async (client) => {
    const filter = since ? { createdAt: { $gt: new Date(since) } } : {};
    const db = client.db(env.DB_NAME);
    return (
      (await db.collection('orders').countDocuments(filter)) +
      (await db.collection('payments').countDocuments(filter))
    );
  });
}

/** Restaurants whose receipts go to the real Webkassa. */
const LIVE = { 'fiscal.mode': /^webkassa$/i };

async function settleFiscal(trial) {
  await withClient(env.appUri(), async (client) => {
    const restaurants = client.db(env.DB_NAME).collection('restaurants');
    if (trial) {
      await restaurants.updateMany(LIVE, { $set: { 'fiscal.mode': 'mock' } });
      ui.ok('Это проба: чеки в Webkassa не отправляются');
      return;
    }
    // The cloud server could also take these from its own settings in Render.
    const empty = { $in: [null, ''] };
    const incomplete = await restaurants.countDocuments({
      ...LIVE,
      $or: [
        { 'fiscal.cashboxUniqueNumber': empty },
        { 'fiscal.login': empty, 'fiscal.apiKey': empty },
      ],
    });
    if (incomplete)
      ui.warn(
        'Данные Webkassa хранились не в базе. Впишите их на сайте: Настройки, Фискализация',
      );
  });
}

ui.main(async () => {
  ui.say('\nПеренос данных из Atlas. В самом Atlas ничего не меняется.');
  ui.say(
    'Строка подключения: сайт Atlas, ваш кластер, Connect, Drivers. Пароль в ней должен быть настоящий.',
  );
  const typed =
    process.env.TS_SOURCE_URI ||
    (await ui.ask('Строка подключения:', { secret: true }));
  if (!/^mongodb(\+srv)?:\/\//.test(typed))
    throw new Error('Строка должна начинаться с mongodb+srv:// или mongodb://');
  if (/<[^>]*password[^>]*>/i.test(typed))
    throw new Error(
      'В строке осталось <password>, замените его настоящим паролем',
    );

  const file = path.join(env.PATHS.tmp, `atlas-${Date.now()}.archive.gz`);
  fs.mkdirSync(env.PATHS.tmp, { recursive: true });
  let source;
  let dbName;
  let live = 0;
  let startedAt;
  let trial = false;
  try {
    source = await plainUri(typed);
    await withClient(source, async (client) => {
      dbName = await findDatabase(client, dbInUri(typed));
      const db = client.db(dbName);
      const c = await counts(db);
      ui.ok(`Нашёл базу «${dbName}», записей: ${total(c)}`);
      for (const [name, title] of Object.entries(NAMES))
        ui.say(`         ${title}: ${c[name] ?? 0}`);
      ui.say(
        `         последний заказ: ${ui.when(await newest(db, 'orders'))}`,
      );
      const openShifts = await db
        .collection('shifts')
        .countDocuments({ status: 'OPEN' });
      const openTables = await db
        .collection('tables')
        .countDocuments({ status: 'OCCUPIED' });
      if (openShifts)
        ui.warn(
          'В облаке не закрыта смена. Для окончательного переноса сначала закройте её',
        );
      if (openTables) ui.warn(`В облаке заняты столы: ${openTables}`);
      live = await db.collection('restaurants').countDocuments(LIVE);
    });

    const sales = await localSales();
    if (sales) {
      ui.warn(
        `На этом компьютере уже есть свои заказы и оплаты: ${sales}. Перенос их сотрёт.`,
      );
      if ((await ui.ask(`Чтобы продолжить, напишите ${PHRASE}:`)) !== PHRASE) {
        ui.say('Перенос отменён, ничего не изменилось.');
        return 0;
      }
    } else if (!(await ui.confirm('Перенести эти данные на компьютер?'))) {
      return 0;
    }

    // A rehearsal works on a copy of the real settings, and a test sale must
    // not become a real receipt.
    if (live) {
      ui.say(
        '\nВ кафе включена Webkassa. Если это проба, чеки с этого компьютера в неё не пойдут.',
      );
      trial = !(await ui.confirm('Это окончательный переезд?'));
    }

    ui.say('Скачиваю данные...');
    startedAt = new Date();
    await dump(source, dbName, file);
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw new Error(source ? explain(err) : err.message);
  }

  await control.pause('import');
  let safety = null;
  try {
    if (!(await isEmpty())) safety = await backupLocal('before-import');
    await replaceData(file, dbName);

    ui.say('Сверяю каждую запись с облаком...');
    const here = await withClient(env.appUri(), (c) =>
      fingerprints(c.db(env.DB_NAME)),
    );
    const there = await withClient(source, (c) => fingerprints(c.db(dbName)));
    const different = [
      ...new Set([...Object.keys(here), ...Object.keys(there)]),
    ].filter(
      (name) =>
        (here[name]?.hash ?? '') !== (there[name]?.hash ?? '') &&
        (here[name]?.n || there[name]?.n),
    );
    if (different.length) {
      const changed = await withClient(source, async (c) => {
        let n = 0;
        for (const name of different) {
          n += await c
            .db(dbName)
            .collection(name)
            .countDocuments({
              $or: [
                { updatedAt: { $gte: startedAt } },
                { createdAt: { $gte: startedAt } },
              ],
            });
        }
        return n;
      });
      if (!changed)
        throw new Error(`Данные не совпали с облаком: ${different.join(', ')}`);
      ui.warn(
        'Пока шёл перенос, в облаке продолжали работать. Для пробы это нормально, а для окончательного переноса остановите сервер в Render и повторите',
      );
    } else {
      ui.ok(
        `Совпали все записи: ${Object.values(here).reduce((s, c) => s + c.n, 0)}`,
      );
    }
    for (const about of await migrate()) ui.ok(`Данные обновлены: ${about}`);
    if (live) await settleFiscal(trial);

    // The server brings old data up to date while it starts, so a start that
    // works is part of the move.
    if (env.currentVersion()) {
      control.resume();
      ui.say('Запускаю сервер с новыми данными...');
      if (!(await control.waitHealthy({ seconds: 180 }))) {
        await control.pause('import-undo');
        throw new Error('Сервер не запустился с этими данными, журнал в logs');
      }
      ui.ok('Сервер работает с перенесёнными данными');
    }
    env.writeJson(env.PATHS.importState, {
      at: new Date().toISOString(),
      from: maskUri(typed),
      database: dbName,
      trial,
    });
  } catch (err) {
    if (safety) await replaceData(safety.file);
    else await clearData();
    throw new Error(
      `${err.message}. Перенос отменён, на компьютере всё как было до него`,
    );
  } finally {
    control.resume();
    fs.rmSync(file, { force: true });
  }

  await closeDemoAccounts();
  await backupLocal('after-import');
  ui.ok('Первая копия перенесённых данных сделана и проверена');

  const secrets = env.secrets();
  if (
    !secrets.cloudUri &&
    (await ui.confirm('\nХранить ежедневные копии в этом же Atlas?'))
  ) {
    env.writeJson(env.PATHS.secrets, { ...secrets, cloudUri: typed });
    try {
      await backupCloud();
      ui.ok('Копия отправлена в Atlas и проверена');
    } catch (err) {
      ui.warn(
        `Копия пока не отправлена: ${err.message}. Компьютер повторит сам каждые 15 минут`,
      );
    }
  }

  return 0;
});
