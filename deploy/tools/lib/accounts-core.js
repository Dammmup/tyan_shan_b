'use strict';
/**
 * Accounts: the first owner of an empty system, and replacing the sign-ins
 * that come with the demo data (src/seed.ts), which are for trying things out.
 *
 * Uses the server's own models, so new fields get their usual defaults.
 */
const { randomBytes, randomInt } = require('node:crypto');
const path = require('node:path');
const env = require('./env');
const ui = require('./ui');

const bcrypt = env.serverRequire('bcrypt');
const DEMO_PASSWORD = 'password123';
const DEMO_PINS = ['1111', '2222', '3333', '4444', '0000', '1234'];
const MIN_PASSWORD = 10;

function model(connection, name, file) {
  const dist = path.join(env.serverDir(), 'dist');
  const schema = require(path.join(dist, 'modules', file))[`${name}Schema`];
  return connection.model(name, schema);
}

async function withModels(fn) {
  const mongoose = env.serverRequire('mongoose');
  const connection = await mongoose
    .createConnection(env.appUri(), { serverSelectionTimeoutMS: 15_000 })
    .asPromise();
  try {
    return await fn({
      connection,
      Organization: model(
        connection,
        'Organization',
        'organizations/organization.schema.js',
      ),
      Restaurant: model(
        connection,
        'Restaurant',
        'restaurants/restaurant.schema.js',
      ),
      Role: model(connection, 'Role', 'roles/role.schema.js'),
      User: model(connection, 'User', 'users/user.schema.js'),
      AgentToken: model(
        connection,
        'PrinterAgentToken',
        'printers/printer.schemas.js',
      ),
    });
  } finally {
    await connection.close();
  }
}

function weakness(password) {
  if ([...password].length < MIN_PASSWORD)
    return `нужно не меньше ${MIN_PASSWORD} символов`;
  if (Buffer.byteLength(password) > 72)
    return 'слишком длинный, уложитесь в 72 символа';
  if (
    password.toLowerCase().includes('password') ||
    /^(.)\1+$/.test(password) ||
    /^\d+$/.test(password)
  ) {
    return 'его легко подобрать, добавьте буквы и цифры';
  }
  return null;
}

async function askPassword(question) {
  for (;;) {
    const first = await ui.ask(question, { secret: true });
    const bad = weakness(first);
    if (bad) {
      ui.warn(`Пароль не подходит: ${bad}`);
      continue;
    }
    if ((await ui.ask('Повторите пароль:', { secret: true })) === first)
      return first;
    ui.warn('Пароли не совпали, введите ещё раз');
  }
}

async function askFilled(
  question,
  test = (v) => v.length > 0,
  hint = 'Поле нельзя оставить пустым',
) {
  for (;;) {
    const value = await ui.ask(question);
    if (test(value)) return value;
    ui.warn(hint);
  }
}

const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

async function createOwner() {
  const { ROLE_PERMISSIONS } = require(
    path.join(env.serverDir(), 'dist', 'common', 'role-permissions.js'),
  );
  await withModels(
    async ({ Organization, Restaurant, Role, User, AgentToken }) => {
      if (await Organization.countDocuments()) {
        throw new Error(
          'В базе уже есть данные кафе, создавать владельца заново не нужно',
        );
      }
      ui.say('\nСоздаём кафе и вход владельца.');
      const cafe = await askFilled('Название кафе:');
      const name = await askFilled('Имя владельца:');
      const email = (
        await askFilled(
          'Почта для входа:',
          isEmail,
          'Это не похоже на адрес почты',
        )
      ).toLowerCase();
      const password = await askPassword(
        `Пароль (не меньше ${MIN_PASSWORD} символов):`,
      );

      const org = await Organization.create({ name: cafe, isActive: true });
      const restaurant = await Restaurant.create({
        name: cafe,
        organizationId: org._id,
        isActive: true,
        timezone: 'Asia/Almaty',
      });
      const roles = {};
      for (const [role, permissions] of Object.entries(ROLE_PERMISSIONS)) {
        roles[role] = await Role.create({
          name: role,
          permissions,
          organizationId: org._id,
          isSystem: true,
        });
      }
      await User.create({
        email,
        name,
        passwordHash: await bcrypt.hash(password, 10),
        roleId: roles.OWNER._id,
        organizationId: org._id,
        restaurantId: restaurant._id,
        refreshTokens: [],
      });
      await AgentToken.create({
        organizationId: org._id,
        restaurantId: restaurant._id,
        token: randomBytes(32).toString('hex'),
        deviceName: 'cafe-computer',
        isActive: true,
      });
      ui.ok(`Кафе «${cafe}» создано. Вход владельца: ${email}`);
    },
  );
}

/** Active accounts that still have the password or PIN of the demo data. */
async function demoAccounts({ User, Role }) {
  const roles = new Map(
    (await Role.find().lean()).map((r) => [String(r._id), r.name]),
  );
  const users = await User.find({ status: 'ACTIVE' })
    .select('+pinHash +passwordHash')
    .lean();
  const out = [];
  for (const u of users) {
    const password =
      Boolean(u.passwordHash) &&
      (await bcrypt.compare(DEMO_PASSWORD, u.passwordHash));
    let pin = null;
    if (u.pinHash) {
      for (const p of DEMO_PINS)
        if (await bcrypt.compare(p, u.pinHash)) pin = p;
    }
    if (password || pin)
      out.push({
        id: u._id,
        name: u.name,
        email: u.email,
        role: roles.get(String(u.roleId)),
        password,
        pin,
      });
  }
  return out;
}

/** Set a new password and sign the account out on every device. */
async function setPassword({ User, connection }, id, password) {
  const change = {
    $set: { passwordHash: await bcrypt.hash(password, 10), refreshTokens: [] },
  };
  if (User.schema.path('tokenVersion')) change.$inc = { tokenVersion: 1 };
  await User.updateOne({ _id: id }, change);
  await connection.collection('auth_sessions').deleteMany({ userId: id });
}

/** 1111, 1234, 9876: the same rule as in users.service.ts. */
const isObviousPin = (pin) => {
  const steps = [...pin].slice(1).map((d, i) => Number(d) - Number(pin[i]));
  return [0, 1, -1].some((step) => steps.every((s) => s === step));
};

/** A new random PIN that nobody else has; only its hash is stored. */
async function replacePin({ User, connection }, account) {
  const length = ['OWNER', 'ADMIN', 'MANAGER'].includes(account.role) ? 6 : 4;
  const others = await User.find({ _id: { $ne: account.id }, status: 'ACTIVE' })
    .select('+pinHash')
    .lean();
  const taken = async (pin) => {
    for (const u of others)
      if (u.pinHash && (await bcrypt.compare(pin, u.pinHash))) return true;
    return false;
  };
  let pin;
  do pin = String(randomInt(10 ** length)).padStart(length, '0');
  while (isObviousPin(pin) || (await taken(pin)));
  await User.updateOne(
    { _id: account.id },
    {
      $set: { pinHash: await bcrypt.hash(pin, 10), refreshTokens: [] },
      $inc: { tokenVersion: 1 },
    },
  );
  await connection.collection('auth_sessions').deleteMany({
    userId: account.id,
  });
  return pin;
}

/** Replace demo passwords, asking for new ones where people need them. */
async function closeDemoAccounts() {
  await withModels(async (models) => {
    const found = await demoAccounts(models);
    if (!found.length) {
      ui.ok('Паролей из демо-данных в базе нет');
      return;
    }
    ui.warn(
      'У этих входов пароли или PIN из демо-данных, для работы их нужно сменить:',
    );
    for (const a of found) ui.say(`         ${a.name} (${a.email}), ${a.role}`);

    for (const a of found.filter((x) => x.password)) {
      if (['OWNER', 'ADMIN', 'MANAGER'].includes(a.role)) {
        ui.say(`\nНовый пароль для входа ${a.email}.`);
        await setPassword(models, a.id, await askPassword('Новый пароль:'));
      } else {
        // Staff sign in with a PIN, the password behind it is not used.
        await setPassword(models, a.id, randomBytes(24).toString('base64url'));
      }
    }
    ui.ok('Демо-пароли больше не действуют');

    const pins = found.filter((x) => x.pin);
    if (!pins.length) return;
    if (!(await ui.confirm('\nЗаменить демо-PIN новыми случайными?'))) {
      ui.warn(
        `Демо-PIN остались: ${pins.map((p) => `${p.name} (${p.pin})`).join(', ')}. Замените их до работы с гостями`,
      );
      return;
    }
    ui.ok('Запишите новые PIN, больше они не покажутся:');
    for (const p of pins)
      ui.say(`         ${p.name}: ${ui.bold(await replacePin(models, p))}`);
  });
}

/** Forgotten password of an owner or administrator. */
async function resetPassword() {
  await withModels(async (models) => {
    const { User, Role } = models;
    const roles = await Role.find({ name: { $in: ['OWNER', 'ADMIN'] } }).lean();
    const users = await User.find({
      roleId: { $in: roles.map((r) => r._id) },
      status: 'ACTIVE',
    }).lean();
    if (!users.length)
      throw new Error('В базе нет ни одного действующего владельца');
    users.forEach((u, i) => ui.say(`  ${i + 1}. ${u.name} (${u.email})`));
    const n = Number(
      await askFilled(
        'Номер:',
        (v) => Number(v) >= 1 && Number(v) <= users.length,
        'Введите номер из списка',
      ),
    );
    await setPassword(
      models,
      users[n - 1]._id,
      await askPassword('Новый пароль:'),
    );
    ui.ok(`Пароль для ${users[n - 1].email} изменён`);
  });
}

module.exports = {
  closeDemoAccounts,
  createOwner,
  demoAccounts,
  resetPassword,
  weakness,
  withModels,
};
