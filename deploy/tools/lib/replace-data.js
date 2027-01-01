'use strict';
/** Put an archive in place of the working database. The server must be stopped. */
const env = require('./env');
const { collections, restore, withClient } = require('./mongo');

async function isEmpty() {
  return withClient(
    env.appUri(),
    async (c) => (await collections(c.db(env.DB_NAME))).length === 0,
  );
}

const clearData = () =>
  withClient(env.adminUri(), (c) => c.db(env.DB_NAME).dropDatabase());

async function replaceData(file, fromDb = env.DB_NAME) {
  // Dropped as a whole: collections missing from the archive must not survive.
  await clearData();
  await restore(env.adminUri(), file, fromDb, env.DB_NAME);
}

module.exports = { clearData, isEmpty, replaceData };
