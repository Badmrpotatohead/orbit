#!/usr/bin/env node
// Smoke-check an unpacked Linux build (dist/linux-unpacked) before release:
//   * the sandbox-aware launcher wraps the real Electron binary
//   * every declared native module is a Linux ELF built for this arch and
//     loads inside the packaged Electron (better-sqlite3 opens a database,
//     node-pty spawns a shell)
//   * no Windows-only helpers were left in the package
//   * the Linux maintenance scripts ship in resources/
//
// Usage: node scripts/verify-linux-package.mjs [dist/linux-unpacked]

import { spawnSync } from '../src/managed-child-process.js';
import { existsSync, openSync, readSync, closeSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2] || 'dist/linux-unpacked');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const exeName = pkg.build?.linux?.executableName || 'orbit-by-sivants';
const problems = [];
const ok = (msg) => console.log(`  ok  ${msg}`);
const fail = (msg) => { problems.push(msg); console.log(`  !!  ${msg}`); };

function isElf(path) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(4);
    readSync(fd, buf, 0, 4, 0);
    return buf.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  } finally { closeSync(fd); }
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

console.log(`[verify-linux-package] ${root}`);
const wrapper = join(root, exeName);
const real = join(root, `${exeName}-bin`);
if (!existsSync(wrapper) || !readFileSync(wrapper, 'utf8').startsWith('#!/bin/bash')) fail(`${exeName} is not the launcher script`);
else ok(`${exeName} is the sandbox-aware launcher`);
if (!existsSync(real) || !isElf(real)) fail(`${exeName}-bin is missing or not an ELF binary`);
else ok(`${exeName}-bin is the Electron binary`);
for (const file of [wrapper, real]) {
  if (existsSync(file) && (statSync(file).mode & 0o111) === 0) fail(`${file} is not executable`);
}

const unpacked = join(root, 'resources', 'app.asar.unpacked');
const nodeFiles = existsSync(unpacked) ? walk(unpacked).filter(f => f.endsWith('.node')) : [];
for (const required of ['better_sqlite3.node', 'pty.node', 'keytar.node']) {
  const hit = nodeFiles.find(f => f.endsWith(`/${required}`) && !f.includes('/prebuilds/win32'));
  if (!hit) fail(`native module ${required} is missing from app.asar.unpacked`);
  else if (!isElf(hit)) fail(`${hit} is not a Linux ELF module`);
  else ok(`${required} is a Linux build`);
}
const foreign = existsSync(unpacked)
  ? walk(unpacked).filter(f => /\.(exe|dll)$/i.test(f) || /\/prebuilds\/(win32|darwin)-/.test(f) || /\/third_party\/conpty\//.test(f))
  : [];
if (foreign.length) fail(`Windows/macOS-only files left in the package: ${foreign.slice(0, 5).join(', ')}${foreign.length > 5 ? ' …' : ''}`);
else ok('no Windows/macOS-only helpers in app.asar.unpacked');

for (const script of ['reset-orbit.sh', 'rollback-orbit.sh', 'wake-receiver.js']) {
  const p = join(root, 'resources', script);
  if (!existsSync(p)) fail(`resources/${script} is missing`);
  else ok(`resources/${script} ships`);
}

if (existsSync(real)) {
  const probe = `
    const path = require('path');
    const base = path.join(process.resourcesPath, 'app.asar', 'node_modules');
    const Database = require(path.join(base, 'better-sqlite3'));
    const db = new Database(':memory:'); db.prepare('select 1').get(); db.close();
    require(path.join(base, 'keytar'));
    const pty = require(path.join(base, 'node-pty'));
    const p = pty.spawn('/bin/sh', ['-c', 'printf orbit-pty-ok'], {});
    let out = '';
    p.onData(d => { out += d; });
    p.onExit(() => { process.stdout.write(out.includes('orbit-pty-ok') ? 'NATIVE-OK' : 'PTY-NO-OUTPUT'); });
  `;
  const r = spawnSync(real, ['-e', probe], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  if (/NATIVE-OK/.test(r.stdout || '')) ok('native modules load inside the packaged Electron');
  else fail(`native modules failed inside the packaged Electron: ${(r.stderr || r.stdout || r.error?.message || '').trim().slice(0, 400)}`);
}

if (problems.length) {
  console.error(`[verify-linux-package] FAILED (${problems.length} problem(s))`);
  process.exit(1);
}
console.log('[verify-linux-package] passed');
