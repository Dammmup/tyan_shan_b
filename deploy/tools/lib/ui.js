'use strict';
/** Questions and messages in the console window the person is looking at. */
const readline = require('node:readline');

const color = (code) => (text) =>
  process.stdout.isTTY && !process.env.NO_COLOR
    ? `\x1b[${code}m${text}\x1b[0m`
    : text;
const red = color('91');
const green = color('92');
const yellow = color('93');
const bold = color('1');

const say = (text = '') => console.log(text);
const ok = (text) => console.log(`${green('  [OK] ')} ${text}`);
const warn = (text) => console.log(`${yellow('  [!]  ')} ${text}`);
const fail = (text) => console.log(`${red('  [НЕТ]')} ${text}`);

// Answers can also arrive through a pipe (that is how the tests answer).
let piped = null;
async function pipedLine() {
  if (!piped) {
    const rl = readline.createInterface({ input: process.stdin });
    piped = rl[Symbol.asyncIterator]();
  }
  const { value, done } = await piped.next();
  if (done) throw new Error('Ответ не получен, останавливаюсь');
  return value;
}

async function ask(question, { secret = false } = {}) {
  if (!process.stdin.isTTY) {
    process.stdout.write(`${question} `);
    const value = await pipedLine();
    process.stdout.write(secret ? '***\n' : `${value}\n`);
    return value.trim();
  }
  if (secret) return askSecret(question);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve, reject) => {
    rl.on('SIGINT', () => {
      rl.close();
      reject(new Error('Отменено'));
    });
    rl.question(`${question} `, (value) => {
      rl.close();
      resolve(value.trim());
    });
  });
}

/** Typed or pasted text shows as stars, so nobody reads it over a shoulder. */
function askSecret(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    let value = '';
    stdout.write(`${question} `);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    const finish = (fn, result) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      fn(result);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish(resolve, value.trim());
        if (ch === '\x03') return finish(reject, new Error('Отменено'));
        if (ch === '\b' || ch === '\x7f') {
          if (value) stdout.write('\b \b');
          value = [...value].slice(0, -1).join('');
        } else if (ch >= ' ') {
          value += ch;
          stdout.write('*');
        }
      }
    };
    stdin.on('data', onData);
  });
}

async function confirm(question) {
  for (;;) {
    const a = (await ask(`${question} (да/нет):`)).toLowerCase();
    if (['да', 'д', 'y', 'yes'].includes(a)) return true;
    if (['нет', 'н', 'n', 'no', ''].includes(a)) return false;
    say('Введите «да» или «нет».');
  }
}

/** Run a tool: print a readable error and set the exit code. */
function main(fn) {
  fn()
    .then((code) => {
      process.exit(typeof code === 'number' ? code : 0);
    })
    .catch((err) => {
      fail(err.message || String(err));
      if (process.env.TS_DEBUG) console.error(err);
      process.exit(1);
    });
}

const two = (n) => String(n).padStart(2, '0');
function when(value) {
  if (!value) return 'никогда';
  const d = new Date(value);
  return `${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
const megabytes = (bytes) =>
  bytes < 1024 * 1024
    ? `${Math.ceil(bytes / 1024)} КБ`
    : `${(bytes / 1024 / 1024).toFixed(1)} МБ`;

module.exports = {
  ask,
  bold,
  confirm,
  fail,
  green,
  main,
  megabytes,
  ok,
  red,
  say,
  two,
  warn,
  when,
  yellow,
};
