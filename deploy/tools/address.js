'use strict';
/**
 * Show the address for tablets. With --accept: take the current address of the
 * computer as the new one, after the router gave it another.
 */
const env = require('./lib/env');
const { interfaces, lanAddress, siteUrl } = require('./lib/net');
const ui = require('./lib/ui');

ui.main(async () => {
  const s = env.settings();
  const lan = await lanAddress();
  if (!lan) throw new Error('Компьютер не подключён к сети');
  const same =
    s.address === lan.address ||
    interfaces().some((i) => i.address === s.address);
  if (!same && process.argv[2] === '--accept') {
    env.writeJson(env.PATHS.settings, { ...s, address: lan.address });
    ui.ok(
      `Новый адрес записан: ${siteUrl(lan.address, s.port)}. Откройте его на каждом планшете`,
    );
    return 0;
  }
  const address = same && s.address ? s.address : lan.address;
  const card = interfaces().find((i) => i.address === address) ?? lan;
  ui.say(`\n  Адрес для планшетов: ${ui.bold(siteUrl(address, s.port))}`);
  ui.say(`  На этом компьютере:  ${siteUrl('localhost', s.port)}`);
  ui.say(
    `  Для роутера: закрепите адрес ${address} за MAC ${card.mac.toUpperCase()} («${card.name}»)`,
  );
  if (!same) {
    ui.warn(`Адрес изменился, был ${siteUrl(s.address, s.port)}`);
    return 2;
  }
  return 0;
});
