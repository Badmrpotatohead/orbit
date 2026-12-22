#!/usr/bin/env node
'use strict';

const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { mkdirSync, readFileSync, rmSync } = require('node:fs');
const Module = require('node:module');
const { createRequire } = require('node:module');
const { join, relative, resolve } = require('node:path');
const { spawnSync } = require('../../src/managed-child-process.cjs');

const versionRoot = resolve(process.env.ORBIT_GATE_B3_VERSION_ROOT || '');
const appRoot = join(versionRoot, 'app');
const fixture = '/var/lib/orbit-node/.orbit/gate-b3-native-fixture';
const requireFromApp = createRequire(join(appRoot, 'package.json'));
const self = resolve(__filename);

function inside(parent, target) {
  const rel = relative(resolve(parent), resolve(target));
  return rel === '' || (rel && !rel.startsWith('..') && !resolve(rel).startsWith('..'));
}

function fresh(mode, env = {}) {
  const run = spawnSync(process.execPath, [self, mode], {
    env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (run.status !== 0) throw new Error(`${mode} failed: ${run.stderr || run.stdout}`);
  return JSON.parse(run.stdout);
}

if (process.argv[2] === 'sqlite-reopen') {
  const Database = requireFromApp('better-sqlite3');
  const db = new Database(process.env.ORBIT_GATE_B3_DB);
  const row = db.prepare('SELECT value FROM proof WHERE id = 1').get();
  db.close();
  process.stdout.write(JSON.stringify({ hash: createHash('sha256').update(row.value).digest('hex') }));
  process.exit(0);
}

async function main() {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Linux x64 required');
  if (process.versions.electron !== '33.4.11' || process.versions.node !== '20.18.3' || process.versions.modules !== '130') {
    throw new Error(`runtime mismatch: ${JSON.stringify(process.versions)}`);
  }
  if (!inside(versionRoot, process.execPath) || /^\/mnt\//.test(versionRoot)) throw new Error('runtime escaped installed version');
  rmSync(fixture, { recursive: true, force: true });
  mkdirSync(fixture, { recursive: true, mode: 0o700 });

  const loaded = [];
  const original = Module._extensions['.node'];
  Module._extensions['.node'] = function tracked(module, filename) {
    loaded.push(resolve(filename));
    return original(module, filename);
  };

  const Database = requireFromApp('better-sqlite3');
  const dbPath = join(fixture, 'proof.sqlite');
  const value = randomBytes(32).toString('base64url');
  const expected = createHash('sha256').update(value).digest('hex');
  let db = new Database(dbPath);
  db.exec('CREATE TABLE proof (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare('INSERT INTO proof VALUES (1, ?)').run(value);
  db.close();
  if (fresh('sqlite-reopen', { ORBIT_GATE_B3_DB: dbPath }).hash !== expected) throw new Error('SQLite reopen failed');

  const pty = requireFromApp('node-pty');
  const marker = `gate-b3-${randomUUID()}`;
  let output = '';
  const terminal = pty.spawn('/bin/sh', ['-c', `printf %s ${JSON.stringify(marker)}`], {
    cwd: fixture,
    env: { PATH: '/usr/bin:/bin' },
    cols: 80,
    rows: 24,
    name: 'xterm',
  });
  terminal.resize(100, 30);
  const exitCode = await new Promise((accept, reject) => {
    const timer = setTimeout(() => reject(new Error('node-pty timeout')), 5000);
    terminal.onData(chunk => { output += chunk; });
    terminal.onExit(event => { clearTimeout(timer); accept(event.exitCode); });
  });
  if (exitCode !== 0 || !output.includes(marker)) throw new Error('node-pty output/resize/exit failed');
  try {
    process.kill(terminal.pid, 0);
    throw new Error('node-pty child remains');
  } catch (error) {
    if (error.message === 'node-pty child remains') throw error;
  }

  const sharp = requireFromApp('sharp');
  const source = join(fixture, 'source.png');
  const resized = join(fixture, 'resized.webp');
  await sharp({ create: { width: 12, height: 8, channels: 4, background: '#1f3f7f' } }).png().toFile(source);
  const sourceMeta = await sharp(source).metadata();
  await sharp(source).resize(6, 4).webp({ lossless: true }).toFile(resized);
  const resizedMeta = await sharp(resized).metadata();
  if (sourceMeta.width !== 12 || sourceMeta.height !== 8
      || resizedMeta.width !== 6 || resizedMeta.height !== 4 || resizedMeta.format !== 'webp') {
    throw new Error('sharp create/metadata/resize/reopen failed');
  }

  Module._extensions['.node'] = original;
  const artifacts = [...new Set(loaded)].map(path => {
    if (!inside(versionRoot, path) || /^\/mnt\//.test(path)) throw new Error(`native artifact escaped installed version: ${path}`);
    const header = readFileSync(path).subarray(0, 20);
    if (header.subarray(0, 4).toString('hex') !== '7f454c46' || header[4] !== 2 || header[5] !== 1 || header.readUInt16LE(18) !== 62) {
      throw new Error(`native artifact is not Linux x86-64 ELF: ${path}`);
    }
    return { path: path.slice(versionRoot.length + 1), sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
  });
  for (const name of ['better_sqlite3', 'node-pty', 'sharp']) {
    if (!artifacts.some(item => item.path.includes(name))) throw new Error(`native load not observed: ${name}`);
  }
  rmSync(fixture, { recursive: true, force: true });
  process.stdout.write(`${JSON.stringify({
    status: 'pass',
    runtime: { electron: process.versions.electron, node: process.versions.node, abi: process.versions.modules, architecture: process.arch },
    betterSqlite3: { write: true, close: true, freshReopen: true, read: true },
    nodePty: { output: true, resize: true, exitCode, exactProcessCleanup: true },
    sharp: { create: true, metadata: true, resize: true, reopen: true },
    artifacts,
  })}\n`);
}

main().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
