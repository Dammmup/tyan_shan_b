/**
 * Replace the passwords and PINs that came with the demo data. They are printed
 * in the project's source, so on a working till they must not open anything.
 *
 *   npm run secure:accounts             # show whose they are, change nothing
 *   npm run secure:accounts -- --apply  # replace them and print the new ones
 */
import * as bcrypt from 'bcrypt';
import { randomInt } from 'crypto';
import mongoose from 'mongoose';
import { UserStatus } from './common/enums';
import { hasFlag, runScript } from './common/utils/script';
import { SessionSchema } from './modules/sessions/session.schema';
import { UserSchema } from './modules/users/user.schema';

const DEMO_PASSWORDS = ['password123'];
const DEMO_PINS = ['1111', '2222', '3333', '4444', '0000', '1234'];

const matches = async (candidates: string[], hash?: string) => {
  for (const candidate of candidates) {
    if (hash && (await bcrypt.compare(candidate, hash))) return true;
  }
  return false;
};

const LETTERS = 'abcdefghkmnpqrstuvwxyz23456789';
const randomPassword = () =>
  Array.from({ length: 14 }, (_, i) =>
    i % 5 === 4 ? '-' : LETTERS[randomInt(LETTERS.length)],
  ).join('');

runScript(async () => {
  const User = mongoose.model('User', UserSchema);
  const Session = mongoose.model('Session', SessionSchema);
  const apply = hasFlag('apply');
  const users = await User.find({ status: UserStatus.ACTIVE })
    .select('+pinHash')
    .exec();

  let found = 0;
  for (const user of users) {
    const password = await matches(DEMO_PASSWORDS, user.passwordHash);
    const pin = await matches(DEMO_PINS, user.pinHash);
    if (!password && !pin) continue;
    found += 1;
    const what = [password && 'пароль', pin && 'PIN']
      .filter(Boolean)
      .join(' и ');
    if (!apply) {
      console.log(`${user.name} (${user.email}): ${what} из демо-данных`);
      continue;
    }
    const lines = [`${user.name} (${user.email})`];
    if (password) {
      const next = randomPassword();
      user.passwordHash = await bcrypt.hash(next, 10);
      lines.push(`  новый пароль: ${next}`);
    }
    if (pin) {
      user.pinHash = undefined;
      lines.push('  PIN удалён, задайте новый в разделе «Сотрудники»');
    }
    user.refreshTokens = [];
    user.tokenVersion = (user.tokenVersion ?? 0) + 1;
    await user.save();
    await Session.deleteMany({ userId: user._id });
    console.log(lines.join('\n'));
  }

  if (!found) console.log('Паролей и PIN из демо-данных нет.');
  else if (apply)
    console.log('\nЗапишите новые пароли: больше они не покажутся.');
  else console.log('\nЧтобы заменить их, запустите с флагом --apply.');
});
