'use strict';
/** node accounts.js owner | demo | password */
const accounts = require('./lib/accounts-core');
const ui = require('./lib/ui');

const actions = {
  owner: accounts.createOwner,
  demo: accounts.closeDemoAccounts,
  password: accounts.resetPassword,
};

ui.main(async () => {
  const action = actions[process.argv[2]];
  if (!action) throw new Error('Не указано действие: owner, demo или password');
  await action();
});
