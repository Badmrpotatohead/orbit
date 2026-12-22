import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

// Prefer better-sqlite3, fall back to node:sqlite: `node:sqlite` does not exist
// in the Electron-bundled Node 20.18.3 that runs this suite, so importing it at
// module scope failed the whole file before it reported a single test (#7607).
const DatabaseSync = (() => {
  const req = createRequire(import.meta.url);
  try {
    const BetterSqlite3 = req('better-sqlite3');
    const probe = new BetterSqlite3(':memory:');
    probe.close();
    return BetterSqlite3;
  } catch {
    return req('node:sqlite').DatabaseSync;
  }
})();

import {
  correctCompletionRowFromAuthority,
  updateCompletionLogEntry,
  getCompletionArchivePath,
  COMPACT_INDEX_HEADER,
} from '../src/completion-log.js';
import {
  repairCompletionLogTerminalVerdicts,
  COMPLETION_LOG_TERMINAL_VERDICT_REPAIR_MIGRATION_KEY,
} from '../src/queue-db-maintenance.js';

function makeTempDir() {
  const dir = join(tmpdir(), `orbit-test-7568-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('settle a run whose commit_verified_hash is persisted AFTER the post-integration projection write', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = getCompletionArchivePath(logPath);

  // Initial state: projected post-integration with partial / none before verdict landed
  writeFileSync(logPath, [
    COMPACT_INDEX_HEADER.trimEnd(),
    '',
    '| #8001 | ⚠️ | Feature test description | none | 2026-09-16T12:00:00.000Z |',
    '',
  ].join('\n'));

  writeFileSync(archivePath, [
    '## PROMPT #8001 — Feature test description',
    '**Status:** ⚠️ Partial',
    '**Date:** 2026-09-16T12:00:00.000Z',
    '**Commit:** none',
    '**Files changed:** src/test.js',
    '**Queue Row ID:** q9999',
    '**Runner:** codex',
    '**Model:** gpt-5.6-terra',
    '**Tokens:** unknown',
    '**Notes:** Initial projected notes that must be preserved.',
    '',
    '---',
    '',
  ].join('\n'));

  // Terminal verdict arrives with verified commit
  const row = {
    id: 9999,
    prompt_number: '8001',
    status: 'completed',
    verdict: 'shipped',
    report_status: 'Shipped',
    commit_verified_hash: '374ce25796bf40da0320684e27d494f3aeafd397',
    verdict_evidence: JSON.stringify({
      commit: '374ce25796bf40da0320684e27d494f3aeafd397',
      remoteConfirmed: true,
      containsCommit: true,
    }),
  };

  const result = correctCompletionRowFromAuthority(logPath, row);
  assert.equal(result.changed, true);
  assert.equal(result.status, '✅ Shipped');
  assert.equal(result.commit, '374ce25796bf40da0320684e27d494f3aeafd397');

  const mainAfter = readFileSync(logPath, 'utf8');
  const archiveAfter = readFileSync(archivePath, 'utf8');

  assert.match(mainAfter, /\| #8001 \| ✅ \| Feature test description \| 374ce25796bf40da0320684e27d494f3aeafd397 \| 2026-09-16T12:00:00\.000Z \|/);
  assert.match(archiveAfter, /\*\*Status:\*\*\s*✅ Shipped/);
  assert.match(archiveAfter, /\*\*Commit:\*\*\s*374ce25796bf40da0320684e27d494f3aeafd397/);
  assert.match(archiveAfter, /\*\*Notes:\*\*\s*Initial projected notes that must be preserved\./);

  rmSync(dir, { recursive: true, force: true });
});

test('a genuinely failed/partial run keeps its ⚠️ row and its commit; already correct row is byte-identical', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = getCompletionArchivePath(logPath);

  writeFileSync(logPath, [
    COMPACT_INDEX_HEADER.trimEnd(),
    '',
    '| #8002 | ⚠️ | Genuine partial run | cccc1111 | 2026-09-16T12:00:00.000Z |',
    '| #8003 | ❌ | Genuine failed run | none | 2026-09-16T12:00:00.000Z |',
    '',
  ].join('\n'));

  writeFileSync(archivePath, [
    '## PROMPT #8002 — Genuine partial run',
    '**Status:** ⚠️ Partial',
    '**Date:** 2026-09-16T12:00:00.000Z',
    '**Commit:** cccc1111',
    '**Notes:** partial run notes',
    '',
    '---',
    '',
    '## PROMPT #8003 — Genuine failed run',
    '**Status:** ❌ Failed',
    '**Date:** 2026-09-16T12:00:00.000Z',
    '**Commit:** none',
    '**Notes:** failed run notes',
    '',
    '---',
    '',
  ].join('\n'));

  const partialRow = {
    id: 10002,
    prompt_number: '8002',
    status: 'partial',
    verdict: 'partial',
    report_status: 'Partial',
    commit_verified_hash: 'cccc1111',
  };

  const failedRow = {
    id: 10003,
    prompt_number: '8003',
    status: 'failed',
    verdict: 'failed',
    report_status: 'Failed',
    commit_verified_hash: null,
  };

  // Run corrections
  const resPartial = correctCompletionRowFromAuthority(logPath, partialRow);
  const resFailed = correctCompletionRowFromAuthority(logPath, failedRow);

  // Both should be no-ops since they already match authority
  assert.equal(resPartial.changed, false);
  assert.equal(resFailed.changed, false);

  const mainAfter = readFileSync(logPath, 'utf8');
  assert.match(mainAfter, /\| #8002 \| ⚠️ \| Genuine partial run \| cccc1111 \| 2026-09-16T12:00:00\.000Z \|/);
  assert.match(mainAfter, /\| #8003 \| ❌ \| Genuine failed run \| none \| 2026-09-16T12:00:00\.000Z \|/);

  rmSync(dir, { recursive: true, force: true });
});

test('one-time repair runs once; a second run changes nothing', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'test-queue.db');
  const db = new DatabaseSync(dbPath);

  db.exec(`
    CREATE TABLE IF NOT EXISTS prompts (
      id INTEGER PRIMARY KEY,
      prompt_number TEXT,
      project TEXT,
      status TEXT,
      verdict TEXT,
      report_status TEXT,
      commit_verified_hash TEXT,
      reported_commit_hash TEXT,
      terminal_reason TEXT,
      verdict_evidence TEXT
    );
  `);

  db.prepare(`
    INSERT INTO prompts (id, prompt_number, project, status, verdict, report_status, commit_verified_hash, verdict_evidence)
    VALUES (1, '9001', 'orbit', 'completed', 'shipped', 'Shipped', 'hash9001abc', ?),
           (2, '9002', 'orbit', 'partial', 'partial', 'Partial', 'hash9002def', NULL)
  `).run(JSON.stringify({ commit: 'hash9001abc', remoteConfirmed: true, containsCommit: true }));

  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = getCompletionArchivePath(logPath);

  writeFileSync(logPath, [
    COMPACT_INDEX_HEADER.trimEnd(),
    '',
    '| #9001 | ⚠️ | First prompt | none | 2026-09-16T10:00:00.000Z |',
    '| #9002 | ⚠️ | Second prompt | hash9002def | 2026-09-16T10:00:00.000Z |',
    '| #9003 | ⚠️ | Unknown prompt | none | 2026-09-16T10:00:00.000Z |',
    '',
  ].join('\n'));

  writeFileSync(archivePath, [
    '## PROMPT #9001 — First prompt',
    '**Status:** ⚠️ Partial',
    '**Date:** 2026-09-16T10:00:00.000Z',
    '**Commit:** none',
    '**Notes:** notes 9001',
    '',
    '---',
    '',
    '## PROMPT #9002 — Second prompt',
    '**Status:** ⚠️ Partial',
    '**Date:** 2026-09-16T10:00:00.000Z',
    '**Commit:** hash9002def',
    '**Notes:** notes 9002',
    '',
    '---',
    '',
    '## PROMPT #9003 — Unknown prompt',
    '**Status:** ⚠️ Partial',
    '**Date:** 2026-09-16T10:00:00.000Z',
    '**Commit:** none',
    '**Notes:** notes 9003',
    '',
    '---',
    '',
  ].join('\n'));

  // #7607: the repair no longer writes the registered checkout. The caller
  // supplies the canonical publication funnel; here the "publication worktree"
  // is the fixture directory itself, so the assertions below still read the
  // repaired content from disk.
  const publishRepair = ({ apply }) => apply(dir);
  const firstRun = repairCompletionLogTerminalVerdicts(db, {
    projectRoot: dir,
    projects: { orbit: { path: dir, completion_log: 'COMPLETION_LOG.md' } },
    publishRepair,
  });

  assert.equal(firstRun.applied, true);
  assert.equal(firstRun.changed, 1); // Only 9001 changed from ⚠️/none -> ✅/hash9001abc; 9002 already matched; 9003 unresolvable
  assert.equal(firstRun.unresolvable.length, 1);
  assert.equal(firstRun.unresolvable[0].promptNumber, '9003');

  const mainAfterFirst = readFileSync(logPath, 'utf8');
  assert.match(mainAfterFirst, /\| #9001 \| ✅ \| First prompt \| hash9001abc \| 2026-09-16T10:00:00\.000Z \|/);
  assert.match(mainAfterFirst, /\| #9002 \| ⚠️ \| Second prompt \| hash9002def \| 2026-09-16T10:00:00\.000Z \|/);
  assert.match(mainAfterFirst, /\| #9003 \| ⚠️ \| Unknown prompt \| none \| 2026-09-16T10:00:00\.000Z \|/); // untouched

  // Second run: migration key exists, does nothing
  const secondRun = repairCompletionLogTerminalVerdicts(db, {
    projectRoot: dir,
    projects: { orbit: { path: dir, completion_log: 'COMPLETION_LOG.md' } },
    publishRepair,
  });

  assert.equal(secondRun.applied, false);
  assert.equal(secondRun.changed, 0);

  db.close();
  rmSync(dir, { recursive: true, force: true });
});
