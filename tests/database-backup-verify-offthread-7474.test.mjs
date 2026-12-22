// #7474 — queue database backup verification must not block the event loop,
// and an unchanged verified backup must not be re-verified on every boot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createCachedDatabaseBackupVerifier,
  verifyDatabaseBackupInWorker,
} from '../src/database-backup-retention.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7474-'));
  const backup = join(root, 'queue.db.backup-2026-09-11T01-53-42-367Z');
  writeFileSync(backup, 'pretend database bytes');
  return { root, backup, cachePath: join(root, 'database-backup-verification.json') };
}

test('a verified, unchanged backup is not re-verified; a changed one is (#7474)', async () => {
  const { backup, cachePath } = fixture();
  let calls = 0;
  const verify = async () => { calls += 1; return true; };

  const first = createCachedDatabaseBackupVerifier({ cachePath, verify });
  assert.equal(await first(backup), true);
  assert.equal(await first(backup), true);
  assert.equal(calls, 1, 'the same process remembers the passing result');

  const nextBoot = createCachedDatabaseBackupVerifier({ cachePath, verify });
  assert.equal(await nextBoot(backup), true);
  assert.equal(calls, 1, 'a later boot reuses the persisted passing result');

  writeFileSync(backup, 'the backup was rewritten with different bytes');
  utimesSync(backup, new Date(), new Date(Date.now() + 5_000));
  assert.equal(await nextBoot(backup), true);
  assert.equal(calls, 2, 'any change to the file forces a fresh verification');
});

test('failed verification is never cached, so an unproven backup stays unverified (#7474)', async () => {
  const { backup, cachePath } = fixture();
  let calls = 0;
  const verifier = createCachedDatabaseBackupVerifier({ cachePath, verify: async () => { calls += 1; return false; } });
  assert.equal(await verifier(backup), false);
  assert.equal(await verifier(backup), false);
  assert.equal(calls, 2);
  const cache = JSON.parse(readFileSync(cachePath, 'utf8'));
  assert.deepEqual(cache, {});
});

test('a missing backup file is unverified without calling the verifier (#7474)', async () => {
  const { root, cachePath } = fixture();
  let calls = 0;
  const verifier = createCachedDatabaseBackupVerifier({ cachePath, verify: async () => { calls += 1; return true; } });
  assert.equal(await verifier(join(root, 'queue.db.backup-missing')), false);
  assert.equal(calls, 0);
});

test('the worker verifier reports a non-database file as unverified without throwing (#7474)', async () => {
  const { backup } = fixture();
  assert.equal(await verifyDatabaseBackupInWorker(backup, { timeoutMs: 60_000 }), false);
});

test('the storage hygiene sweep no longer verifies backups on the calling thread (#7474)', () => {
  const source = readFileSync(new URL('../src/storage-retention.js', import.meta.url), 'utf8');
  assert.match(source, /createCachedDatabaseBackupVerifier/);
  assert.doesNotMatch(source, /\bverifyDatabaseBackup\b(?!InWorker)/, 'the synchronous verifier must not be wired in directly');
  const worker = readFileSync(new URL('../src/database-backup-verify-worker.js', import.meta.url), 'utf8');
  assert.match(worker, /parentPort/);
});
