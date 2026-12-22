#!/usr/bin/env node
'use strict';

const { execFileSync, spawnSync } = require('../../src/managed-child-process.cjs');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { existsSync, mkdirSync, rmSync } = require('node:fs');
const Module = require('node:module');
const { join, relative, resolve } = require('node:path');

const work = resolve(process.cwd());
const fixture = join(work, '.gate-b1-fixture');
const electron = process.execPath;
const self = resolve(__filename);

function inside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (rel && !rel.startsWith('..') && !resolve(rel).startsWith('..'));
}

function rejectInterop(target) {
  const value = String(target).replaceAll('\\', '/');
  if (/^\/mnt\/[a-z](?:\/|$)/i.test(value) || value.startsWith('//') || /\/(?:Windows|Program Files)\//i.test(value)) {
    throw new Error(`Windows/interop path rejected: ${value}`);
  }
  return value;
}

function fresh(mode, env = {}, input = undefined) {
  const run = spawnSync(electron, [self, mode], {
    cwd: work,
    env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
    encoding: 'utf8',
    input,
    timeout: 15_000,
  });
  if (run.status !== 0) throw new Error(`${mode} failed: ${run.stderr || run.stdout}`);
  return JSON.parse(run.stdout);
}

if (process.argv[2] === 'sqlite-reopen') {
  const Database = require('better-sqlite3');
  const db = new Database(process.env.ORBIT_GATE_B1_DB);
  const row = db.prepare('SELECT value FROM proof WHERE id = 1').get();
  db.close();
  process.stdout.write(JSON.stringify({ valueHash: createHash('sha256').update(row.value).digest('hex') }));
  process.exit(0);
}

if (process.argv[2] === 'keytar-get') {
  const keytar = require('keytar');
  keytar.getPassword(process.env.ORBIT_GATE_B1_SERVICE, process.env.ORBIT_GATE_B1_ACCOUNT)
    .then((value) => process.stdout.write(JSON.stringify({
      present: value !== null,
      valueHash: value === null ? null : createHash('sha256').update(value).digest('hex'),
    })))
    .catch((error) => { process.stderr.write(error.message); process.exitCode = 1; });
  return;
}

if (process.argv[2] === 'keytar-set') {
  let secret = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { secret += chunk; });
  process.stdin.on('end', async () => {
    try {
      const keytar = require('keytar');
      await keytar.setPassword(process.env.ORBIT_GATE_B1_SERVICE, process.env.ORBIT_GATE_B1_ACCOUNT, secret);
      const read = await keytar.getPassword(process.env.ORBIT_GATE_B1_SERVICE, process.env.ORBIT_GATE_B1_ACCOUNT);
      process.stdout.write(JSON.stringify({
        set: true,
        sameProcessHash: createHash('sha256').update(read).digest('hex'),
      }));
    } catch (error) {
      process.stderr.write(error.message);
      process.exitCode = 1;
    }
  });
  return;
}

if (process.argv[2] === 'keytar-delete') {
  const keytar = require('keytar');
  keytar.deletePassword(process.env.ORBIT_GATE_B1_SERVICE, process.env.ORBIT_GATE_B1_ACCOUNT)
    .then((deleted) => process.stdout.write(JSON.stringify({ deleted })))
    .catch((error) => { process.stderr.write(error.message); process.exitCode = 1; });
  return;
}

async function main() {
  if (process.platform !== 'linux') throw new Error(`Linux required; got ${process.platform}`);
  if (process.versions.electron !== '33.4.11' || process.versions.modules !== '130') {
    throw new Error(`Electron 33.4.11 ABI 130 required; got ${JSON.stringify(process.versions)}`);
  }
  rejectInterop(work);
  rejectInterop(electron);
  if (!inside(work, electron)) throw new Error(`Electron escaped isolated worktree: ${electron}`);
  rmSync(fixture, { recursive: true, force: true });
  mkdirSync(fixture, { recursive: true });

  const nativeLoads = [];
  const original = Module._extensions['.node'];
  Module._extensions['.node'] = function tracked(module, filename) {
    nativeLoads.push(resolve(filename));
    return original(module, filename);
  };

  const evidence = {
    runtime: { electron: process.versions.electron, node: process.versions.node, modules: process.versions.modules, napi: process.versions.napi, execPath: electron },
    dependencies: {},
    secureStore: { imported: false, set: false, sameProcessGet: false, freshProcessGet: false, exactServiceRestarted: false, postRestartFreshProcessGet: false, deleted: false, freshProcessAbsent: false },
  };

  const Database = require('better-sqlite3');
  const dbPath = join(fixture, 'proof.sqlite');
  const dbValue = randomBytes(32).toString('base64url');
  const dbHash = createHash('sha256').update(dbValue).digest('hex');
  let db = new Database(dbPath);
  db.exec('CREATE TABLE proof (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare('INSERT INTO proof VALUES (1, ?)').run(dbValue);
  if (db.prepare('SELECT value FROM proof WHERE id = 1').get().value !== dbValue) throw new Error('SQLite same-process read failed');
  db.close();
  const reopened = fresh('sqlite-reopen', { ORBIT_GATE_B1_DB: dbPath });
  if (reopened.valueHash !== dbHash) throw new Error('SQLite fresh-process reopen failed');
  evidence.dependencies['better-sqlite3'] = { status: 'passed', freshProcessReopen: true };

  const pty = require('node-pty');
  const marker = `pty-${randomUUID()}`;
  let output = '';
  const terminal = pty.spawn('/bin/sh', ['-c', `printf ${JSON.stringify(marker)}`], {
    cwd: fixture, env: { PATH: '/usr/bin:/bin' }, cols: 80, rows: 24, name: 'xterm',
  });
  terminal.resize(100, 30);
  const ptyExit = await new Promise((accept, reject) => {
    const timer = setTimeout(() => reject(new Error('node-pty timed out')), 5000);
    terminal.onData((chunk) => { output += chunk; });
    terminal.onExit((event) => { clearTimeout(timer); accept(event.exitCode); });
  });
  if (ptyExit !== 0 || !output.includes(marker)) throw new Error('node-pty output/exit contract failed');
  let ptyGone = false;
  try { process.kill(terminal.pid, 0); } catch { ptyGone = true; }
  if (!ptyGone) throw new Error(`node-pty exact process ${terminal.pid} remains`);
  evidence.dependencies['node-pty'] = { status: 'passed', resized: true, exitCode: ptyExit, exactProcessGone: true };

  const sharp = require('sharp');
  const imagePath = join(fixture, 'source.png');
  const resizedPath = join(fixture, 'resized.webp');
  await sharp({ create: { width: 12, height: 8, channels: 4, background: { r: 31, g: 63, b: 127, alpha: 1 } } }).png().toFile(imagePath);
  const sourceMeta = await sharp(imagePath).metadata();
  await sharp(imagePath).resize(6, 4).webp({ lossless: true }).toFile(resizedPath);
  const resizedMeta = await sharp(resizedPath).metadata();
  if (sourceMeta.width !== 12 || sourceMeta.height !== 8 || resizedMeta.width !== 6 || resizedMeta.height !== 4 || resizedMeta.format !== 'webp') {
    throw new Error('sharp image contract failed');
  }
  evidence.dependencies.sharp = { status: 'passed', source: sourceMeta, output: resizedMeta };

  const keytar = require('keytar');
  evidence.secureStore.imported = true;
  const service = `orbit-gate-b1-${randomUUID()}`;
  const account = `account-${randomUUID()}`;
  const secret = randomBytes(32).toString('base64url');
  const secretHash = createHash('sha256').update(secret).digest('hex');
  const keyEnv = { ORBIT_GATE_B1_SERVICE: service, ORBIT_GATE_B1_ACCOUNT: account };
  try {
    const setResult = fresh('keytar-set', keyEnv, secret);
    evidence.secureStore.set = setResult.set === true;
    evidence.secureStore.sameProcessGet = setResult.sameProcessHash === secretHash;
    evidence.secureStore.freshProcessGet = fresh('keytar-get', keyEnv).valueHash === secretHash;
    execFileSync('systemctl', ['--user', 'restart', 'orbit-gate-b1-secret-service.service'], { stdio: 'pipe', timeout: 10_000 });
    evidence.secureStore.exactServiceRestarted = true;
    evidence.secureStore.postRestartFreshProcessGet = fresh('keytar-get', keyEnv).valueHash === secretHash;
    evidence.secureStore.deleted = fresh('keytar-delete', keyEnv).deleted === true;
    evidence.secureStore.freshProcessAbsent = fresh('keytar-get', keyEnv).present === false;
    evidence.dependencies.keytar = { status: 'passed' };
  } catch (error) {
    evidence.dependencies.keytar = { status: 'failed', reason: error.message };
    if (evidence.secureStore.set) {
      try { fresh('keytar-delete', keyEnv); } catch {}
    }
  }

  Module._extensions['.node'] = original;
  for (const target of nativeLoads) {
    rejectInterop(target);
    if (!inside(work, target)) throw new Error(`Native artifact escaped worktree: ${target}`);
  }
  evidence.nativeArtifacts = [...new Set(nativeLoads)].map((path) => ({ path, insideWorktree: true }));
  evidence.dependencies['better-sqlite3'].nativeArtifacts = evidence.nativeArtifacts.filter((item) => /better_sqlite3/.test(item.path));
  evidence.dependencies['node-pty'].nativeArtifacts = evidence.nativeArtifacts.filter((item) => /node-pty/.test(item.path));
  evidence.dependencies.keytar.nativeArtifacts = evidence.nativeArtifacts.filter((item) => /keytar/.test(item.path));
  evidence.dependencies.sharp.nativeArtifacts = evidence.nativeArtifacts.filter((item) => /sharp/.test(item.path));
  rmSync(fixture, { recursive: true, force: true });
  process.stdout.write(`ORBIT_GATE_B1_EVIDENCE=${JSON.stringify(evidence)}\n`);
  if (Object.values(evidence.dependencies).some((item) => item.status !== 'passed')) {
    process.exitCode = 2;
  }
}

main().catch((error) => {
  process.stderr.write(`Gate B1 native smoke failed: ${error.message}\n`);
  process.exitCode = 1;
});
