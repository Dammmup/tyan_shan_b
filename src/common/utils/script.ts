import { existsSync, readFileSync } from 'fs';
import mongoose from 'mongoose';
import { resolve } from 'path';
import { preferPublicDns } from './mongo-dns';

/** Values from `.env`, without overriding what is already set. */
function loadEnv(): void {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([\w.]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    process.env[key] ??= raw.replace(/^(["'])(.*)\1$/, '$2');
  }
}

/** Where the script is about to work, without the password. */
function describe(uri: string): string {
  const { hostname, pathname } = new URL(uri);
  return `${hostname}${pathname}`;
}

/**
 * `npm run x -- --flag`; Windows PowerShell sometimes eats the first `--`, so
 * an environment variable of the same name works as well: FLAG=1.
 */
export function hasFlag(name: string): boolean {
  const variable = name.toUpperCase().replace(/-/g, '_');
  return process.argv.includes(`--${name}`) || process.env[variable] === '1';
}

/** Connect, run, disconnect; a failure ends the process with an error code. */
export function runScript(work: (db: mongoose.Connection) => Promise<void>) {
  loadEnv();
  preferPublicDns();
  const main = async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('Не задан MONGODB_URI (файл .env)');
    console.log(`База: ${describe(uri)}\n`);
    await mongoose.connect(uri);
    await work(mongoose.connection);
  };
  main()
    .catch((e: unknown) => {
      console.error(`\nОшибка: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    })
    .finally(() => void mongoose.disconnect());
}
