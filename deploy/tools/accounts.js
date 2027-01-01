'use strict';
/** node accounts.js owner | demo | password | has-data (exit code 3: the base is empty) */
const accounts = require('./lib/accounts-core');
const ui = require('./lib/ui');

const actions = {
  owner: accounts.createOwner,
  demo: accounts.closeDemoAccounts,
  password: accounts.resetPassword,
  'has-data': async () =>
    accounts.withModels(async ({ Organization }) =>
      (await Organization.countDocuments()) ? 0 : 3,
    ),
};

ui.main(async () => {
  const action = actions[process.argv[2]];
  if (!action) throw new Error('Не указано действие: owner, demo или password');
  return action();
});
