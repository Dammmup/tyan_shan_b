#!/usr/bin/env node
/**
 * Build the installation package for the cafe computer.
 *
 *   node deploy/build-package.mjs --site ../tyan_shan_f [--out dist-package]
 *
 * Needs both repositories with "npm ci" done in the frontend. Works on Windows,
 * Linux and macOS. The result is one zip with the installer and app.tar.gz.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { zip } from './lib/zip.mjs';

const deploy = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(deploy, '..');
const { values } = parseArgs({
  options: {
    site: { type: 'string', default: path.resolve(repo, '..', 'tyan_shan_f') },
    out: { type: 'string', default: path.join(repo, 'dist-package') },
  },
});
const site = path.resolve(values.site);
const out = path.resolve(values.out);

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (cmd, args, cwd, env = {}) => {
  console.log(`> ${[cmd, ...args].join(' ')}`);
  execFileSync(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: 'inherit',
    shell: cmd.endsWith('.cmd'),
  });
};
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const commit = (cwd) =>
  git(cwd, 'rev-parse', '--short=7', 'HEAD') +
  (git(cwd, 'status', '--porcelain') ? '+' : '');

if (!fs.existsSync(path.join(site, 'vite.config.ts'))) {
  throw new Error(`No frontend at ${site}, pass --site <folder>`);
}

const now = new Date();
const stamp = now
  .toISOString()
  .slice(0, 16)
  .replace(/[-:]/g, '')
  .replace('T', '-');
const version = `${stamp}-${commit(repo)}-${commit(site)}`.replace(/\+/g, 'x');
const stage = path.join(out, 'stage');
const app = path.join(stage, version);
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });

// --- server: compiled in a clean copy, so the working folder stays as it is
const server = path.join(app, 'server');
fs.mkdirSync(server);
for (const f of [
  'package.json',
  'package-lock.json',
  'nest-cli.json',
  'tsconfig.json',
  'tsconfig.build.json',
]) {
  fs.copyFileSync(path.join(repo, f), path.join(server, f));
}
fs.cpSync(path.join(repo, 'src'), path.join(server, 'src'), {
  recursive: true,
});
run(npm, ['ci', '--no-audit', '--no-fund'], server);
run(npm, ['run', 'build'], server);
run(npm, ['prune', '--omit=dev', '--no-audit', '--no-fund'], server);

// Commands that erase a working database never reach the cafe computer.
for (const f of ['seed', 'import-menu-pdf', 'update-centers', 'menu-curated']) {
  for (const ext of ['js', 'js.map', 'd.ts'])
    fs.rmSync(path.join(server, 'dist', `${f}.${ext}`), { force: true });
}
for (const f of [
  'src',
  'nest-cli.json',
  'tsconfig.json',
  'tsconfig.build.json',
  'node_modules/.cache',
  'node_modules/.bin',
]) {
  fs.rmSync(path.join(server, f), { recursive: true, force: true });
}
// Fewer and shorter files: no types, source maps, docs or other systems' builds.
const walk = (dir, visit) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (visit(full, e) === false) continue;
    if (e.isDirectory()) walk(full, visit);
  }
};
walk(server, (full, e) => {
  const junk = e.isDirectory()
    ? /[\\/]prebuilds[\\/](?!win32-x64|linux-x64)[^\\/]+$/.test(full)
    : /\.(map|d\.[cm]?ts|ts|md|markdown|tsbuildinfo)$/i.test(e.name) &&
      !/^licen[cs]e/i.test(e.name);
  if (!junk) return true;
  fs.rmSync(full, { recursive: true, force: true });
  return false;
});

// --- site: same address for the page, the API and the socket
const siteOut = path.join(app, 'site');
run(
  npm,
  [
    'run',
    'build',
    '--',
    '--mode',
    'cafe',
    '--outDir',
    siteOut,
    '--emptyOutDir',
  ],
  site,
);
let localhost = false;
walk(siteOut, (full, e) => {
  if (
    e.isFile() &&
    /\.(js|html)$/.test(e.name) &&
    fs.readFileSync(full, 'utf8').includes('localhost:3000')
  )
    localhost = true;
});
if (localhost)
  throw new Error(
    'The site still points to localhost:3000, check .env.cafe in the frontend',
  );

// --- tools
fs.cpSync(path.join(deploy, 'tools'), path.join(app, 'tools'), {
  recursive: true,
});
fs.copyFileSync(
  path.join(deploy, 'migrations.json'),
  path.join(app, 'migrations.json'),
);
for (const step of JSON.parse(
  fs.readFileSync(path.join(deploy, 'migrations.json'), 'utf8'),
)) {
  const missing = [step.script, ...(step.rerunWhenChanged ?? [])].filter(
    (f) => !fs.existsSync(path.join(server, 'dist', f)),
  );
  if (missing.includes(step.script)) {
    console.log(
      `migrations.json: "${step.id}" skipped, this version has no ${step.script}`,
    );
  } else if (missing.length) {
    throw new Error(`migrations.json: no dist/${missing[0]}`);
  }
}
fs.writeFileSync(
  path.join(app, 'version.json'),
  JSON.stringify(
    {
      version,
      backend: commit(repo),
      frontend: commit(site),
      builtAt: now.toISOString(),
    },
    null,
    2,
  ),
);

// Windows still limits a full path to 260 characters.
let longest = '';
walk(app, (full) => {
  const inside = path.relative(stage, full);
  if (inside.length > longest.length) longest = inside;
});
if (`C:\\TyanShan\\app\\${longest}`.length > 245)
  throw new Error(`Path too long for Windows: ${longest}`);

run('tar', ['-czf', path.join(out, 'app.tar.gz'), '-C', stage, version], repo);
fs.rmSync(stage, { recursive: true, force: true });

// --- the zip the person downloads
const files = [{ name: 'app.tar.gz', file: path.join(out, 'app.tar.gz') }];
for (const f of fs.readdirSync(path.join(deploy, 'windows'))) {
  if (f.startsWith('.')) continue;
  files.push({ name: f, file: path.join(deploy, 'windows', f) });
}
files.push({
  name: 'package-info.json',
  data: Buffer.from(
    JSON.stringify(
      {
        version,
        sha256: createHash('sha256')
          .update(fs.readFileSync(path.join(out, 'app.tar.gz')))
          .digest('hex'),
      },
      null,
      2,
    ),
  ),
});
const target = path.join(out, 'tyan-shan-cafe.zip');
zip(target, files, now);
fs.rmSync(path.join(out, 'app.tar.gz'));
console.log(
  `\n${target}  ${(fs.statSync(target).size / 1024 / 1024).toFixed(1)} MB, version ${version}`,
);
