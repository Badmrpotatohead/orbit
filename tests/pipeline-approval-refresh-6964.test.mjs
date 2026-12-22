import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

import {
  buildDispatchApprovalProjection,
  resolveDispatchApproval,
} from '../src/dispatch-approval-authority.js';
import {
  currentApprovalDecision,
  currentlyApprovable,
} from '../orbit-mobile/src/components/mobile/pipelineApprovalState.js';
import { publishQueueSnapshot } from '../orbit-mobile/src/components/mobile/pipelineQueueSnapshot.js';
import { createPipelineRefreshSingleFlight } from '../orbit-mobile/src/components/mobile/pipelineRefreshSingleFlight.js';
import pipelineActionPolicy from '../src/modules/pipeline-action-policy.cjs';

const pipelineSource = readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8');
const apiSource = readFileSync(new URL('../orbit-mobile/src/services/api.ts', import.meta.url), 'utf8');

test('#6964 canonical approvable decision excludes approved and non-dispatchable lifecycle rows', () => {
  const missing = { eligible: false, reason: 'approval_receipt_missing', authority: 'missing' };
  assert.equal(currentlyApprovable({ status: 'pending_approval', dispatchEligibility: missing }), true);
  assert.equal(currentlyApprovable({ status: 'pending', dispatchEligibility: missing }), true);
  // #7646 — a row re-parked to pending_approval (stable provisioning failure,
  // operator Reset) keeps its prior receipt's authority but still needs a
  // fresh decision: status pending_approval/pending_review can only coexist
  // with an authoritative receipt in exactly that re-park case, since
  // approveQueueRow always advances status past pending_approval in the same
  // transaction as minting the receipt.
  assert.equal(currentlyApprovable({ status: 'pending_approval', dispatchEligibility: { eligible: true, authority: 'human_approved' } }), true);
  assert.equal(currentlyApprovable({ status: 'pending', dispatchEligibility: { eligible: true, authority: 'human_approved' } }), false);
  assert.equal(currentlyApprovable({ status: 'waiting', dispatchEligibility: { eligible: true, authority: 'human_approved' } }), false);

  for (const status of [
    'completed', 'failed', 'cancelled', 'superseded', 'finalizing_blocked',
    'evidence_conflict', 'running', 'launching', 'waiting', 'stuck',
  ]) {
    const decision = currentApprovalDecision({ status, dispatchEligibility: missing });
    assert.equal(decision.showApprovalControls, false, `${status} must not show approval controls`);
    assert.equal(decision.showApprovalWarning, false, `${status} must not show an approval warning`);
  }

  for (const status of ['pending_approval', 'pending_review', 'pending', 'queued', 'retrying', 'completed', 'failed', 'superseded']) {
    const entry = { status, queueRowId: 1, dispatchEligibility: missing };
    assert.equal(
      currentlyApprovable(entry),
      pipelineActionPolicy.evaluatePipelineAction('approve', entry).allowed,
      `${status} must use the shared desktop/server lifecycle policy`,
    );
  }
});

test('#6964 presentation-only approval copy cannot authorize and rejected receipts project honestly', () => {
  const row = {
    id: 91,
    project: 'orbit',
    content: '[Orbit] Prompt #6964 — fixture',
    status: 'pending',
    expected_outcome: 'commit',
    metadata: '{}',
    approval_policy_version: 1,
  };
  const resolution = resolveDispatchApproval(row, { events: [] });
  assert.equal(resolution.authority, 'missing');
  assert.equal(resolution.receipt, null);

  const displayOnly = currentApprovalDecision({
    status: 'pending',
    approvalProvenance: 'Approved by Chris - Dashboard',
    dispatchEligibility: { eligible: false, reason: 'approval_receipt_missing', authority: 'missing' },
  });
  assert.equal(displayOnly.authoritativeApproved, false);
  assert.equal(displayOnly.showApprovalProvenance, false);

  const rejectedReceipt = {
    id: 'receipt-stale',
    event_type: 'approved',
    actor: 'operator',
    surface: 'dashboard',
    approved_at: '2026-08-31T12:00:00.000Z',
  };
  const projection = buildDispatchApprovalProjection({
    authority: 'stale',
    reason: 'approval_receipt_stale',
    receipt: rejectedReceipt,
  });
  assert.equal(projection.dispatchEligibility.eligible, false);
  assert.equal(projection.approvalProvenance, null);
  assert.equal(projection.approvalReconciliation.state, 'stale');
  assert.match(projection.approvalReconciliation.message, /previous approval no longer matches/i);
});

test('#6964 queue first paint precedes delayed enrichment and stale snapshots cannot win', async () => {
  let visible = [];
  let releaseEnrichment;
  const enrichment = new Promise((resolve) => { releaseEnrichment = resolve; });
  let enrichmentFinished = false;

  const published = publishQueueSnapshot(
    { dataVersion: 12, entries: [{ id: 'approved', status: 'pending' }] },
    11,
    (entries) => { visible = entries; },
    async () => { await enrichment; enrichmentFinished = true; },
  );
  assert.equal(published.applied, true);
  assert.deepEqual(visible.map((entry) => entry.id), ['approved']);
  assert.equal(enrichmentFinished, false, 'queue cards paint without awaiting enrichment');

  const stale = publishQueueSnapshot(
    { dataVersion: 10, entries: [{ id: 'stale-unapproved', status: 'pending_approval' }] },
    published.dataVersion,
    (entries) => { visible = entries; },
    () => {},
  );
  assert.equal(stale.applied, false);
  assert.deepEqual(visible.map((entry) => entry.id), ['approved']);

  releaseEnrichment();
  await enrichment;
  await Promise.resolve();
  assert.equal(enrichmentFinished, true);

  publishQueueSnapshot(
    { dataVersion: 13, entries: [{ id: 'still-visible', status: 'pending' }] },
    published.dataVersion,
    (entries) => { visible = entries; },
    async () => { throw new Error('optional enrichment unavailable'); },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(visible.map((entry) => entry.id), ['still-visible'], 'failed enrichment never blanks cards');
});

test('#6964 PWA refresh/SSE implementation is single-flight, non-blanking, and cache-busted', async () => {
  let calls = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  const releases = [];
  const coordinator = createPipelineRefreshSingleFlight(() => {
    calls += 1;
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    return new Promise((resolve) => {
      releases.push(() => {
        concurrent -= 1;
        resolve(true);
      });
    });
  });

  const first = coordinator.refresh({ manual: true, fresh: true });
  const joined = coordinator.refresh({ manual: true, fresh: true });
  coordinator.refresh({ fresh: true });
  assert.strictEqual(joined, first);
  await Promise.resolve();
  assert.equal(calls, 1);
  releases.shift()();
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2, 'rapid refreshes coalesce into one trailing request');
  assert.equal(maxConcurrent, 1, 'refresh requests never overlap');
  releases.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(coordinator.isInFlight(), false);

  let retryAttempts = 0;
  const retryable = createPipelineRefreshSingleFlight(async () => {
    retryAttempts += 1;
    if (retryAttempts === 1) throw new Error('temporary refresh failure');
    return true;
  });
  await assert.rejects(retryable.refresh({ manual: true }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await retryable.refresh({ manual: true }), true, 'refresh remains retryable after failure');

  assert.match(pipelineSource, /createPipelineRefreshSingleFlight\(runQueueFetch\)/);
  assert.match(pipelineSource, /setEntries\(freshEntries\)[\s\S]{0,180}loadEnrichment/);
  assert.doesNotMatch(pipelineSource, /setEntries\(\[\]\)[\s\S]{0,300}(?:manual|refreshing)/);
  assert.match(pipelineSource, /aria-label="Refresh Pipeline"/);
  assert.match(pipelineSource, /aria-busy=\{refreshing\}/);
  assert.match(pipelineSource, /min-h-\[44px\][\s\S]{0,800}Pause queue/);
  assert.match(pipelineSource, /queueDataVersionRef\.current = Math\.max\(queueDataVersionRef\.current, dataVersion\)/);
  assert.match(apiSource, /refresh=\$\{encodeURIComponent\(String\(Date\.now\(\)\)\)\}/);
  assert.match(apiSource, /cache: options\.fresh \? 'no-store'/);
});

test('#6964 a Dashboard-route approval is the PWA authority, survives reopen, and is idempotent', async (t) => {
  const root = join(tmpdir(), `orbit-approval-6964-${randomUUID()}`);
  const configDir = join(root, '.orbit');
  mkdirSync(configDir, { recursive: true });
  process.env.ORBIT_CONFIG_DIR = configDir;
  process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    settings: { nodeName: 'ChrisPC' },
    projects: {
      orbit: { path: root, completion_log: 'COMPLETION_LOG.md', settings: { dispatchWithoutHumanApproval: false } },
    },
  }));

  const { buildQueueAllPayload } = await import('../src/queue-all-builder.js');
  const queue = await import('../src/queue.js');
  await queue.initQueue();
  const { mountQueueRoutes } = await import('../src/routes/queue.js');
  let approveHandler;
  const events = [];
  mountQueueRoutes({
    app: {
      get() {}, patch() {}, put() {}, delete() {},
      post(path, ...callbacks) {
        if (path === '/queue/:project/:id/approve') approveHandler = callbacks.at(-1);
      },
    },
    config: { projects: { orbit: { path: root, completion_log: 'COMPLETION_LOG.md' } }, settings: {}, modelTiers: {} },
    requireLocalhost() {}, requireLocalhostOrToken() {}, requireLocalhostOrTokenOrSivantsJwt() {},
    activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(),
    broadcastDeployEvent(event) { events.push(event); },
    spawnClaudeCode() {}, markDashboardReady() {},
    isPromptShipped() { return false; }, hasCompletionLogEntry() { return false; },
    parsePromptNumber(content) { return String(content || '').match(/#(\d+)/)?.[1] || null; },
    shouldEscalateLowPromptReview() { return false; },
    getExecutionSlotStatus() {
      return {
        available: true, constraint: null,
        project: { occupied: 0, limit: 3, available: true },
        global: { occupied: 0, limit: 4, available: true },
      };
    },
  });
  assert.equal(typeof approveHandler, 'function');

  const id = queue.enqueue('orbit', '[Orbit] Prompt #6964 — PC/PWA fixture\ncomplexity: high', null, 'pending_approval');
  const invoke = async () => {
    let statusCode = 200;
    let body;
    await approveHandler({
      params: { project: 'orbit', id: String(id) }, body: {},
      headers: {
        host: 'localhost:4853', origin: 'http://localhost:4853',
        'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors',
        'x-orbit-surface': 'dashboard', 'x-orbit-actor': 'operator',
      },
    }, {
      status(code) { statusCode = code; return this; },
      json(value) { body = value; return this; },
    });
    return { statusCode, body };
  };

  const first = await invoke();
  assert.equal(first.statusCode, 200);
  const db = queue.getDb();
  const persisted = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  const pwaPayload = JSON.parse(buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows: [structuredClone(persisted)], total: 1 }) },
    params: { showAll: true, activeOnly: false, days: 1, limit: 200 },
    config: {
      projects: {
        orbit: {
          path: root,
          completion_log: 'COMPLETION_LOG.md',
          settings: { dispatchWithoutHumanApproval: false },
        },
      },
    },
  }).body);
  const pwaEntry = pwaPayload.items.find((item) => Number(item.queueRowId) === id);
  assert.ok(pwaEntry, 'the approved row is present in the PWA queue projection');
  const pwaDecision = currentApprovalDecision(pwaEntry);
  assert.equal(pwaDecision.authoritativeApproved, true);
  assert.equal(pwaDecision.showApprovalControls, false);
  assert.match(pwaEntry.approvalProvenance, /Approved by Chris - Dashboard/);
  assert.ok(events.some((event) => event.type === 'queue:approval'), 'PC approval publishes the PWA SSE event');

  const second = await invoke();
  assert.equal(second.statusCode, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM queue_approval_receipts WHERE queue_row_id = ? AND event_type = 'approved'").get(id).count, 1);
  db.close();

  const require = createRequire(import.meta.url);
  const Database = require('better-sqlite3');
  const reopened = new Database(join(configDir, 'queue.db'));
  try {
    const reopenedRow = reopened.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    assert.equal(reopenedRow.approval_receipt_id, persisted.approval_receipt_id);
    assert.equal(resolveDispatchApproval(reopenedRow, { db: reopened }).authority, 'human_approved');
  } finally {
    reopened.close();
    delete process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP;
    delete process.env.ORBIT_CONFIG_DIR;
    rmSync(root, { recursive: true, force: true });
  }
});
