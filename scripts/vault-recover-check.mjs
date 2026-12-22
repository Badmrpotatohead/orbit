#!/usr/bin/env node
// scripts/vault-recover-check.mjs
//
// Read-only diagnostic for a vault key mismatch (OS keychain vs legacy
// ~/.orbit/vault-key file hold different passwords). Determines which
// password — if any — actually decrypts vault.json and each backup in
// ~/.orbit/vault-backups/, so the keychain can be safely realigned.
//
// Does NOT modify anything. Reports secret KEY NAMES only, never values.
//
// Usage:  node scripts/vault-recover-check.mjs

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { scryptSync, createDecipheriv, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { orbitDir } from '../src/paths.js';
import { KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT } from '../src/vault-key.js';

const _require = createRequire(import.meta.url);
const vaultPath = join(orbitDir, 'vault.json');
const keyFilePath = join(orbitDir, 'vault-key');
const backupsDir = join(orbitDir, 'vault-backups');

const shortHash = (s) => s ? createHash('sha256').update(String(s)).digest('hex').slice(0, 12) : '(none)';

function tryDecrypt(stored, password) {
  try {
    const salt = Buffer.from(stored.salt, 'hex');
    const iv = Buffer.from(stored.iv, 'hex');
    const tag = Buffer.from(stored.tag, 'hex');
    const data = Buffer.from(stored.data, 'hex');
    const key = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
    const d = createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    const plain = Buffer.concat([d.update(data), d.final()]).toString('utf8');
    return JSON.parse(plain);
  } catch {
    return null;
  }
}

// Gather candidate passwords.
const candidates = [];
let keychainPw = null;
try {
  const keytar = _require(join(process.cwd(), 'node_modules', 'keytar'));
  keychainPw = await keytar.getPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
  if (keychainPw) candidates.push({ label: 'OS keychain', pw: keychainPw });
} catch (e) {
  console.log(`keytar load/read failed: ${e.message}`);
}
let filePw = null;
if (existsSync(keyFilePath)) {
  try {
    filePw = readFileSync(keyFilePath, 'utf8').trim();
    if (filePw) candidates.push({ label: 'legacy vault-key file', pw: filePw });
  } catch (e) {
    console.log(`vault-key file read failed: ${e.message}`);
  }
}

console.log('=== Vault key mismatch diagnostic ===\n');
console.log(`keychain password : len=${keychainPw?.length ?? 0}  sha256=${shortHash(keychainPw)}`);
console.log(`vault-key file    : len=${filePw?.length ?? 0}  sha256=${shortHash(filePw)}`);
console.log(`passwords match   : ${keychainPw && filePw ? (keychainPw === filePw) : 'n/a'}\n`);

function reportVault(label, path) {
  if (!existsSync(path)) { console.log(`${label}: MISSING (${path})`); return; }
  let stored;
  try { stored = JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { console.log(`${label}: unreadable JSON (${e.message})`); return; }
  const mtime = statSync(path).mtime.toISOString();
  let decryptedBy = null, payload = null;
  for (const c of candidates) {
    const p = tryDecrypt(stored, c.pw);
    if (p) { decryptedBy = c.label; payload = p; break; }
  }
  const secretCount = payload?.secrets ? Object.keys(payload.secrets).length : 0;
  const secretNames = payload?.secrets ? Object.keys(payload.secrets).join(', ') : '';
  console.log(`${label}`);
  console.log(`  path: ${path}`);
  console.log(`  modified: ${mtime}`);
  if (decryptedBy) {
    console.log(`  DECRYPTS WITH: ${decryptedBy}`);
    console.log(`  secrets (${secretCount}): ${secretNames || '(empty vault)'}`);
  } else {
    console.log(`  DECRYPTS WITH: none of the available passwords`);
  }
  console.log('');
}

reportVault('Active vault (vault.json)', vaultPath);

if (existsSync(backupsDir)) {
  const backups = readdirSync(backupsDir)
    .filter(f => f.endsWith('.json'))
    .map(f => ({ f, m: statSync(join(backupsDir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  console.log(`=== vault-backups/ (${backups.length} backups, newest first) ===\n`);
  for (const { f } of backups.slice(0, 10)) {
    reportVault(`backup: ${f}`, join(backupsDir, f));
  }
} else {
  console.log('No vault-backups/ directory.');
}
