import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { assignQueueAllSections, buildQueueAllCanonicalPayload, buildQueueAllPayload } from '../src/queue-all-builder.js';
import {
  QUEUE_ROW_STATUSES,
} from '../src/queue-all-row-schema.js';
import { createQueueAllDbReader } from '../src/queue-all-worker-db.js';
import { canonicalDismissKeyForRow } from '../src/pipeline-dismissal.js';
import Database from './helpers/sqlite.mjs';

const NOW_MS = Date.parse('2026-09-12T12:00:00.000Z');
const RECENT_AT = '2026-09-12 11:00:00';
const OLD_AT = '2026-09-05 12:00:00';
const CONFIG = { projects: { orbit: { display_name: 'Orbit' } } };
const ALL_PARAMS = Object.freeze({ activeOnly: false, showAll: true, days: 0, tab: null, limit: 500 });

// #7413 unified status authority; #7414 makes these server-authored sections
// the only placement contract consumed by the client.
const STATUS_EXPECTATIONS = Object.freeze({
  pending_confirmation: ['launchpad', 'launchpad'],
  pending_review: ['approval', 'approval'],
  pending_approval: ['approval', 'approval'],
  pending: ['launchpad', 'launchpad'],
  queued: ['launchpad', 'launchpad'],
  retrying: ['launchpad', 'launchpad'],
  failed_retrying: ['launchpad', 'launchpad'],
  launching: ['launchpad', 'launchpad'],
  running: ['running', 'running'],
  blocked_usage: ['needs-attention', 'needs-attention'],
  awaiting_input: ['needs-attention', 'needs-attention'],
  needs_input: ['needs-attention', 'needs-attention'],
  stuck: ['needs-attention', 'needs-attention'],
  stalled: ['needs-attention', 'needs-attention'],
  waiting: ['waiting', 'waiting'],
  suspended: ['waiting', 'waiting'],
  coordinating: ['running', 'running'],
  finalizing: ['verifying', 'verifying'],
  finalizing_blocked: ['needs-attention', 'needs-attention'],
  completed: ['history', 'history'],
  integrated_not_published: ['history', 'history'],
  partial: ['history', 'history'],
  failed: ['history', 'history'],
  // #7946 makes ended evidence terminal unless reconciliation is in flight.
  evidence_incomplete: ['needs-attention', 'needs-attention'],
  evidence_conflict: ['needs-attention', 'needs-attention'],
  failed_setup: ['history', 'history'],
  launch_failed: ['history', 'history'],
  guard_dead: ['history', 'history'],
  cancelled: ['history', 'history'],
  superseded: ['history', 'history'],
  replaced: ['history', 'history'],
  cleared_error: ['history', 'history'],
  timeout: ['history', 'history'],
  failed_to_cancel: ['needs-attention', 'needs-attention'],
  detachment_failed: ['needs-attention', 'needs-attention'],
  orphaned: ['needs-attention', 'needs-attention'],
  'canceled-by-parent': ['history', 'history'],
  cancel_requested: ['needs-attention', 'needs-attention'],
  cancelled_with_parent: ['history', 'history'],
  orphaned_discarded: ['history', 'history'],
  // #7838 — the prompt moved to another node; this row is its settled history.
  moved: ['history', 'history'],
  orphaned_after_parent_cancel: ['needs-attention', 'needs-attention'],
  cleanup_required: ['needs-attention', 'needs-attention'],
  staged: ['launchpad', 'launchpad'],
  'staged-approved': ['launchpad', 'launchpad'],
  paused: ['needs-attention', 'needs-attention'],
});

const VERDICT_EXPECTATIONS = Object.freeze({
  shipped: ['history', 'history'],
  integrated_not_published: ['history', 'history'],
  partial: ['history', 'history'],
  failed: ['history', 'history'],
  evidence_incomplete: ['needs-attention', 'needs-attention'],
  evidence_conflict: ['needs-attention', 'needs-attention'],
  cancelled: ['history', 'history'],
  superseded: ['history', 'history'],
});

function createFixtureDb(rows) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      content TEXT,
      status TEXT,
      verdict TEXT,
      verdict_source TEXT,
      verdict_source_canonical TEXT,
      verdict_rank INTEGER,
      verdict_evidence TEXT,
      created_at TEXT,
      updated_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      cleared_at TEXT,
      terminal_reason TEXT,
      report_seen_at TEXT,
      report_status TEXT,
      report_summary TEXT,
      reported_commit_hash TEXT,
      commit_verified_at TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      integration_push_state TEXT,
      push_confirmed_at TEXT,
      metadata TEXT,
      depends_on TEXT,
      root_queue_row_id INTEGER,
      parent_queue_row_id INTEGER,
      retry_of_queue_id INTEGER,
      replaced_by_queue_id INTEGER,
      pre_approved INTEGER,
      coordinator_id INTEGER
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
  const columns = [
    'id', 'project', 'prompt_number', 'authoritative_prompt_number', 'content',
    'status', 'verdict', 'verdict_source', 'verdict_source_canonical', 'verdict_rank',
    'verdict_evidence', 'created_at', 'updated_at', 'started_at', 'completed_at',
    'cleared_at', 'terminal_reason', 'report_seen_at', 'report_status', 'report_summary',
    'reported_commit_hash', 'commit_verified_at', 'commit_verified_hash', 'run_commit_hash',
    'integrated_commit_hash', 'integration_push_state', 'push_confirmed_at', 'metadata',
    'depends_on', 'root_queue_row_id', 'parent_queue_row_id', 'retry_of_queue_id',
    'replaced_by_queue_id', 'pre_approved', 'coordinator_id',
  ];
  const insert = db.prepare(`INSERT INTO prompts (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const source of rows) {
    const row = {
      project: 'orbit',
      prompt_number: String(source.id),
      authoritative_prompt_number: String(source.prompt_number ?? source.id),
      content: `[Orbit] Prompt #${source.prompt_number ?? source.id} — ${source.caseName || source.status}`,
      created_at: RECENT_AT,
      updated_at: RECENT_AT,
      started_at: null,
      completed_at: null,
      metadata: null,
      pre_approved: 0,
      ...source,
    };
    insert.run(...columns.map((column) => row[column] ?? null));
    if (row.commit_verified_hash) {
      db.prepare(`INSERT INTO prompt_commit_ownership
        (id, project, commit_hash, queue_row_id, root_queue_row_id, is_task_commit)
        VALUES (?, ?, ?, ?, ?, 1)`)
        .run(Number(row.id) + 100000, row.project, row.commit_verified_hash, row.id, row.root_queue_row_id || row.id);
    }
  }
  return db;
}

function loadClientRuntime() {
  const context = vm.createContext({ console });
  context.globalThis = context;
  for (const path of [
    '../src/modules/pipeline-item-contract.js',
    '../src/completion-verdict-reader.cjs',
    '../src/modules/pipeline-store.js',
  ]) {
    vm.runInContext(readFileSync(new URL(path, import.meta.url), 'utf8'), context, { filename: path });
  }

  // Execute the renderer's real retry predicate and real History inclusion
  // callback. This is deliberately source-loaded instead of copied into the
  // suite: #7281's previous regression duplicated these two predicates and
  // could agree with itself while production drifted.
  const renderer = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const retryPredicate = renderer.match(/function _rpIsRetriedItem\(item\) \{[\s\S]*?\n\}/)?.[0];
  const windowEligibility = renderer.match(/function _rpPipelineItemEligibleForWindow\(item\) \{[\s\S]*?\n\}/)?.[0];
  const historyInclusion = renderer.match(/const _rpReducerIncludeItem = (function\(item\) \{[\s\S]*?\n  \});/)?.[1];
  assert.ok(retryPredicate, 'production retry predicate must remain source-loadable');
  assert.ok(windowEligibility, 'production render-window eligibility must remain source-loadable');
  assert.ok(historyInclusion, 'production History inclusion callback must remain source-loadable');
  context._rpPipelineReducerSectionForItem = (item) => context.OrbitPipelineStore.derivePresentation(item).section;
  vm.runInContext(`${retryPredicate}\n${windowEligibility}\nglobalThis.__rendererIncludesItem = ${historyInclusion};`, context, {
    filename: 'pipeline-history-production-predicates.js',
  });
  return { store: context.OrbitPipelineStore, rendererIncludesItem: context.__rendererIncludesItem };
}

const client = loadClientRuntime();

function emptySnapshots(projectionEntries = []) {
  return async () => ({
    completions: new Map(),
    projections: new Map(projectionEntries.length
      ? [['orbit', { availability: 'loaded', entries: projectionEntries }]]
      : []),
    qa: new Map(),
    counters: {},
  });
}

async function buildServerResult(db, {
  params = ALL_PARAMS,
  dismissedIds = [],
  projectionEntries = [],
  activeProcesses = [],
} = {}) {
  const productionReader = createQueueAllDbReader(db);
  let selectedSnapshot = null;
  const capturingReader = {
    readSnapshot(options) {
      selectedSnapshot = productionReader.readSnapshot(options);
      return selectedSnapshot;
    },
    resolveDispatchApprovalForProjection: productionReader.resolveDispatchApprovalForProjection,
  };
  const result = await buildQueueAllCanonicalPayload({
    dbReader: capturingReader,
    readSnapshots: emptySnapshots(projectionEntries),
    activeProcesses,
    params,
    config: CONFIG,
    nowMs: NOW_MS,
    dismissedIds,
  });
  return { payload: JSON.parse(result.body), selectedSnapshot };
}

function materializeClient(payload, {
  priorState = client.store.createPipelineState(),
  overlay = client.store.createOverlayState(),
  renderLimit = 500,
  pageSize = 25,
  authoritativeForSelectedWindow = false,
} = {}) {
  const state = client.store.reducePipeline(priorState, {
    type: 'POLL_SNAPSHOT',
    items: payload.items,
    authoritativeForNonTerminal: authoritativeForSelectedWindow,
    authoritativeForSelectedWindow,
  });
  const items = state.order.map((key) => state.itemsByKey[key]).filter(Boolean);
  const partition = client.store.partitionPipelineView(items, { feedFilter: 'all' });
  const window = client.store.selectPipelineRenderWindow(partition.items, renderLimit, pageSize);
  const allowedKeys = new Set(window.items.map((item) => String(item.renderKey)));
  const sectionModels = new Map(client.store.PIPELINE_SECTIONS.map((section) => [
    section,
    client.store.selectSectionViewModels(state, overlay, section, {
      allowedKeys,
      includeItem: client.rendererIncludesItem,
    }),
  ]));
  const uncappedSectionModels = new Map(client.store.PIPELINE_SECTIONS.map((section) => [
    section,
    client.store.selectSectionViewModels(state, overlay, section, {
      includeItem: client.rendererIncludesItem,
    }),
  ]));
  return { state, overlay, window, sectionModels, uncappedSectionModels };
}

function observe(rowId, server, rendered, options = {}) {
  const selected = server.selectedSnapshot.rows.some((row) => Number(row.id) === Number(rowId));
  const serverItem = server.payload.items.find((item) => Number(item.queueRowId) === Number(rowId)) || null;
  const key = `queue:${rowId}`;
  const storedItem = rendered.state.itemsByKey[key] || null;
  const presentation = storedItem ? client.store.derivePresentation(storedItem) : null;
  const section = presentation?.section || null;
  const inSection = section
    ? rendered.uncappedSectionModels.get(section).some((model) => model.renderKey === key)
    : false;
  const mounted = section
    ? rendered.sectionModels.get(section).some((model) => model.renderKey === key)
    : false;
  let actual;
  if (!selected) actual = options.notSelected || 'not returned';
  else if (!serverItem && !storedItem) actual = options.serverOmission || (server.payload.capped ? 'not in response window' : 'not returned');
  else if (!storedItem) actual = 'not in client store';
  else if (!inSection) actual = options.notInSection || `not in ${section}`;
  else if (!mounted) actual = `${section} (not mounted)`;
  else actual = section;
  return { actual, selected, returned: !!serverItem, inStore: !!storedItem, inSection, mounted, item: storedItem, presentation };
}

function addMatrixRow(matrix, { caseName, expected, baseline, observation, defect = null }) {
  assert.equal(
    observation.actual,
    baseline,
    `${caseName} changed from the #7412 baseline${defect ? `; ${defect}` : ''}`,
  );
  matrix.push({
    case: caseName,
    expected,
    actual: observation.actual,
    agreement: observation.actual === expected ? 'agree' : 'disagree',
  });
}

function printMatrix(matrix) {
  const headers = ['case', 'expected section', 'actual section', 'agree or disagree'];
  const values = matrix.map((row) => [row.case, row.expected, row.actual, row.agreement]);
  const widths = headers.map((header, index) => Math.max(header.length, ...values.map((row) => row[index].length)));
  const render = (row) => `| ${row.map((value, index) => value.padEnd(widths[index])).join(' | ')} |`;
  console.log('\n#7412 cross-layer conformance matrix');
  console.log(render(headers));
  console.log(`|-${widths.map((width) => '-'.repeat(width)).join('-|-')}-|`);
  for (const row of values) console.log(render(row));
  const disagreementCount = matrix.filter((row) => row.agreement === 'disagree').length;
  console.log(`cases=${matrix.length} disagreements=${disagreementCount}`);
}

test('#7412 cross-layer Pipeline inclusion and placement matrix', async (t) => {
  assert.deepEqual(
    Object.keys(STATUS_EXPECTATIONS).sort(),
    [...QUEUE_ROW_STATUSES].sort(),
    'the matrix must name every status in the declared queue-row vocabulary exactly once',
  );

  const matrix = [];
  const baseRows = [];
  let nextId = 20000;
  const statusRowIds = new Map();
  for (const status of QUEUE_ROW_STATUSES) {
    const id = nextId++;
    statusRowIds.set(status, id);
    baseRows.push({
      id,
      status,
      depends_on: status === 'waiting' ? '#19999' : null,
      started_at: ['running', 'awaiting_input', 'finalizing', 'finalizing_blocked'].includes(status) ? RECENT_AT : null,
      completed_at: ['completed', 'integrated_not_published', 'partial', 'failed', 'failed_setup', 'launch_failed', 'guard_dead', 'cancelled', 'superseded', 'replaced', 'cleared_error', 'timeout', 'canceled-by-parent', 'cancelled_with_parent', 'orphaned_discarded', 'moved'].includes(status) ? RECENT_AT : null,
      caseName: `status ${status}`,
    });
  }

  const unknownId = nextId++;
  baseRows.push({ id: unknownId, status: 'future_status_typo', created_at: OLD_AT, updated_at: OLD_AT, caseName: 'unknown status outside date window' });
  const recentUnqueuedId = nextId++;
  baseRows.push({ id: recentUnqueuedId, status: 'unqueued', caseName: 'retired unqueued inside all-history view' });

  const verdictRowIds = new Map();
  for (const verdict of Object.keys(VERDICT_EXPECTATIONS)) {
    const id = nextId++;
    verdictRowIds.set(verdict, id);
    baseRows.push({
      id,
      status: 'finalizing_blocked',
      verdict,
      verdict_source: 'completion_log',
      verdict_source_canonical: 'agent_report',
      verdict_rank: 40,
      started_at: RECENT_AT,
      caseName: `verdict ${verdict} over raw finalizing_blocked`,
    });
  }

  // The four exact audit identities are fixtures, not reads of mutable operator
  // state. A separate case below records #7197 after #7415's migration, so the
  // original all-history trace and the new default-window behavior cannot be
  // conflated.
  baseRows.push(
    { id: 11670, prompt_number: '7197', status: 'unqueued', created_at: OLD_AT, caseName: 'trace #7197 / q11670' },
    { id: 11691, prompt_number: '7215', status: 'finalizing_blocked', verdict: 'partial', verdict_source_canonical: 'agent_report', verdict_rank: 40, started_at: OLD_AT, completed_at: OLD_AT, caseName: 'trace #7215 / q11691' },
    {
      id: 11951,
      prompt_number: '7340',
      status: 'partial',
      verdict: 'partial',
      verdict_source_canonical: 'canonical_git_evidence',
      verdict_rank: 44,
      completed_at: OLD_AT,
      commit_verified_at: OLD_AT,
      commit_verified_hash: 'ee98db9e3c50658a73d01398026af2c707ea6de9',
      run_commit_hash: 'ee98db9e3c50658a73d01398026af2c707ea6de9',
      integrated_commit_hash: '498814fa654e9185718d64fe1fb4d66c94ac9aaf',
      integration_push_state: 'pushed',
      push_confirmed_at: OLD_AT,
      caseName: 'trace #7340 / q11951',
    },
    {
      id: 12023,
      prompt_number: '7391',
      status: 'completed',
      verdict: 'shipped',
      verdict_source_canonical: 'agent_report',
      verdict_rank: 40,
      completed_at: RECENT_AT,
      commit_verified_at: RECENT_AT,
      commit_verified_hash: 'ec5e5b744b5bcffcb3afc90b7d352cc19a290cfa',
      run_commit_hash: 'ec5e5b744b5bcffcb3afc90b7d352cc19a290cfa',
      integrated_commit_hash: '8989f91d05597a44024a022e7b78e52d011c1f8f',
      integration_push_state: 'pushed',
      push_confirmed_at: RECENT_AT,
      caseName: 'trace #7391 / q12023',
    },
  );

  const archivedId = nextId++;
  const serverDismissedId = nextId++;
  const clientDismissedId = nextId++;
  const retriedId = nextId++;
  const retrySuccessorId = nextId++;
  const overlayId = nextId++;
  const olderOrderId = nextId++;
  const newerOrderId = nextId++;
  baseRows.push(
    { id: archivedId, status: 'archived', completed_at: RECENT_AT, caseName: 'raw archived row' },
    { id: serverDismissedId, status: 'completed', completed_at: RECENT_AT, caseName: 'server-dismissed row' },
    { id: clientDismissedId, status: 'completed', completed_at: RECENT_AT, caseName: 'client-dismissed row' },
    { id: retriedId, prompt_number: '9001', status: 'superseded', verdict: 'failed', verdict_source_canonical: 'agent_report', verdict_rank: 40, replaced_by_queue_id: retrySuccessorId, completed_at: RECENT_AT, caseName: 'retried predecessor' },
    { id: retrySuccessorId, prompt_number: '9001', status: 'pending_approval', retry_of_queue_id: retriedId, parent_queue_row_id: retriedId, caseName: 'retry successor' },
    { id: overlayId, prompt_number: '9002', status: 'failed', completed_at: RECENT_AT, caseName: 'projection overlay failed to shipped' },
    { id: olderOrderId, prompt_number: '9003', status: 'completed', created_at: '2026-09-11 09:00:00', completed_at: '2026-09-11 09:00:00', caseName: 'builder order older history' },
    { id: newerOrderId, prompt_number: '9004', status: 'completed', created_at: '2026-09-12 09:00:00', completed_at: '2026-09-12 09:00:00', caseName: 'builder order newer history' },
  );

  const baseDb = createFixtureDb(baseRows);
  t.after(() => baseDb.close());
  const activeProcesses = [{
    queueRowId: statusRowIds.get('running'),
    pid: 7412,
    exitCode: null,
    startedAt: RECENT_AT,
    elapsed: 3600,
    sessionId: 'matrix-running',
  }];
  const baseServer = await buildServerResult(baseDb, {
    dismissedIds: [canonicalDismissKeyForRow('orbit', serverDismissedId)],
    projectionEntries: [{
      number: '9002',
      status: 'completed',
      finalState: 'SHIPPED',
      commit: 'c9bf7098abc',
      terminalReason: { state: 'SHIPPED', headline: 'Shipped by projection overlay' },
    }],
    activeProcesses,
  });
  let baseOverlay = client.store.createOverlayState();
  baseOverlay = client.store.reduceOverlay(baseOverlay, {
    type: 'SET_DISMISSED', renderKey: `queue:${clientDismissedId}`, dismissed: true, now: NOW_MS,
  });
  const baseClient = materializeClient(baseServer.payload, { overlay: baseOverlay });

  for (const status of QUEUE_ROW_STATUSES) {
    const [expected, baseline] = STATUS_EXPECTATIONS[status];
    addMatrixRow(matrix, {
      caseName: `status: ${status}`,
      expected,
      baseline,
      observation: observe(statusRowIds.get(status), baseServer, baseClient),
      defect: null,
    });
  }

  addMatrixRow(matrix, {
    caseName: 'unknown status outside cutoff',
    expected: 'not returned',
    baseline: 'not returned',
    observation: observe(unknownId, baseServer, baseClient),
  });
  assert.ok(baseServer.payload.unknownStatusDiagnostics.length <= 20);
  assert.deepEqual(
    baseServer.payload.unknownStatusDiagnostics.find(entry => entry.status === 'future_status_typo'),
    { status: 'future_status_typo', rowCount: 1, newestQueueRowId: unknownId },
    'the excluded unknown status must be reported through the bounded diagnostic path',
  );
  addMatrixRow(matrix, {
    caseName: 'retired status: unqueued (all history)',
    expected: 'history',
    baseline: 'history',
    observation: observe(recentUnqueuedId, baseServer, baseClient),
  });

  for (const verdict of Object.keys(VERDICT_EXPECTATIONS)) {
    const [expected, baseline] = VERDICT_EXPECTATIONS[verdict];
    const observation = observe(verdictRowIds.get(verdict), baseServer, baseClient);
    assert.equal(observation.item.verdict, verdict);
    addMatrixRow(matrix, {
      caseName: `verdict: ${verdict} over finalizing_blocked`,
      expected,
      baseline,
      observation,
      defect: null,
    });
  }

  const trace7197 = observe(11670, baseServer, baseClient);
  addMatrixRow(matrix, {
    caseName: 'trace #7197 / q11670 (all history)',
    expected: 'history',
    baseline: 'history',
    observation: trace7197,
  });
  assert.equal(trace7197.item.status, 'unqueued');

  const trace7215 = observe(11691, baseServer, baseClient);
  addMatrixRow(matrix, {
    caseName: 'trace #7215 / q11691',
    expected: 'history',
    baseline: 'history',
    observation: trace7215,
  });
  assert.equal(trace7215.item.status, 'partial');
  assert.equal(trace7215.item.section, 'history');

  const trace7340 = observe(11951, baseServer, baseClient);
  addMatrixRow(matrix, {
    caseName: 'trace #7340 / q11951',
    expected: 'history',
    baseline: 'history',
    observation: trace7340,
  });
  assert.equal(trace7340.item.verdict, 'shipped');
  assert.equal(trace7340.item.status, 'completed');
  assert.equal(trace7340.item.outcomeResolution.storedVerdict, 'partial');
  assert.equal(trace7340.item.outcomeResolution.resolution.authority, 'verified_remote_integration');
  assert.equal(trace7340.item.outcomeResolution.evidence.hasSavedWork, true);

  const trace7391 = observe(12023, baseServer, baseClient);
  addMatrixRow(matrix, {
    caseName: 'trace #7391 / q12023 control',
    expected: 'history',
    baseline: 'history',
    observation: trace7391,
  });
  assert.equal(trace7391.item.verdict, 'shipped');
  assert.equal(trace7391.item.status, 'completed');
  assert.equal(trace7391.item.section, 'history');

  addMatrixRow(matrix, {
    caseName: 'archived row',
    expected: 'not returned (archived)',
    baseline: 'not returned (archived)',
    observation: observe(archivedId, baseServer, baseClient, { serverOmission: 'not returned (archived)' }),
  });
  addMatrixRow(matrix, {
    caseName: 'server-dismissed row',
    expected: 'not returned (dismissed)',
    baseline: 'not returned (dismissed)',
    observation: observe(serverDismissedId, baseServer, baseClient, { serverOmission: 'not returned (dismissed)' }),
  });
  addMatrixRow(matrix, {
    caseName: 'client-dismissed row',
    expected: 'not in history (dismissed)',
    baseline: 'not in history (dismissed)',
    observation: observe(clientDismissedId, baseServer, baseClient, { notInSection: 'not in history (dismissed)' }),
  });
  addMatrixRow(matrix, {
    caseName: 'retried predecessor',
    expected: 'not in history',
    baseline: 'not in history',
    observation: observe(retriedId, baseServer, baseClient, { notInSection: 'not in history' }),
  });
  const overlayObservation = observe(overlayId, baseServer, baseClient);
  addMatrixRow(matrix, {
    caseName: 'builder projection evidence cannot replace the row outcome',
    expected: 'history',
    baseline: 'history',
    observation: overlayObservation,
  });
  assert.equal(overlayObservation.item.status, 'failed');
  assert.equal(overlayObservation.item.verdict, null);
  assert.notEqual(overlayObservation.item.finalState, 'SHIPPED');
  const returnedIds = baseServer.payload.items.map((item) => Number(item.queueRowId));
  assert.ok(returnedIds.indexOf(newerOrderId) < returnedIds.indexOf(olderOrderId), 'builder order is newest History first');

  const boundedUnqueuedDb = createFixtureDb([{ id: 1, status: 'unqueued', created_at: OLD_AT, updated_at: OLD_AT, caseName: 'retired unqueued outside cutoff' }]);
  t.after(() => boundedUnqueuedDb.close());
  const boundedUnqueuedServer = await buildServerResult(boundedUnqueuedDb, {
    params: { activeOnly: false, showAll: false, days: 1, tab: null, limit: 200 },
  });
  const boundedUnqueuedClient = materializeClient(boundedUnqueuedServer.payload);
  addMatrixRow(matrix, {
    caseName: 'post-#7415 retired unqueued outside cutoff',
    expected: 'not returned',
    baseline: 'not returned',
    observation: observe(1, boundedUnqueuedServer, boundedUnqueuedClient),
  });

  const boundedClassificationDb = createFixtureDb([
    { id: 1, status: 'finalizing_blocked', verdict: 'partial', created_at: OLD_AT, started_at: OLD_AT, completed_at: OLD_AT, caseName: 'old projected terminal' },
    { id: 2, status: 'evidence_incomplete', created_at: OLD_AT, started_at: OLD_AT, caseName: 'old explicit age bypass' },
  ]);
  t.after(() => boundedClassificationDb.close());
  const boundedClassificationServer = await buildServerResult(boundedClassificationDb, {
    params: { activeOnly: false, showAll: false, days: 1, tab: null, limit: 200 },
  });
  const boundedClassificationClient = materializeClient(boundedClassificationServer.payload);
  assert.equal(
    observe(1, boundedClassificationServer, boundedClassificationClient).actual,
    'not returned',
    'a partial verdict makes old finalizing_blocked terminal and date-bounded in the selection layer',
  );
  assert.equal(
    observe(2, boundedClassificationServer, boundedClassificationClient).actual,
    'needs-attention',
    'an explicitly actionable classification remains eligible for age bypass',
  );

  const migrated7197Db = createFixtureDb([
    { id: 11670, prompt_number: '7197', status: 'superseded', replaced_by_queue_id: 11679, created_at: OLD_AT, completed_at: OLD_AT, caseName: 'migrated #7197 predecessor' },
    { id: 11679, prompt_number: '7204', status: 'completed', verdict: 'shipped', verdict_source_canonical: 'agent_report', verdict_rank: 40, completed_at: RECENT_AT, caseName: 'successor for migrated #7197' },
  ]);
  t.after(() => migrated7197Db.close());
  const migrated7197Server = await buildServerResult(migrated7197Db);
  const migrated7197Client = materializeClient(migrated7197Server.payload);
  const migrated7197 = observe(11670, migrated7197Server, migrated7197Client, { notInSection: 'not in history' });
  addMatrixRow(matrix, {
    caseName: 'post-#7415 migrated #7197 predecessor',
    expected: 'not in history',
    baseline: 'not in history',
    observation: migrated7197,
  });
  assert.equal(migrated7197.item.status, 'superseded');
  assert.equal(migrated7197.item.replacedByQueueId, 11679);

  const sourceCapRows = [{ id: 1, status: 'future_status_typo', created_at: OLD_AT, updated_at: OLD_AT, caseName: 'server source cap target' }];
  for (let index = 0; index < 500; index += 1) {
    sourceCapRows.push({ id: 1000 + index, status: 'pending', created_at: RECENT_AT, updated_at: RECENT_AT, caseName: `source cap filler ${index}` });
  }
  const sourceCapDb = createFixtureDb(sourceCapRows);
  t.after(() => sourceCapDb.close());
  const sourceCapServer = await buildServerResult(sourceCapDb, {
    params: { activeOnly: false, showAll: false, days: 1, tab: null, limit: 25 },
  });
  const sourceCapClient = materializeClient(sourceCapServer.payload);
  assert.equal(sourceCapServer.selectedSnapshot.rows.length, 500);
  addMatrixRow(matrix, {
    caseName: 'server source cap',
    expected: 'not returned',
    baseline: 'not returned',
    observation: observe(1, sourceCapServer, sourceCapClient),
  });

  const responseCapDb = createFixtureDb([
    { id: 1, status: 'completed', completed_at: RECENT_AT, caseName: 'response cap and retention target' },
    { id: 2, status: 'pending', caseName: 'response cap live winner' },
  ]);
  t.after(() => responseCapDb.close());
  const wideServer = await buildServerResult(responseCapDb, { params: { ...ALL_PARAMS, limit: 100 } });
  const wideClient = materializeClient(wideServer.payload);
  const responseCapServer = await buildServerResult(responseCapDb, {
    params: { activeOnly: false, showAll: false, days: 1, tab: null, limit: 1 },
  });
  const responseCapFreshClient = materializeClient(responseCapServer.payload);
  const responseCapObservation = observe(1, responseCapServer, responseCapFreshClient);
  addMatrixRow(matrix, {
    caseName: 'server response cap',
    expected: 'not in response window',
    baseline: 'not in response window',
    observation: responseCapObservation,
  });
  assert.equal(responseCapObservation.selected, true);
  assert.equal(responseCapObservation.returned, false);

  const retainedClient = materializeClient(responseCapServer.payload, { priorState: wideClient.state });
  addMatrixRow(matrix, {
    caseName: 'client store retention after capped response',
    expected: 'history (retained)',
    baseline: 'history (retained)',
    observation: {
      ...observe(1, responseCapServer, retainedClient),
      actual: observe(1, responseCapServer, retainedClient).inStore ? 'history (retained)' : 'not in client store',
    },
  });

  const renderCapRows = [{ id: 1, status: 'completed', completed_at: RECENT_AT, caseName: 'render cap History target' }];
  for (let index = 0; index < 25; index += 1) {
    renderCapRows.push({ id: 100 + index, status: 'pending', caseName: `render cap live ${index}` });
  }
  const renderCapDb = createFixtureDb(renderCapRows);
  t.after(() => renderCapDb.close());
  const renderCapServer = await buildServerResult(renderCapDb, { params: { ...ALL_PARAMS, limit: 100 } });
  const renderCapClient = materializeClient(renderCapServer.payload, { renderLimit: 25, pageSize: 25 });
  addMatrixRow(matrix, {
    caseName: 'client render cap after live-lane priority',
    expected: 'history (not mounted)',
    baseline: 'history (not mounted)',
    observation: observe(1, renderCapServer, renderCapClient),
  });
  assert.equal(renderCapClient.window.mountedCount, 25);
  assert.equal(renderCapClient.window.remainingCount, 1);

  printMatrix(matrix);
  assert.equal(matrix.length, 71); // #7838 added the moved status row
  assert.equal(matrix.filter((row) => row.agreement === 'disagree').length, 0);
});

test('#8202 moved origins follow receiver state without losing either node attribution', async t => {
  const expectations = { queued: 'launchpad', pending: 'launchpad', running: 'running', finalizing: 'verifying',
    completed: 'history', partial: 'history', failed: 'history', cancelled: 'history', superseded: 'history' };
  const rows = Object.keys(expectations).map((state, index) => ({ id: 820200 + index, status: 'moved',
    metadata: JSON.stringify({ relayMove: { state, originNodeLabel: 'Source', targetNodeLabel: 'Receiver', promptNumber: '8202' } }) }));
  const db = createFixtureDb(rows); t.after(() => db.close());
  for (const activeOnly of [false, true]) {
    const server = await buildServerResult(db, { params: { ...ALL_PARAMS, activeOnly, showAll: !activeOnly } });
    const clientResult = materializeClient(server.payload);
    for (const [index, state] of Object.keys(expectations).entries()) {
      const observation = observe(rows[index].id, server, clientResult);
      if (!observation.returned && activeOnly && expectations[state] === 'history') continue;
      assert.equal(observation.actual, expectations[state], state);
      assert.equal(observation.item.relayMove.originNodeLabel, 'Source');
      assert.equal(observation.item.relayMove.targetNodeLabel, 'Receiver');
    }
  }
  const oldRows = rows.map(row => ({ ...row, created_at: OLD_AT, started_at: OLD_AT, completed_at: OLD_AT }));
  const oldDb = createFixtureDb(oldRows); t.after(() => oldDb.close());
  const bounded = await buildServerResult(oldDb, { params: { ...ALL_PARAMS, showAll: false, days: 1 } });
  const boundedClient = materializeClient(bounded.payload);
  for (const [index, state] of Object.keys(expectations).entries()) {
    assert.equal(observe(oldRows[index].id, bounded, boundedClient).actual,
      expectations[state] === 'history' ? 'not returned' : expectations[state],
      `${state}: selection must apply the receiver's age-bypass classification`);
  }
});

test('#7414 rejects cards whose server cannot author a section', () => {
  assert.throws(
    () => assignQueueAllSections([{ queueRowId: 7414, status: 'future_status_typo' }]),
    error => error?.code === 'QUEUE_ALL_SECTION_UNRESOLVED'
      && /queue row 7414/.test(error.message),
  );
  assert.throws(
    () => buildQueueAllPayload({
      dbReader: { readSnapshot: () => ({ rows: [{
        id: 7414,
        project: 'orbit',
        prompt_number: '7414',
        content: '[Orbit] Prompt #7414 — unresolved section fixture',
        status: 'future_status_typo',
        created_at: RECENT_AT,
      }] }) },
      params: ALL_PARAMS,
      config: CONFIG,
      nowMs: NOW_MS,
    }),
    error => error?.code === 'QUEUE_ALL_SECTION_UNRESOLVED',
  );
  // #7926d — the client never throws on an unsectioned row; it falls back to
  // Needs attention with an unresolved tag instead of blanking the board.
  const unsectioned = client.store.derivePresentation({ queueRowId: 7414, status: 'pending' });
  assert.equal(unsectioned.section, 'needs-attention');
  assert.equal(unsectioned.sectionUnresolved, true);
});
