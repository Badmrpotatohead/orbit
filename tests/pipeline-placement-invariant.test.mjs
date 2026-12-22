import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

import {
  buildQueueAllPayload,
  holdPersistedShippedWhileProjectionWarms,
} from '../src/queue-all-builder.js';
import { createQueueAllDbReader } from '../src/queue-all-worker-db.js';
import {
  queueAllActiveRowsSql,
  queueAllActiveStatusCaseSql,
} from '../src/queue-all-row-schema.js';
import {
  applyQueueAllFinalizationPresentation,
  applyQueueAllProjectionOverride,
} from '../src/queue-all-placement.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const NOW_MS = Date.parse('2026-08-15T12:00:00.000Z');
const OLD_AT = '2026-01-01 12:00:00';
const RECENT_AT = '2026-08-15 11:00:00';
const UNFINISHED_ROW_IDS = Object.freeze([10144, 10255, 10294, 10298, 10318, 10443]);

function createFixtureDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      prompt_number TEXT,
      content TEXT,
      status TEXT,
      verdict TEXT,
      verdict_source TEXT,
      verdict_source_canonical TEXT,
      created_at TEXT,
      updated_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      cleared_at TEXT,
      error TEXT,
      metadata TEXT,
      preflight_json TEXT,
      retries INTEGER,
      launch_failure_count INTEGER,
      model TEXT,
      log_path TEXT,
      expected_outcome TEXT,
      outcome_paths TEXT,
      launch_state TEXT,
      next_recheck_at TEXT,
      terminal_reason TEXT,
      report_seen_at TEXT,
      report_status TEXT,
      report_summary TEXT,
      reported_commit_hash TEXT,
      commit_verified_at TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      integration_content_state TEXT,
      integration_content_checked_at TEXT,
      integration_content_target_ref TEXT,
      integration_content_target_hash TEXT,
      integration_content_input_hash TEXT,
      integration_content_evidence TEXT,
      is_fallback INTEGER,
      fallback_from TEXT,
      root_queue_row_id INTEGER,
      parent_queue_row_id INTEGER,
      fallback_attempt INTEGER,
      authoritative_prompt_number TEXT,
      replaced_by_queue_id INTEGER,
      retry_of_queue_id INTEGER,
      initial_head TEXT,
      initial_snapshot_id TEXT,
      attempt_launch_snapshot_id TEXT,
      pre_approved INTEGER,
      coordinator_id INTEGER,
      entry_type TEXT,
      approval_requirement TEXT,
      approval_policy_version TEXT,
      approval_receipt_id TEXT,
      approval_subject_hash TEXT,
      build_type TEXT,
      build_track TEXT,
      build_version TEXT,
      build_number TEXT,
      review_verdict TEXT,
      review_text TEXT,
      review_ack TEXT,
      review_skipped INTEGER,
      review_ack_suggested TEXT,
      review_reconcile_original TEXT,
      sandbox_session_id TEXT,
      sandbox_diff_stat TEXT,
      apollo_autopsy TEXT,
      needs_input_question TEXT,
      depends_on TEXT,
      resumed_from_id INTEGER
    );
    CREATE TABLE prompt_commit_ownership (
      id INTEGER PRIMARY KEY,
      project TEXT,
      commit_hash TEXT,
      queue_row_id INTEGER,
      root_queue_row_id INTEGER,
      is_task_commit INTEGER
    );
  `);
  const insert = db.prepare(`
    INSERT INTO prompts (
      id, project, prompt_number, content, status, verdict,
      created_at, updated_at, started_at, completed_at,
      terminal_reason, report_seen_at, report_status, report_summary
    ) VALUES (?, 'orbit', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run(
    10587,
    '6363',
    '[Orbit] Prompt #6363 -- placement fixture',
    'finalizing_blocked',
    'shipped',
    OLD_AT,
    OLD_AT,
    OLD_AT,
    null,
    JSON.stringify({ state: 'FINALIZING_BLOCKED', headline: 'Integration needs a person' }),
    RECENT_AT,
    'Shipped',
    'Agent report is latched while integration remains blocked.',
  );
  for (const [index, rowId] of UNFINISHED_ROW_IDS.entries()) {
    insert.run(
      rowId,
      String(6400 + index),
      `[Orbit] Prompt #${6400 + index} -- old unfinished fixture`,
      'evidence_incomplete',
      null,
      OLD_AT,
      OLD_AT,
      OLD_AT,
      null,
      JSON.stringify({ state: 'EVIDENCE_INCOMPLETE', headline: 'Evidence is incomplete' }),
      null,
      null,
      null,
    );
  }
  insert.run(
    10588,
    '6364',
    '[Orbit] Prompt #6364 -- recent terminal fixture',
    'completed',
    'shipped',
    RECENT_AT,
    RECENT_AT,
    RECENT_AT,
    RECENT_AT,
    JSON.stringify({ state: 'SHIPPED', headline: 'Completed' }),
    RECENT_AT,
    'Shipped',
    'Completed.',
  );
  return db;
}

function buildPayload(db) {
  const dbReader = createQueueAllDbReader(db);
  return JSON.parse(buildQueueAllPayload({
    dbReader,
    nowMs: NOW_MS,
    params: { activeOnly: false, showAll: false, days: 1, tab: null, limit: 200 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    overlays: {
      projections: new Map([['orbit', { availability: 'warming', entries: [] }]]),
    },
  }).body);
}

function loadPipelineStore() {
  const source = readFileSync(new URL('../src/modules/pipeline-store.js', import.meta.url), 'utf8');
  const context = { console };
  context.globalThis = context;
  vm.runInNewContext(source, context, { filename: 'pipeline-store.js' });
  return context.OrbitPipelineStore;
}

test('queue/all placement status is the immutable persisted status and active rows never age out', () => {
  const db = createFixtureDb();
  try {
    const payload = buildPayload(db);
    const payloadByRowId = new Map(
      payload.items
        .filter(item => item.queueRowId != null)
        .map(item => [Number(item.queueRowId), item]),
    );
    for (const [rowId, item] of payloadByRowId) {
      assert.equal(typeof item.section, 'string', `queue row ${rowId} must carry a server-authored section`);
    }

    const nonTerminalRows = db.prepare(`
      SELECT id FROM prompts WHERE ${queueAllActiveStatusCaseSql()} = 1
    `).all();
    for (const row of nonTerminalRows) {
      assert.ok(payloadByRowId.has(Number(row.id)), `non-terminal queue row ${row.id} must appear`);
    }

    const activeFeedRows = db.prepare(queueAllActiveRowsSql('id, status, created_at')).all();
    for (const row of activeFeedRows) {
      assert.ok(payloadByRowId.has(Number(row.id)), `active feed queue row ${row.id} must appear`);
    }
    assert.deepEqual(
      UNFINISHED_ROW_IDS.filter(rowId => !payloadByRowId.has(rowId)),
      [],
      'all named unfinished queue rows must appear in the payload',
    );
  } finally {
    db.close();
  }
});

test('the pipeline section router obeys the server section without status inference', () => {
  const store = loadPipelineStore();
  const presentation = store.derivePresentation({
    status: 'completed',
    section: 'needs-attention',
  });
  assert.equal(presentation.section, 'needs-attention');
});

test('display overlays preserve status while shipped warming canonicalizes contradictory rows', () => {
  const persistedStatus = 'persisted-placement-marker';
  const displayStatus = 'display-only-marker';

  const warmingItem = { status: 'finalizing_blocked' };
  assert.equal(holdPersistedShippedWhileProjectionWarms(
    warmingItem,
    { id: 1, status: persistedStatus, verdict: 'shipped' },
    'warming',
  ), true);
  assert.equal(warmingItem.status, 'completed');
  assert.equal(warmingItem.displayStatus, 'completed');

  const finalizationItem = { status: persistedStatus };
  applyQueueAllFinalizationPresentation(finalizationItem, {
    displayStatus,
    finalState: 'SHIPPED',
    terminalReason: { state: 'SHIPPED' },
    retryable: false,
  });
  assert.equal(finalizationItem.status, persistedStatus);
  assert.equal(finalizationItem.displayStatus, displayStatus);

  const projectionItem = { status: persistedStatus };
  applyQueueAllProjectionOverride(projectionItem, {
    status: displayStatus,
    commit: 'fixture-commit',
    finalState: 'SHIPPED',
  });
  assert.equal(projectionItem.status, persistedStatus);
  assert.equal(projectionItem.displayStatus, displayStatus);
});
