import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  PublicationShadowStore,
  createPublicationIntent,
  ensurePublicationShadowSchema,
} from '../src/publication-shadow.js';

test('read-only diagnostics command exposes the required machine report without production mutation', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-publication-shadow-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = join(root, 'queue.db');
  const db = new DatabaseSync(databasePath);
  ensurePublicationShadowSchema(db);
  const store = new PublicationShadowStore(db, { ensureSchema: false });
  store.recordIntent(createPublicationIntent({
    repositoryIdentity: 'git-common-dir:report-fixture',
    project: 'orbit',
    queueRowId: 1,
    attemptId: 'attempt-1',
    candidateCommit: 'a'.repeat(40),
    targetRemote: 'origin',
    targetRef: 'refs/heads/master',
    baselineCommit: 'b'.repeat(40),
  }));
  db.close();

  const command = spawnSync(process.execPath, [
    resolve('scripts/run-electron-node-script.mjs'),
    resolve('scripts/publication-shadow-report.mjs'),
    '--db',
    databasePath,
  ], {
    cwd: resolve('.'),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
  assert.equal(command.status, 0, command.stderr || command.stdout);
  const report = JSON.parse(command.stdout);
  assert.equal(report.available, true);
  assert.equal(report.diagnostics.intentCounts.waiting, 1);
  assert.equal(report.diagnostics.shadowOriginatedGitMutationCalls, 0);
  assert.equal(report.diagnostics.productionRowWrites, 0);
  assert.equal(report.diagnostics.productionStateChanged, false);
});
