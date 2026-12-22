import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import vm from 'node:vm';
import { PRE_REGISTRATION_STAGES } from '../src/launch-stage-deadline.js';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import { createQueueAllDbReader } from '../src/queue-all-worker-db.js';
import { selectStaleWatchdogEntries } from '../src/queue-spawn-watchdog.js';

const NOW = Date.parse('2026-10-23T06:01:04Z');
test('dependent row survives every queue-all worker refresh and Pipeline section transition', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-transitions-8366-'));
  const dbPath = join(dir, 'queue.db');
  const fixture = new Database(dbPath);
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
  `);
  fixture.exec(`ALTER TABLE prompts ADD COLUMN launch_stage TEXT;
    ALTER TABLE prompts ADD COLUMN launch_stage_reason TEXT;
    ALTER TABLE prompts ADD COLUMN launch_stage_event_loop_hold_ms REAL;`);
  fixture.prepare(`INSERT INTO prompts (id, project, prompt_number, content, status, created_at, updated_at, depends_on)
    VALUES (1, 'canary', 258, '[Canary] Prompt #258 - dependent', 'waiting', '2026-10-22 00:00:00', '2026-10-23 06:00:00', '#257')`).run();
  const worker = new Worker(new URL('../src/queue-all-build-worker.js', import.meta.url), { workerData: { dbPath }, execArgv: [] });
  t.after(async () => { await worker.terminate(); fixture.close(); rmSync(dir, { recursive: true, force: true }); });
  const context = vm.createContext({ console });
  context.globalThis = context;
  for (const file of ['pipeline-item-contract.js', 'pipeline-store.js']) vm.runInContext(readFileSync(new URL('../src/modules/' + file, import.meta.url), 'utf8'), context);
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  vm.runInContext(pipeline.match(/function _rpPipelineSectionForItem\(item\) \{[\s\S]*?\n\}/)[0], context);
  const store = context.OrbitPipelineStore;
  let state = store.createPipelineState();
  let revision = 0;
  const refresh = input => new Promise((resolve, reject) => {
    const id = ++revision;
    const listener = message => {
      if (message.id !== id) return;
      worker.off('message', listener);
      worker.off('error', reject);
      message.error ? reject(new Error(message.error.message)) : resolve(JSON.parse(Buffer.from(message.result.bodyBuffer).toString()));
    };
    worker.on('message', listener);
    worker.once('error', reject);
    worker.postMessage({ id, op: 'build', requestKey: 'same-dashboard-request', inputSignature: String(id), input });
  });
  const steps = [
    ['waiting', null, 'waiting'],
    ['pending', null, 'waiting'], // dependency_settling has no session
    ...[...PRE_REGISTRATION_STAGES, 'registered_running'].map(stage => ['launching', stage, 'launchpad']),
    ['retrying', 'row_preflight_deferred', 'launchpad'],
    ['launching', 'claimed', 'launchpad'],
    ['running', 'registered_running', 'running'],
  ];
  for (const [status, stage, section] of steps) {
    // Same-millisecond writes deliberately exercise worker/client version boundaries.
    fixture.prepare('UPDATE prompts SET status = ?, launch_stage = ?, launch_state = ? WHERE id = 1').run(status, stage, status === 'launching' ? 'claimed' : null);
    for (const activeOnly of [true, false]) {
      const input = { nowMs: NOW, params: { activeOnly, showAll: false, days: 1, limit: 100 }, config: { projects: { canary: {} } }, activeProcesses: [], dismissedIds: [] };
      const direct = JSON.parse(buildQueueAllPayload({ ...input, dbReader: createQueueAllDbReader(fixture) }).body);
      for (const payload of [direct, await refresh(input), await refresh(input)]) {
        assert.equal(payload.items.length, 1, `${status}/${stage}: row present in queue-all`);
        assert.equal(payload.items[0].section, section, `${status}/${stage}: server section`);
        assert.equal(context._rpPipelineSectionForItem(payload.items[0]), section);
        assert.equal(payload.items[0].launchStage, stage);
        if (status === 'launching') assert.equal(store.derivePresentation(payload.items[0]).badge.label, 'Starting\u2026');
        state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: payload.items, authoritativeForNonTerminal: true, authoritativeForSelectedWindow: true });
        const visible = ['approval', 'launchpad', 'waiting', 'running', 'verifying', 'needs-attention', 'history'].flatMap(key => [...store.selectSectionViewModels(state, store.createOverlayState(), key)]);
        assert.equal(visible.length, 1, `${status}/${stage}: exactly one visible model`);
        assert.equal(visible[0].item.queueRowId, 1);
      }
    }
  }
});

test('stale watchdog measures pending age from release, preserving genuinely stale rows', () => {
  const rows = [
    { id: 1, created_at: '2026-10-22T00:00:00Z', pending_since: '2026-10-23T06:00:40Z' },
    { id: 2, created_at: '2026-10-22T00:00:00Z', pending_since: '2026-10-23T05:55:00Z', updated_at: '2026-10-23T06:01:03Z' },
    { id: 3, created_at: '2026-10-23T05:55:00Z' },
  ];
  assert.deepEqual(selectStaleWatchdogEntries(rows, { now: NOW, thresholdMs: 300000 }).map(row => row.id), [2, 3]);
});
