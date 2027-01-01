'use strict';
/**
 * First step of the installation: settings, generated passwords, database
 * config. Safe to run again: what already exists is kept.
 *
 *   node setup.js --mongo-bin <dir> --tools-bin <dir> [--port 80] [--db-port 27117]
 */
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { parseArgs } = require('node:util');
const env = require('./lib/env');
const net = require('./lib/net');
const ui = require('./lib/ui');

const secret = (bytes = 32) => randomBytes(bytes).toString('hex');
const yamlPath = (p) => `'${p.replace(/'/g, "''")}'`;

ui.main(async () => {
  const { values } = parseArgs({
    options: {
      'mongo-bin': { type: 'string' },
      'tools-bin': { type: 'string' },
      port: { type: 'string' },
      'db-port': { type: 'string' },
    },
  });

  const { PATHS } = env;
  for (const dir of [
    PATHS.config,
    PATHS.db,
    PATHS.backups,
    PATHS.state,
    PATHS.tmp,
    PATHS.logs,
    PATHS.app,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const old = env.readJson(PATHS.settings);
  const settings = {
    port: 80,
    dbPort: 27117,
    address: null,
    backup: { everyHours: 4, keepDays: 30, cloudKeepDays: 14, extraDir: null },
    installedAt: new Date().toISOString(),
    ...old,
  };
  if (!old) {
    const wanted = Number(values.port) || null;
    settings.port = await net.firstFree(
      wanted ? [wanted] : [80, 8080, 8081, 8090, 3080],
    );
    settings.dbPort = await net.firstFree(
      values['db-port'] ? [Number(values['db-port'])] : [27117, 27118, 27119],
      '127.0.0.1',
    );
  }
  if (!settings.address)
    settings.address = (await net.lanAddress())?.address ?? null;
  if (values['mongo-bin']) settings.mongoBin = values['mongo-bin'];
  if (values['tools-bin']) settings.toolsBin = values['tools-bin'];
  env.writeJson(PATHS.settings, settings);

  if (!fs.existsSync(PATHS.secrets)) {
    env.writeJson(PATHS.secrets, {
      dbAppPassword: secret(),
      dbBackupPassword: secret(),
      jwtAccessSecret: secret(48),
      jwtRefreshSecret: secret(48),
      cloudUri: null,
    });
  }
  if (!fs.existsSync(PATHS.admin))
    env.writeJson(PATHS.admin, { dbAdminPassword: secret() });
  if (!fs.existsSync(PATHS.keyFile)) {
    fs.writeFileSync(PATHS.keyFile, randomBytes(512).toString('base64'), {
      mode: 0o400,
    });
  }

  // A till needs far less than MongoDB's default of half the memory.
  const cacheGb = os.totalmem() > 12 * 1024 ** 3 ? 2 : 1;
  fs.writeFileSync(
    PATHS.mongodCfg,
    [
      '# Создано установщиком «Тянь-Шань». Правки пропадут при обновлении.',
      'storage:',
      `  dbPath: ${yamlPath(PATHS.db)}`,
      '  wiredTiger:',
      '    engineConfig:',
      `      cacheSizeGB: ${cacheGb}`,
      'systemLog:',
      '  destination: file',
      `  path: ${yamlPath(env.at('logs', 'mongod.log'))}`,
      '  logAppend: false',
      'net:',
      `  port: ${settings.dbPort}`,
      '  bindIp: 127.0.0.1',
      'security:',
      '  authorization: enabled',
      `  keyFile: ${yamlPath(PATHS.keyFile)}`,
      'replication:',
      `  replSetName: ${env.REPLICA_SET}`,
      '  oplogSizeMB: 1024',
      '',
    ].join('\n'),
  );

  ui.ok(
    `Настройки готовы: сайт на порту ${settings.port}, база на порту ${settings.dbPort}`,
  );
});
