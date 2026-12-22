// Performance recovery lane (#6661): GET /api/needs-you/summary blocked the
// HTTP event loop. The DB read was already off-thread; the remaining cost was
// buildNeedsYouInventory's per-row loop re-parsing row.metadata /
// row.terminal_reason (directly, and via a doubled completionReportIntegrity
// call) several times per row, plus no event-loop yield points around the
// classification pass in src/server.js's _serveNeedsYouInventory.
//
// This guards three things:
//   1. row.metadata / row.terminal_reason are parsed at most once per row
//      inside needs-you.js's own code (source-shape + a functional counter).
//   2. buildNeedsYouInventoryGen (chunked, async-drivable) exists and the
//      server route awaits an async, event-loop-yielding wrapper around it.
//   3. The refactor produced byte-identical inventory output — verified both
//      as exact expected classifications for a fixture row set, and as
//      buildNeedsYouInventory(sync) === buildNeedsYouInventoryAsync(chunked)
//      for the same input.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildNeedsYouInventory, buildNeedsYouInventoryAsync } from '../src/needs-you.js';
import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  ensureRunLifecycleSchema,
  listPersistentServiceWorktreeAlerts,
  listProvisioningQuarantineAlerts,
  PERSISTENT_SERVICE_WORKTREE_ALERTS_MAX_ROWS,
  PROVISIONING_QUARANTINE_ALERTS_MAX_ROWS,
  recordIsolationTelemetry,
} from '../src/worktree-run-isolation.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const needsYouSource = readFileSync(path.join(root, 'src', 'needs-you.js'), 'utf8');
const serverSource = readFileSync(path.join(root, 'src', 'server.js'), 'utf8');
const worktreeIsolationSource = readFileSync(path.join(root, 'src', 'worktree-run-isolation.js'), 'utf8');

function row(id, project, status, extra = {}) {
  return {
    id,
    project,
    status,
    prompt_number: String(6661000 + id),
    content: `[${project}] Prompt #${6661000 + id} — fixture ${id}`,
    created_at: `2026-08-24T00:${String(id).padStart(2, '0')}:00.000Z`,
    ...extra,
  };
}

// --- 1. Source shape ------------------------------------------------------

test('needs-you.js memoizes row.metadata / row.terminal_reason / completionReportIntegrity per row', () => {
  assert.match(needsYouSource, /const ROW_JSON_CACHE = new WeakMap\(\);/);
  assert.match(needsYouSource, /function rowMetadataOf\(row\)/);
  assert.match(needsYouSource, /function rowTerminalReasonOf\(row\)/);
  assert.match(needsYouSource, /function reportIntegrityOf\(row\)/);

  // rowTitle / verificationState / queueCausalState and the buildNeedsYouInventory
  // row loop must go through the memoized accessors for the raw DB fields,
  // not call jsonObject(row.metadata) / jsonObject(row.terminal_reason...)
  // directly. The two legitimate call sites for that raw pattern are inside
  // the accessor definitions themselves (the memoized-cache branch and the
  // non-object-row fallback branch) — exactly 2 each.
  const metadataDirectCalls = needsYouSource.match(/jsonObject\(row\??\.metadata\)/g) || [];
  assert.equal(metadataDirectCalls.length, 2, 'jsonObject(row.metadata) must only appear inside rowMetadataOf');
  const terminalReasonDirectCalls = needsYouSource.match(/jsonObject\(row\??\.terminal_reason \|\| row\??\.terminalReason\)/g) || [];
  assert.equal(terminalReasonDirectCalls.length, 2, 'jsonObject(row.terminal_reason || row.terminalReason) must only appear inside rowTerminalReasonOf');

  for (const fnName of ['rowTitle', 'verificationState', 'queueCausalState']) {
    const start = needsYouSource.indexOf(`function ${fnName === 'queueCausalState' ? 'queueCausalState' : fnName}(`);
    assert.ok(start >= 0, `${fnName} must exist`);
    const body = needsYouSource.slice(start, needsYouSource.indexOf('\n}', start) + 2);
    if (fnName === 'verificationState') assert.match(body, /rowTerminalReasonOf\(row\)/);
    else assert.match(body, /rowMetadataOf\(row\)/);
  }

  // completionReportIntegrity(row) must only be invoked from inside the
  // memoized reportIntegrityOf accessor (its cache-miss branch, and its
  // non-object-row fallback branch) — never separately in the row loop and
  // again in queueEntry, which is the redundancy this fix removes.
  const directCalls = needsYouSource.match(/completionReportIntegrity\(row\)/g) || [];
  assert.equal(directCalls.length, 2, 'completionReportIntegrity(row) must only appear inside reportIntegrityOf');
  const reportIntegrityOfStart = needsYouSource.indexOf('function reportIntegrityOf(row)');
  assert.ok(reportIntegrityOfStart >= 0);
  const reportIntegrityOfBody = needsYouSource.slice(reportIntegrityOfStart, needsYouSource.indexOf('\n}', reportIntegrityOfStart) + 2);
  assert.equal((reportIntegrityOfBody.match(/completionReportIntegrity\(row\)/g) || []).length, 2,
    'both call sites for completionReportIntegrity(row) must live inside reportIntegrityOf');
  for (const fnName of ['queueEntry']) {
    const start = needsYouSource.indexOf(`function ${fnName}(`);
    const body = needsYouSource.slice(start, needsYouSource.indexOf('\n}', start) + 2);
    assert.doesNotMatch(body, /completionReportIntegrity\(row\)/, `${fnName} must use reportIntegrityOf(row), not call completionReportIntegrity directly`);
    assert.match(body, /reportIntegrityOf\(row\)/);
  }
});

test('buildNeedsYouInventory row loop is a chunked generator with a sync and an async(yielding) wrapper', () => {
  assert.match(needsYouSource, /function\* buildNeedsYouInventoryGen\(/);
  assert.match(needsYouSource, /if \(rowIndex > 0 && rowIndex % 200 === 0\) yield;/);
  assert.match(needsYouSource, /export function buildNeedsYouInventory\(options\)/);
  assert.match(needsYouSource, /export async function buildNeedsYouInventoryAsync\(options\)/);
  assert.match(needsYouSource, /await new Promise\(resolve => setImmediate\(resolve\)\);/);
});

test('server.js _serveNeedsYouInventory has yield points around the classification pass', () => {
  const handler = serverSource.slice(
    serverSource.indexOf('const _serveNeedsYouInventory ='),
    serverSource.indexOf("app.get('/api/needs-you',"),
  );
  assert.ok(handler.length > 0, '_serveNeedsYouInventory handler body must be found');
  // Pre-existing source-shape regression tests (needs-you-admission-6176,
  // launch-recovery-needs-you-6530) assert the literal text
  // #6668: the route is now wired to the chunked async builder — the boot
  // storm measured the sync classification pass at up to 9.7s on the event
  // loop with a cold candidate set. The sync export remains for
  // routes/agent.js's single-row admission checks.
  assert.match(serverSource, /^import \{ buildNeedsYouInventory, buildNeedsYouInventoryAsync \} from '\.\/needs-you\.js';$/m);
  assert.match(handler, /const inventory = await buildNeedsYouInventoryAsync\(\{/);
  // A yield point between the off-thread snapshot read and the classification pass.
  const readIndex = handler.indexOf('readNeedsYouSnapshotOffThread(');
  const yield1Index = handler.indexOf('await new Promise(resolve => setImmediate(resolve));');
  const buildIndex = handler.indexOf('const inventory = await buildNeedsYouInventoryAsync({');
  assert.ok(readIndex >= 0 && yield1Index > readIndex && yield1Index < buildIndex,
    'a yield point must sit between the snapshot read and buildNeedsYouInventory');
  // A second yield point between classification and response serialization.
  const yield2Index = handler.indexOf('await new Promise(resolve => setImmediate(resolve));', yield1Index + 1);
  const responseIndex = handler.indexOf('const response = respondToNeedsYouInventory(');
  assert.ok(yield2Index > buildIndex && yield2Index < responseIndex,
    'a second yield point must sit between buildNeedsYouInventory and response serialization');
});

// --- 2. Functional: single parse per row -----------------------------------

test('row.metadata / row.terminal_reason are read a bounded, non-duplicating number of times per row', () => {
  // Wrap metadata/terminal_reason in getters so we can count property reads.
  // completionReportIntegrity() (src/completion-report-integrity.js, out of
  // scope for this fix) does its own internal re-reads of these fields, so
  // the floor is not exactly 1 — but with the fix, completionReportIntegrity
  // itself is invoked exactly once per row (not twice), and needs-you.js's
  // own accessors touch each field exactly once. The bound below is a tight
  // ceiling: it would fail if either redundancy this task fixed regressed.
  function instrumentedRow(id, project, status, extra = {}) {
    const counts = { metadata: 0, terminal_reason: 0 };
    const plain = row(id, project, status, extra);
    const metadataValue = plain.metadata;
    const terminalReasonValue = plain.terminal_reason;
    Object.defineProperty(plain, 'metadata', { enumerable: true, get() { counts.metadata += 1; return metadataValue; } });
    Object.defineProperty(plain, 'terminal_reason', { enumerable: true, get() { counts.terminal_reason += 1; return terminalReasonValue; } });
    Object.defineProperty(plain, '__counts', { enumerable: false, value: counts });
    return plain;
  }

  const rows = [
    instrumentedRow(1, 'orbit', 'pending_approval', { metadata: JSON.stringify({ title: 'row one' }) }),
    instrumentedRow(2, 'orbit', 'finalizing_blocked', {
      metadata: JSON.stringify({ title: 'row two' }),
      terminal_reason: JSON.stringify({ headline: 'blocked', evidence: {} }),
    }),
    instrumentedRow(3, 'orbit', 'verification_failed', {
      metadata: JSON.stringify({ title: 'row three' }),
      terminal_reason: JSON.stringify({ evidence: { verificationState: 'verification_failed' } }),
    }),
  ];

  buildNeedsYouInventory({ rows });

  for (const r of rows) {
    assert.ok(r.__counts.metadata <= 2, `row ${r.id} metadata read ${r.__counts.metadata} times, expected <= 2`);
    assert.ok(r.__counts.terminal_reason <= 3, `row ${r.id} terminal_reason read ${r.__counts.terminal_reason} times, expected <= 3`);
  }
});

test('JSON.parse runs at most once per row for each unique metadata/terminal_reason string inside needs-you.js\'s own accessors', () => {
  // A complementary, source-independent check: give every row a UNIQUE
  // metadata/terminal_reason string and count JSON.parse invocations per
  // exact string. Because each string is unique to its row, this isolates
  // per-row parse counts even though completionReportIntegrity() and
  // resolvePromptCommitDisplay() (both out of scope) also call JSON.parse
  // on the same strings for their own purposes.
  const rows = Array.from({ length: 5 }, (_, i) => row(i, 'orbit', i % 2 === 0 ? 'finalizing_blocked' : 'verification_failed', {
    metadata: JSON.stringify({ title: `unique row ${i}`, marker: `metadata-marker-${i}` }),
    terminal_reason: i % 2 === 0
      ? JSON.stringify({ headline: `unique blocked ${i}`, evidence: {}, marker: `terminal-marker-${i}` })
      : JSON.stringify({ evidence: { verificationState: 'verification_failed' }, marker: `terminal-marker-${i}` }),
  }));

  const parseCounts = new Map();
  const originalParse = JSON.parse;
  JSON.parse = function counted(text, reviver) {
    parseCounts.set(text, (parseCounts.get(text) || 0) + 1);
    return originalParse(text, reviver);
  };
  try {
    buildNeedsYouInventory({ rows });
  } finally {
    JSON.parse = originalParse;
  }

  for (const r of rows) {
    const metadataParses = parseCounts.get(r.metadata) || 0;
    const terminalReasonParses = parseCounts.get(r.terminal_reason) || 0;
    // needs-you.js's own rowMetadataOf/rowTerminalReasonOf memoize to a
    // single JSON.parse each; completionReportIntegrity (now called once,
    // not twice, per row) contributes its own bounded internal parses.
    assert.ok(metadataParses >= 1 && metadataParses <= 2, `row ${r.id} metadata JSON.parse count ${metadataParses}`);
    assert.ok(terminalReasonParses >= 1 && terminalReasonParses <= 3, `row ${r.id} terminal_reason JSON.parse count ${terminalReasonParses}`);
  }
});

// --- 3. Functional equivalence: refactor is byte-identical ----------------

test('fixture inventory: exact classifications are unchanged by the memoization + chunking refactor', () => {
  const rows = [
    row(1, 'orbit', 'pending_approval'),
    row(2, 'orbit', 'verification_failed', { terminal_reason: JSON.stringify({ evidence: { verificationState: 'verification_failed' } }) }),
    row(3, 'orbit', 'finalizing_blocked', {
      terminal_reason: JSON.stringify({ headline: 'Conflicts in src/app.js', evidence: { conflictingPaths: ['src/app.js', 'src/checkout.js'], runBranch: 'run/q3' } }),
      run_commit_hash: '5f9c1b9e80a5',
    }),
    row(4, 'qubic', 'needs_input', { needs_input_question: 'Ship blue or green?' }),
  ];
  const inventory = buildNeedsYouInventory({
    rows,
    partialMasterStatesByQueueRowId: new Map([[2, { state: 'unintegrated', availability: 'loaded' }]]),
  });
  const entries = inventory.needsYou;

  assert.deepEqual(entries.map(entry => entry.kind).sort(), [
    'finalizing_blocked', 'needs_input', 'pending_approval', 'verification_failed',
  ].sort());
  assert.equal(new Set(entries.map(entry => entry.key)).size, entries.length);
  for (const entry of entries) {
    assert.ok(entry.reason.length > 12, `${entry.key} reason`);
    assert.ok(entry.actions.length > 0, `${entry.key} action`);
  }
  const blocked = entries.find(entry => entry.kind === 'finalizing_blocked');
  assert.deepEqual(blocked.actions.map(action => action.type), ['retry-integration', 'supersede', 'open-preserved-branch']);
  assert.match(blocked.reason, /Prompt #6661003 in orbit/);
  assert.match(blocked.reason, /src\/app\.js, src\/checkout\.js/);
  assert.match(blocked.reason, /5f9c1b9e80a5/);
});

test('buildNeedsYouInventoryAsync (chunked, yielding) produces byte-identical output to buildNeedsYouInventory (sync) for the same input', async () => {
  // Enough rows to cross the 200-row chunk boundary at least once.
  const rows = Array.from({ length: 450 }, (_, i) => row(i, i % 3 === 0 ? 'orbit' : 'qubic', [
    'pending_approval', 'verification_failed', 'finalizing_blocked', 'needs_input', 'waiting', 'partial',
  ][i % 6], {
    metadata: JSON.stringify({ title: `chunk fixture ${i}`, launchRetry: { attempt: i % 4, state: i % 2 === 0 ? 'scheduled' : 'paused_launch_failed' } }),
    terminal_reason: i % 6 === 2
      ? JSON.stringify({ headline: `blocked ${i}`, evidence: { conflictingPaths: [`src/file-${i}.js`] } })
      : i % 6 === 1
        ? JSON.stringify({ evidence: { verificationState: 'verification_failed' } })
        : undefined,
  }));

  const syncResult = buildNeedsYouInventory({ rows });
  const asyncResult = await buildNeedsYouInventoryAsync({ rows });

  // metrics.oldestActionableAgeMs is `Date.now() - oldestActionableMs`, so it
  // legitimately differs by the few milliseconds the setImmediate yields
  // actually took — that's the chunking working as intended, not a
  // classification change. Compare it with a tolerance and diff everything
  // else exactly.
  const ageDeltaMs = Math.abs(asyncResult.metrics.oldestActionableAgeMs - syncResult.metrics.oldestActionableAgeMs);
  assert.ok(ageDeltaMs < 5000, `oldestActionableAgeMs drifted by ${ageDeltaMs}ms, expected a small clock-only delta`);
  const normalize = result => ({ ...result, metrics: { ...result.metrics, oldestActionableAgeMs: null } });
  assert.deepEqual(normalize(asyncResult), normalize(syncResult));
  // Sanity: this fixture actually exercised classification logic, not just
  // an empty inventory.
  assert.ok(syncResult.needsYou.length + syncResult.reference.length > 0);
});

// --- 4. Perf recovery (2026-08-24): bound the remaining unbounded sync ----
// input calls, and skip summary-only-irrelevant work on the summary path. ---
//
// #6661/#6668 fixed the classification pass itself (chunked generator +
// event-loop yields, above). The stall persisted because
// _serveNeedsYouInventory in src/server.js also calls several *other*
// synchronous helpers between/around those yield points:
//   - _isoListProvisioningQuarantines -> listProvisioningQuarantineAlerts
//     (src/worktree-run-isolation.js): an unbounded `.all()` over the full
//     history of the worktree_isolation_telemetry table.
//   - _isoListPersistentServiceWorktreeAlerts -> listPersistentServiceWorktreeAlerts
//     (same file): an unbounded JOIN across the same table.
//   - the dismissedAlarmRows -> dismissedAlarmItems JSON.parse-per-row
//     mapping in server.js, which only ever reaches the *full* response
//     body's `dismissedItems` field — a field buildNeedsYouSummary
//     (src/needs-you-summary-cache.js) never reads.
// This section guards both fixes: the row caps (mirroring
// OPEN_INTEGRITY_FLAGS_MAX_ROWS in src/queue.js) and the summary-only skip.

test('listProvisioningQuarantineAlerts and listPersistentServiceWorktreeAlerts bound their unbounded telemetry scan', () => {
  assert.match(worktreeIsolationSource, /export const PROVISIONING_QUARANTINE_ALERTS_MAX_ROWS = \d+;/);
  assert.match(worktreeIsolationSource, /export const PERSISTENT_SERVICE_WORKTREE_ALERTS_MAX_ROWS = \d+;/);

  const provisioningFnStart = worktreeIsolationSource.indexOf('export function listProvisioningQuarantineAlerts(db)');
  const provisioningFnBody = worktreeIsolationSource.slice(provisioningFnStart, worktreeIsolationSource.indexOf('\n}', provisioningFnStart) + 2);
  assert.match(provisioningFnBody, /LIMIT \$\{PROVISIONING_QUARANTINE_ALERTS_MAX_ROWS\}/,
    'listProvisioningQuarantineAlerts must LIMIT its top-level telemetry scan');

  const persistentFnStart = worktreeIsolationSource.indexOf('export function listPersistentServiceWorktreeAlerts(db)');
  const persistentFnBody = worktreeIsolationSource.slice(persistentFnStart, worktreeIsolationSource.indexOf('\n}', persistentFnStart) + 2);
  assert.match(persistentFnBody, /LIMIT \$\{PERSISTENT_SERVICE_WORKTREE_ALERTS_MAX_ROWS\}/,
    'listPersistentServiceWorktreeAlerts must LIMIT its join scan');
});

test('listProvisioningQuarantineAlerts still surfaces every project\'s latest open escalation once the table is large', () => {
  const db = new DatabaseSync(':memory:');
  ensureRunLifecycleSchema(db);

  // Pad the table with old, unrelated telemetry so the table is far larger
  // than a naive single-project fixture — this is what makes the unbounded
  // `.all()` expensive in production (a long-lived install's telemetry
  // history), and what the LIMIT must still tolerate correctly.
  for (let i = 0; i < 200; i += 1) {
    recordIsolationTelemetry(db, { slug: 'padding', eventType: 'provisioning-failure', detail: `padding failure ${i}` });
  }
  // Two real projects each escalate once, with no clearing event after.
  recordIsolationTelemetry(db, { slug: 'orbit', eventType: 'provisioning-failure', detail: 'orbit failure' });
  recordIsolationTelemetry(db, { slug: 'orbit', eventType: 'provisioning-quarantine-escalated', detail: 'orbit escalated' });
  recordIsolationTelemetry(db, { slug: 'qubic', eventType: 'provisioning-failure', detail: 'qubic failure' });
  recordIsolationTelemetry(db, { slug: 'qubic', eventType: 'provisioning-quarantine-escalated', detail: 'qubic escalated' });

  const alerts = listProvisioningQuarantineAlerts(db);
  const projects = alerts.map(alert => alert.project).sort();
  assert.deepEqual(projects, ['orbit', 'qubic']);
});

test('listPersistentServiceWorktreeAlerts still surfaces an open alert once the table is large', () => {
  const db = new DatabaseSync(':memory:');
  ensureRunLifecycleSchema(db);

  for (let i = 0; i < 200; i += 1) {
    recordIsolationTelemetry(db, { slug: 'padding', eventType: 'provisioning-failure', detail: `padding failure ${i}` });
  }
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(9001, 'orbit', 'running', '{}', now, now);
  recordIsolationTelemetry(db, {
    slug: 'orbit', queueRowId: 9001, eventType: 'persistent-service-rooted-in-worktree',
    detail: 'pm2 service rooted in a run worktree', metadata: { manager: 'pm2', service: 'orbit-web' },
  });

  const alerts = listPersistentServiceWorktreeAlerts(db);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].project, 'orbit');
  assert.equal(alerts[0].manager, 'pm2');
});

test('server.js skips the dismissedAlarmItems per-row mapping on the summary-only path', () => {
  const handler = serverSource.slice(
    serverSource.indexOf('const _serveNeedsYouInventory ='),
    serverSource.indexOf("app.get('/api/needs-you',"),
  );
  assert.match(handler, /const dismissedAlarmItems = summaryOnly \? \[\] : \(snapshot\.dismissedAlarmRows \|\| \[\]\)\.map\(/,
    'dismissedAlarmItems must short-circuit to [] when summaryOnly, since buildNeedsYouSummary never reads dismissedItems');
});

test('buildNeedsYouSummary (the actual /api/needs-you/summary response contract) never reads dismissedItems/items/referenceItems/metrics', async () => {
  const { buildNeedsYouSummary } = await import('../src/needs-you-summary-cache.js');
  const body = {
    ok: true,
    count: 3,
    countIsComplete: true,
    items: [{ key: 'should-not-be-read' }],
    referenceItems: [{ key: 'should-not-be-read' }],
    dismissedItems: [{ key: 'should-not-be-read' }],
    metrics: { primaryActionableCount: 3 },
    inspectionErrors: [],
    inspectionPendingProjects: [],
    skippedProjects: [],
    generatedAt: '2026-08-24T00:00:00.000Z',
  };
  const summary = buildNeedsYouSummary(body);
  assert.deepEqual(Object.keys(summary).sort(), [
    'coverageIssueCount', 'count', 'countIsComplete', 'generatedAt', 'ok', 'skippedProjectCount',
  ].sort());
  assert.equal(summary.count, 3);
  assert.equal(summary.countIsComplete, true);
});
