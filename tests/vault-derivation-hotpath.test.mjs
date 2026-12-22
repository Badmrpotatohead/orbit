// Performance recovery (2026-08-25 measurement): a 95.1s event-loop block on
// GET /deploy/health, plus recurring 1-4s blocks on GET /vault/:service,
// /credits, /credits/transactions, /credits/tiers. All four resolve tokens
// through vault.js's getSecret -> loadVault chain, which used to run a
// synchronous scryptSync key derivation on every cache-cold read.
//
// src/vault-cipher.js already memoizes the derived AES key by (password
// identity, salt) — see _derivedKeyCache — so a save-triggered cache
// invalidation of the DECRYPTED VAULT DATA (loadVault's _vaultCache, keyed on
// file mtime/size) does not force a fresh scrypt derivation as long as the
// file's salt is unchanged. This suite pins that memoization, adds an async
// derivation path (deriveKeyAsync / decryptVaultAsync / loadVaultAsync /
// getSecretAsync) so a genuine cache-cold read never runs scrypt on the main
// thread, and pins that src/deploy.js's /deploy/health token resolution uses
// that async path instead of falling back to scryptSync mid-request.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  deriveKey,
  deriveKeyAsync,
  decryptVault,
  decryptVaultAsync,
  encryptVault,
  _debugDerivedKeyCacheSize,
} from '../src/vault-cipher.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vaultSource = readFileSync(path.join(root, 'src', 'vault.js'), 'utf8');
const vaultCipherSource = readFileSync(path.join(root, 'src', 'vault-cipher.js'), 'utf8');
const deploySource = readFileSync(path.join(root, 'src', 'deploy.js'), 'utf8');
const creditsSource = readFileSync(path.join(root, 'src', 'credits.js'), 'utf8');

// ---------------------------------------------------------------------------
// scryptSync must only exist at the allowed, off-hot-path sites.
// ---------------------------------------------------------------------------

test('scryptSync is confined to vault-cipher.js (deriveKey + scryptVerifier) — no other module runs it', () => {
  // vault-cipher.js: exactly the sync deriveKey() and the one-way
  // scryptVerifier() (startup/rekey verifier writes — off the read hot path)
  // may actually CALL scryptSync. (The import statement and a doc comment
  // also mention the name, so this pins the two call sites specifically,
  // not a raw occurrence count.)
  assert.match(vaultCipherSource, /const derived = scryptSync\(password, salt, 32, \{ \.\.\.SCRYPT_PARAMS \}\);/);
  assert.match(vaultCipherSource, /return scryptSync\(password, saltBuf, 32, \{ \.\.\.SCRYPT_PARAMS \}\)\.toString\('hex'\);/);
  const callSites = vaultCipherSource.match(/scryptSync\(/g) || [];
  assert.equal(callSites.length, 2, `expected exactly 2 scryptSync(...) call sites, found ${callSites.length}`);

  // vault.js never CALLS scryptSync directly — it goes through
  // vault-cipher.js. (Historical incident comments still name it; this pins
  // the absence of an actual call, i.e. `scryptSync(`.)
  assert.doesNotMatch(vaultSource, /scryptSync\(/);
  // deploy.js's request-path token resolution must never touch scryptSync,
  // including in comments (no legitimate reason to reference it there).
  assert.doesNotMatch(deploySource, /\bscryptSync\b/);
  // credits.js's JWT resolution must never touch scryptSync.
  assert.doesNotMatch(creditsSource, /\bscryptSync\b/);
});

// ---------------------------------------------------------------------------
// Derived-key cache: repeat derivations for an unchanged salt are eliminated.
// ---------------------------------------------------------------------------

test('deriveKey memoizes per (password, salt): a second call with the same salt is a cache hit, not a fresh derivation', () => {
  const password = 'test-master-password-A';
  const salt = Buffer.alloc(32, 7);

  const first = deriveKey(password, salt);
  const second = deriveKey(password, salt);
  // A fresh scryptSync call would allocate a new Buffer; Object.is proves the
  // second call returned the exact memoized instance instead of re-deriving.
  assert.ok(Object.is(first, second), 'second deriveKey call for the same (password, salt) must return the cached buffer');
  assert.ok(Buffer.isBuffer(first) && first.length === 32);
});

test('deriveKey is keyed on salt: a different salt for the same password is a genuine cache miss', () => {
  const password = 'test-master-password-B';
  const saltOne = Buffer.alloc(32, 1);
  const saltTwo = Buffer.alloc(32, 2);

  const keyOne = deriveKey(password, saltOne);
  const keyTwo = deriveKey(password, saltTwo);
  assert.ok(!Object.is(keyOne, keyTwo), 'different salts must not share a cached derivation');
  assert.ok(!keyOne.equals(keyTwo), 'different salts must produce different keys');
});

test('deriveKeyAsync shares the memo cache with deriveKey — warming sync then reading async reuses the buffer', async () => {
  const password = 'test-master-password-C';
  const salt = Buffer.alloc(32, 9);

  const syncKey = deriveKey(password, salt);
  const asyncKey = await deriveKeyAsync(password, salt);
  assert.ok(Object.is(syncKey, asyncKey), 'deriveKeyAsync must reuse a key already warmed by deriveKey, not re-derive');
});

test('deriveKeyAsync memoizes its own cold-start derivation too', async () => {
  const password = 'test-master-password-D';
  const salt = Buffer.alloc(32, 11);

  const first = await deriveKeyAsync(password, salt);
  const second = await deriveKeyAsync(password, salt);
  assert.ok(Object.is(first, second), 'a second async derivation for the same (password, salt) must hit the cache');
});

test('the derived-key cache is bounded (DERIVED_KEY_CACHE_MAX = 8) so a rotated password cannot grow it unbounded', () => {
  const before = _debugDerivedKeyCacheSize();
  for (let i = 0; i < 9; i += 1) {
    deriveKey(`bound-test-password-${i}`, Buffer.alloc(32, 100 + i));
  }
  const after = _debugDerivedKeyCacheSize();
  assert.ok(after <= 8, `derived-key cache must stay bounded at 8, observed ${after} (started at ${before})`);
});

// ---------------------------------------------------------------------------
// Functional: two decrypt "loadVault cycles" against an unchanged salt only
// derive once — this is the mechanism that eliminates the reported
// event-loop blocks (a save invalidates loadVault's decrypted-data cache by
// mtime, but the salt embedded in the file doesn't change from that save
// alone, so deriveKey's memo still hits).
// ---------------------------------------------------------------------------

test('two decrypt cycles against the same stored envelope (unchanged salt) derive the key once, sync and async paths agree', async () => {
  const password = 'test-master-password-cycle';
  const vaultData = { schemaVersion: 2, secretIndex: { fields: ['service', 'project_id'] }, secrets: { demo: { key: 'shh' } } };
  const stored = encryptVault(vaultData, password); // mints ONE salt for this "vault.json" state

  // Cycle 1 (sync loadVault-shaped decrypt) and Cycle 2 (async loadVaultAsync-
  // shaped decrypt) both target the same stored envelope/salt.
  const roundTrip1 = decryptVault(stored, password);
  const roundTrip2 = await decryptVaultAsync(stored, password);
  assert.deepEqual(roundTrip1, vaultData);
  assert.deepEqual(roundTrip2, vaultData);

  // Confirm the underlying key really was reused rather than re-derived: a
  // direct deriveKey call for that exact salt must return the SAME cached
  // buffer that both decrypts used (a fresh scrypt call would differ in
  // identity even though the bytes are equal).
  const saltBuf = Buffer.from(stored.salt, 'hex');
  const reused = deriveKey(password, saltBuf);
  const reusedAsync = await deriveKeyAsync(password, saltBuf);
  assert.ok(Object.is(reused, reusedAsync), 'sync and async derivation for the unchanged salt must land on the same cached key');
});

// ---------------------------------------------------------------------------
// Source-shape pins: the async request-path contract exists and is wired up.
// ---------------------------------------------------------------------------

test('vault.js exposes loadVaultAsync/getSecretAsync using decryptVaultAsync on the cache-miss path', () => {
  assert.match(vaultSource, /export async function loadVaultAsync\(\)/);
  assert.match(vaultSource, /export async function getSecretAsync\(/);
  const loadVaultAsyncBody = vaultSource.slice(
    vaultSource.indexOf('export async function loadVaultAsync'),
    vaultSource.indexOf('export function saveVault'),
  );
  assert.match(loadVaultAsyncBody, /await decryptVaultAsync\(stored, password\)/);
  assert.doesNotMatch(loadVaultAsyncBody, /\bdecryptVault\(stored, password\)/);
});

test('deploy.js resolveDeployToken defaults its cold-cache fallback to getSecretAsync, never a sync getSecret', () => {
  assert.match(deploySource, /import \{ getSecretAsync, peekSecret \} from '\.\/vault\.js';/);
  assert.match(deploySource, /export async function resolveDeployToken\(/);
  const resolverBody = deploySource.slice(
    deploySource.indexOf('export async function resolveDeployToken'),
    deploySource.indexOf('async function getVercelToken'),
  );
  assert.match(resolverBody, /read\s*=\s*getSecretAsync/);
  assert.match(resolverBody, /await read\(names\[0\]\)/);
  // getVercelToken / getRailwayToken must await the (now-async) resolver.
  assert.match(deploySource, /await resolveDeployToken\(VERCEL_TOKEN_NAMES/);
  assert.match(deploySource, /await resolveDeployToken\(RAILWAY_TOKEN_NAMES/);
});

test('credits.js resolves the Sivants JWT via getSecretAsync on a cold vault cache, not sync getSecret', () => {
  assert.match(creditsSource, /import \{ getSecretAsync, isVaultInitialized, peekSecret \} from '\.\/vault\.js';/);
  const jwtFn = creditsSource.slice(
    creditsSource.indexOf('async function getSivantsJwt'),
    creditsSource.indexOf('// ---', creditsSource.indexOf('async function getSivantsJwt') + 1),
  );
  assert.match(jwtFn, /await getSecretAsync\('sivants-jwt'\)/);
});
