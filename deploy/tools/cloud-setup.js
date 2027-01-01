'use strict';
/** Turn cloud copies on, change their address or turn them off. */
const { backupCloud, localCopies } = require('./lib/backup-core');
const cloud = require('./lib/cloud');
const env = require('./lib/env');
const { explain } = require('./lib/mongo');
const ui = require('./lib/ui');

ui.main(async () => {
  const secrets = env.secrets();
  ui.say(
    `\nКопии в облаке сейчас ${secrets.cloudUri ? 'включены' : 'выключены'}.`,
  );
  ui.say(
    'Они лежат в вашем Atlas в отдельной базе tyan_shan_backups, старые данные не меняются.',
  );
  const uri = await ui.ask(
    'Строка подключения Atlas (Enter: оставить как есть, «нет»: выключить):',
    { secret: true },
  );
  if (!uri) return 0;
  if (uri.toLowerCase() === 'нет') {
    env.writeJson(env.PATHS.secrets, { ...secrets, cloudUri: null });
    ui.warn('Копии в облаке выключены. Если сломается диск, продажи пропадут');
    return 0;
  }
  if (!/^mongodb(\+srv)?:\/\//.test(uri))
    throw new Error('Строка должна начинаться с mongodb+srv:// или mongodb://');
  try {
    await cloud.check(uri);
  } catch (err) {
    throw new Error(explain(err));
  }
  env.writeJson(env.PATHS.secrets, { ...env.secrets(), cloudUri: uri });
  ui.ok('Atlas доступен, копии в облаке включены');
  if (localCopies().length) {
    await backupCloud();
    ui.ok('Последняя копия отправлена и проверена');
  }
  return 0;
});
