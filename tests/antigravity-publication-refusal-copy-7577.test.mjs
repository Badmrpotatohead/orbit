// #7577 — when the publication writer gate refuses an antigravity run's
// publication, the settled row must SAY so, in its own words, and name the run
// branch the work is stranded on.
//
// Measured 2026-09-16 on q12209 #7568: the publish step recorded nothing on the
// row (`persisted=false`), the row settled partial with the generic
//   "Committed work is not integrated on the canonical branch"
// and the operator's only way to learn that Orbit's own publish had been
// REFUSED was to read the server log.
//
// Real temporary Orbit database, real settlement path (queue.js
// beginCompletionFinalization), no mocked verdict authority.

import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-7577-copy-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best-effort */ }
});

const COMMIT = 'a'.repeat(40);
let nextRowId = 757_700;

function insertRow({ commit = COMMIT, status = 'running' } = {}) {
  const id = ++nextRowId;
  db.prepare(`INSERT INTO prompts (id, project, content, status, prompt_number, started_at, created_at,
      reported_commit_hash, commit_verified_hash, verdict_write_seq)
    VALUES (?, 'fixture', 'fixture', ?, ?, ?, ?, ?, ?, 1)`)
    .run(id, status, String(id), new Date().toISOString(), new Date().toISOString(), commit, commit);
  return id;
}

const REFUSAL = {
  result: 'authority_unavailable',
  reason: 'repository identity hydration pending',
  laneMode: 'legacy',
  laneGeneration: 1,
  repositoryIdentity: `git-common-dir:${'1'.repeat(64)}`,
  repositoryPath: 'C:/Users/fixture/.orbit/run-sandboxes/fixture/q9001-abc',
  writerSite: 'finalization-publish:executePublication',
  attempted: false,
  runBranch: 'orbit/agy/q9001-abc',
  worktreePath: 'C:/Users/fixture/.orbit/run-sandboxes/fixture/q9001-abc',
  commit: COMMIT,
  detail: 'publication writer gate refused mutation (authority_unavailable repository identity hydration pending)',
};

test('a refused publication names the gate condition and the run branch on the settled row', () => {
  const rowId = insertRow();
  queue.beginCompletionFinalization(rowId, {
    processEnded: true,
    attributedCommit: COMMIT,
    observedVerdict: 'partial',
    // The shape `_deriveRunTruth` returns for this case: the attributed commit
    // is not on the canonical branch.
    runTruth: { integrated: 'no', published: 'unknown', provenance: { reason: 'observed' } },
    completionEvidence: { publicationConfirmed: false, publicationRefused: REFUSAL },
  });

  const row = db.prepare('SELECT status, verdict, terminal_reason FROM prompts WHERE id = ?').get(rowId);
  const reason = JSON.parse(row.terminal_reason);
  assert.equal(reason.state, 'WORK_NOT_INTEGRATED');
  assert.match(reason.headline, /Publication was refused/);
  assert.match(reason.headline, /authority_unavailable/);
  assert.match(reason.headline, /repository identity hydration pending/);
  assert.match(reason.headline, /orbit\/agy\/q9001-abc/);
  assert.equal(reason.evidence.publicationRefused.result, 'authority_unavailable');
  assert.equal(reason.evidence.publicationRefused.runBranch, 'orbit/agy/q9001-abc');
  assert.equal(reason.evidence.publicationRefused.laneMode, 'legacy');
  assert.notEqual(String(row.verdict || '').toLowerCase(), 'shipped',
    'a refused publication is not a shipped run');
});

test('without refusal evidence the generic not-integrated copy is unchanged', () => {
  const rowId = insertRow();
  queue.beginCompletionFinalization(rowId, {
    processEnded: true,
    attributedCommit: COMMIT,
    observedVerdict: 'partial',
    runTruth: { integrated: 'no', published: 'unknown', provenance: { reason: 'observed' } },
  });

  const row = db.prepare('SELECT terminal_reason FROM prompts WHERE id = ?').get(rowId);
  const reason = JSON.parse(row.terminal_reason);
  assert.equal(reason.state, 'WORK_NOT_INTEGRATED');
  assert.equal(reason.headline, 'Committed work is not integrated on the canonical branch');
  assert.equal(reason.evidence.publicationRefused ?? null, null);
});
