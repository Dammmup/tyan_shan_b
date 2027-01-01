'use strict';
/**
 * Prepare a fresh MongoDB: replica set of one (needed for transactions) and
 * separate users for the server, the backups and the administrator.
 * Safe to run again.
 */
const { setTimeout: sleep } = require('node:timers/promises');
const env = require('./lib/env');
const { withClient } = require('./lib/mongo');
const { portOpen } = require('./lib/server-control');
const ui = require('./lib/ui');

const { DB_NAME, CHECK_DB, REPLICA_SET } = env;

async function waitPrimary(client) {
  for (let i = 0; i < 120; i++) {
    const hello = await client.db('admin').command({ hello: 1 });
    if (hello.isWritablePrimary) return;
    await sleep(500);
  }
  throw new Error('База не перешла в рабочее состояние за минуту');
}

async function createFirstUser(port, password) {
  // Without users MongoDB lets a local connection do exactly this setup.
  const uri = `mongodb://127.0.0.1:${port}/?directConnection=true`;
  await withClient(uri, async (client) => {
    const admin = client.db('admin');
    try {
      await admin.command({
        replSetInitiate: {
          _id: REPLICA_SET,
          members: [{ _id: 0, host: `127.0.0.1:${port}` }],
        },
      });
    } catch (err) {
      if (err.codeName !== 'AlreadyInitialized') throw err;
    }
    await waitPrimary(client);
    await admin.command({
      createUser: 'tyanshan_admin',
      pwd: password,
      roles: ['root'],
    });
  });
}

async function upsertUser(admin, name, pwd, roles) {
  const { users } = await admin.command({ usersInfo: name });
  await admin.command({
    [users.length ? 'updateUser' : 'createUser']: name,
    pwd,
    roles,
  });
}

ui.main(async () => {
  const { dbPort } = env.settings();
  const secrets = env.secrets();
  const { dbAdminPassword } = env.readJson(env.PATHS.admin);

  for (let i = 0; !(await portOpen(dbPort)); i++) {
    if (i > 120)
      throw new Error('База не запустилась, подробности в logs\\mongod.log');
    await sleep(500);
  }

  try {
    await withClient(
      env.adminUri(),
      (c) => c.db('admin').command({ ping: 1 }),
      {
        serverSelectionTimeoutMS: 5000,
      },
    );
  } catch {
    await createFirstUser(dbPort, dbAdminPassword);
  }

  await withClient(env.adminUri(), async (client) => {
    const admin = client.db('admin');
    const { roles } = await admin.command({ rolesInfo: 'tyanshan_logs' });
    if (!roles.length) {
      await admin.command({
        createRole: 'tyanshan_logs',
        privileges: [{ resource: { cluster: true }, actions: ['logRotate'] }],
        roles: [],
      });
    }
    await upsertUser(admin, 'tyanshan_app', secrets.dbAppPassword, [
      { role: 'readWrite', db: DB_NAME },
    ]);
    await upsertUser(admin, 'tyanshan_backup', secrets.dbBackupPassword, [
      { role: 'read', db: DB_NAME },
      { role: 'readWrite', db: CHECK_DB },
      { role: 'dbAdmin', db: CHECK_DB },
      'tyanshan_logs',
    ]);
  });
  ui.ok('База данных готова');
});
