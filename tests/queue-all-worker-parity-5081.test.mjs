import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';

import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import { createQueueAllDbReader, openQueueAllReadOnlyDb } from '../src/queue-all-worker-db.js';
import { ensurePromptArchiveSchema } from '../src/queue.js';

const NOW = Date.parse('2026-07-12T12:00:00.000Z');
const SQLITE_ABI = '130';
const ABI_SKIP = process.versions.modules === SQLITE_ABI
  ? false
  : `better-sqlite3 is compiled for Electron NODE_MODULE_VERSION ${SQLITE_ABI}; plain Node provides ${process.versions.modules}`;
const PASSTHROUGH_FIELDS = [
  'preflight_json', 'preApproved', 'preApprovedReason', 'dependsOn', 'retries',
  'launchFailureCount', 'liveProcess', 'initialHead', 'initialSnapshotId',
  'attemptLaunchSnapshotId', 'attributableTaskCommit', 'unrelatedCommitObserved',
  'fallbackTo', 'fallbackModel', 'retryRecovery', 'reviewReconcileOriginal',
  'sandboxDiffStat',
];

function selected(item) {
  return Object.fromEntries(PASSTHROUGH_FIELDS.map(field => [field, item[field]]));
}

test('#7414 direct builder and canonical worker author identical sections across request shapes', { skip: ABI_SKIP }, async t => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'orbit-queue-all-parity-5081-'));
  const fixturePath = join(fixtureRoot, `queue-${randomUUID()}.db`);
  const fixture = new Database(fixturePath);
  fixture.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, prompt_number INTEGER, content TEXT, status TEXT,
      created_at TEXT, updated_at TEXT, started_at TEXT, completed_at TEXT, coordinator_id INTEGER,
      cleared_at TEXT, replaced_by_queue_id INTEGER, retry_of_queue_id INTEGER,
      verdict_source_canonical TEXT, run_commit_hash TEXT, integrated_commit_hash TEXT,
      next_recheck_at TEXT, approval_requirement TEXT, approval_policy_version TEXT,
      approval_receipt_id TEXT, approval_subject_hash TEXT, integration_content_state TEXT,
      integration_content_checked_at TEXT, integration_content_target_ref TEXT,
      integration_content_target_hash TEXT, integration_content_input_hash TEXT, integration_content_evidence TEXT,
      metadata TEXT, terminal_reason TEXT, preflight_json TEXT, pre_approved INTEGER, depends_on TEXT,
      retries INTEGER, launch_failure_count INTEGER, initial_head TEXT, initial_snapshot_id TEXT,
      attempt_launch_snapshot_id TEXT, commit_verified_hash TEXT, review_reconcile_original TEXT,
      sandbox_diff_stat TEXT, verdict TEXT, verdict_source TEXT, error TEXT, model TEXT, log_path TEXT,
      expected_outcome TEXT, outcome_paths TEXT, launch_state TEXT, report_seen_at TEXT,
      reported_commit_hash TEXT, report_status TEXT, report_summary TEXT, commit_verified_at TEXT,
      is_fallback INTEGER, fallback_from INTEGER, root_queue_row_id INTEGER, parent_queue_row_id INTEGER,
      fallback_attempt INTEGER, authoritative_prompt_number TEXT, entry_type TEXT, build_type TEXT,
      build_track TEXT, build_version TEXT, build_number TEXT, review_verdict TEXT, review_text TEXT,
      review_ack INTEGER, review_skipped INTEGER, review_ack_suggested INTEGER, sandbox_session_id TEXT,
      apollo_autopsy TEXT, needs_input_question TEXT, resumed_from_id INTEGER
    );
    CREATE TABLE prompt_commit_ownership (
      id INTEGER PRIMARY KEY, project TEXT, commit_hash TEXT, queue_row_id INTEGER,
      root_queue_row_id INTEGER, is_task_commit INTEGER
    );
    CREATE TABLE prompts_archive AS SELECT * FROM prompts WHERE 0;
    ALTER TABLE prompts_archive DROP COLUMN review_ack_suggested;
    ALTER TABLE prompts_archive ADD COLUMN requires_review_ack INTEGER;
    ALTER TABLE prompts_archive ADD COLUMN obsolete_archive_only TEXT;
  `);
  fixture.prepare(`INSERT INTO prompts (
    id, project, prompt_number, content, status, created_at, updated_at, started_at,
    completed_at, coordinator_id, metadata, terminal_reason, preflight_json, pre_approved,
    depends_on, retries, launch_failure_count, initial_head, initial_snapshot_id,
    attempt_launch_snapshot_id, commit_verified_hash, review_reconcile_original, sandbox_diff_stat
  ) VALUES (
    @id, @project, @prompt_number, @content, @status, @created_at, NULL, @started_at, NULL, NULL,
    @metadata, @terminal_reason, @preflight_json, @pre_approved, @depends_on, @retries,
    @launch_failure_count, @initial_head, @initial_snapshot_id, @attempt_launch_snapshot_id,
    @commit_verified_hash, @review_reconcile_original, @sandbox_diff_stat
  )`).run({
    id: 1, project: 'orbit', prompt_number: 7021, content: '[Orbit] Prompt #7021 — parity', status: 'running',
    created_at: '2026-07-12 11:00:00', started_at: '2026-07-12 11:59:00',
    metadata: JSON.stringify({ fallback_to: 'codex', fallback_model: 'gpt-5', retryRecovery: { recovered: true } }),
    terminal_reason: JSON.stringify({ evidence: { unrelatedCommitObserved: true } }),
    preflight_json: '{"ok":true}', pre_approved: 1, depends_on: '7020', retries: 2,
    launch_failure_count: 3, initial_head: 'head-before', initial_snapshot_id: 'snapshot-before',
    attempt_launch_snapshot_id: 'snapshot-attempt', commit_verified_hash: 'abc123',
    review_reconcile_original: 'original review', sandbox_diff_stat: '2 files changed',
  });
  fixture.prepare(`INSERT INTO prompts_archive (
    id, project, prompt_number, content, status, created_at, completed_at,
    review_reconcile_original, sandbox_session_id, requires_review_ack, obsolete_archive_only
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      2, 'orbit', 7000, '[Orbit] Prompt #7000 â€” archived schema drift', 'completed',
      '2026-07-11 10:00:00', '2026-07-11 11:00:00', 'archive review',
      'archive-sandbox', 1, 'legacy-only',
    );
  assert.throws(() => createQueueAllDbReader(fixture), /prompts_archive is missing columns/);
  ensurePromptArchiveSchema(fixture);
  fixture.prepare('UPDATE prompts_archive SET review_ack_suggested = 1 WHERE id = 2').run();
  fixture.close();

  const input = {
    nowMs: NOW,
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    activeProcesses: [{ sessionId: 's1', queueRowId: 1, pid: 123, exitCode: null, slug: 'orbit', error: null, startedAt: '2026-07-12T11:59:00.000Z', elapsed: 60 }],
    dismissedIds: [],
  };
  const worker = new Worker(new URL('../src/queue-all-build-worker.js', import.meta.url), {
    workerData: { dbPath: fixturePath }, execArgv: [],
  });
  t.after(async () => {
    await worker.terminate();
    rmSync(fixtureRoot, { recursive: true, force: true });
  });
  const send = (id, value) => new Promise((resolve, reject) => {
    const onMessage = message => {
      if (message.id !== id) return;
      worker.off('message', onMessage);
      message.error ? reject(new Error(message.error.message)) : resolve(message.result);
    };
    worker.on('message', onMessage);
    worker.once('error', reject);
    worker.postMessage({ id, op: 'build', requestKey: `parity-${id}`, inputSignature: `parity-${id}`, input: value });
  });
  const visibleItem = item => Object.fromEntries([
    'id', 'project', 'promptNumber', 'status', 'section', 'finalState', 'terminalReason', 'commit',
    'time', 'description', 'displaySummary', 'notes', 'changedFiles', 'qa_result',
    'qa_enabled_date', ...PASSTHROUGH_FIELDS,
  ].map(field => [field, item[field]]));
  const visiblePayload = payload => ({
    items: payload.items.map(visibleItem), capped: payload.capped, limit: payload.limit,
    total: payload.total, activeOnly: payload.activeOnly,
    deltaEntryCount: payload.deltaEntryCount,
    verdictIntegrityCount: payload.verdictIntegrityCount,
    historyWarming: payload.historyWarming,
  });
  const matrix = [
    { activeOnly: true, showAll: false, days: 1, tab: null, limit: 100 },
    { activeOnly: true, showAll: false, days: 1, tab: 'active', limit: 100 },
    { activeOnly: false, showAll: false, days: 7, tab: null, limit: 200 },
    { activeOnly: false, showAll: false, days: 7, tab: null, limit: 1 },
    { activeOnly: false, showAll: true, days: 0, tab: 'all', limit: null },
  ];
  const directDb = openQueueAllReadOnlyDb(fixturePath);
  try {
    const driftSnapshot = createQueueAllDbReader(directDb).readSnapshot({
      activeOnly: false, showAll: true, days: 0,
    });
    const archived = driftSnapshot.rows.find(row => row.id === 2);
    assert.ok(archived, 'the write-migrated archive row remains readable');
    assert.equal(archived.review_ack_suggested, 1, 'the migrated column carries its actual archived value');
    assert.equal(archived.review_reconcile_original, 'archive review', 'reordered fields retain their names');
    assert.equal(archived.sandbox_session_id, 'archive-sandbox', 'archive-only fields cannot shift values');
    assert.equal('requires_review_ack' in archived, false, 'obsolete archive columns do not leak into payloads');

    for (let index = 0; index < matrix.length; index += 1) {
      const params = matrix[index];
      const direct = JSON.parse(buildQueueAllPayload({ ...input, params, dbReader: createQueueAllDbReader(directDb) }).body);
      const workerResult = await send(index + 1, { ...input, params });
      const offThread = JSON.parse(Buffer.from(workerResult.bodyBuffer).toString('utf8'));
      assert.deepEqual(visiblePayload(offThread), visiblePayload(direct), `parity matrix index ${index}`);
      assert.equal(offThread.items.every(item => typeof item.section === 'string'), true);
      if (offThread.items[0]) assert.deepEqual(selected(offThread.items[0]), selected(direct.items[0]));
    }
  } finally {
    directDb.close();
  }
});
