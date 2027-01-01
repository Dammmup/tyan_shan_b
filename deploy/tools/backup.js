'use strict';
/**
 * Make a copy now.
 *
 *   node backup.js            on the disk and, when set up, in the cloud
 *   node backup.js --local    on the disk only (host.js runs this)
 *   node backup.js --cloud    only send the newest copy to the cloud
 */
const { backupCloud, backupLocal } = require('./lib/backup-core');
const env = require('./lib/env');
const { total } = require('./lib/mongo');
const ui = require('./lib/ui');

const only = process.argv[2];

ui.main(async () => {
  if (only !== '--cloud') {
    const copy = await backupLocal(only === '--local' ? 'schedule' : 'manual');
    if (!copy) {
      ui.say('База пустая, копировать нечего');
      return 0;
    }
    ui.ok(
      `Копия на диске сделана и проверена: ${copy.name}, ${ui.megabytes(copy.size)}, записей ${total(copy.counts)}`,
    );
  }
  if (only !== '--local') {
    if (!env.secrets().cloudUri) {
      ui.warn('Копия в облаке не настроена');
      return 0;
    }
    const copy = await backupCloud();
    ui.ok(`Копия в облаке есть и проверена: ${copy.name}`);
  }
  return 0;
});
