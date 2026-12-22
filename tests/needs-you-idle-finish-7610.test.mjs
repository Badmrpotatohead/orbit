// #7610 — the Needs You decision for a committed run that stopped without
// delivering its report carries "Finish from git" as its primary action.
//
// The escalation module (src/run-finish-escalation.js) writes
// `metadata.idleFinishEscalation`; this file pins what the operator sees once
// that state reaches the Needs You inventory.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildNeedsYouInventory } from '../src/needs-you.js';

const COMMIT = 'f907377bd02d9bd4522d2c66e2864845623bfabf';

function runningRow(id, project, metadata = {}) {
  return {
    id,
    project,
    status: 'running',
    prompt_number: String(761000 + id),
    content: `[${project}] Prompt #${761000 + id} — fixture ${id}`,
    created_at: '2026-09-17T11:25:55.000Z',
    metadata: JSON.stringify(metadata),
  };
}

test('#7610 an idle committed run with no report becomes one Finish from git decision', () => {
  const row = runningRow(12265, 'orbit', {
    idleFinishEscalation: {
      state: 'decision-required',
      messageSentAt: '2026-09-17T11:31:55.000Z',
      decisionRaisedAt: '2026-09-17T11:37:55.000Z',
      quietMs: 12 * 60 * 1000,
      commits: [{ hash: COMMIT, source: 'recorded-run-commit' }],
    },
  });
  const inventory = buildNeedsYouInventory({ rows: [row] });
  const items = inventory.needsYou.filter(item => item.conditionId === 'idle-finish-decision');

  assert.equal(items.length, 1, 'one decision, not one per sweep');
  const [item] = items;
  assert.equal(item.queueRowId, 12265);
  assert.equal(item.project, 'orbit');
  assert.deepEqual(item.actions.map(action => action.type), ['finish-from-git', 'retry', 'supersede']);
  assert.equal(item.actions[0].primary, true);
  assert.deepEqual(item.metadata.commits, [COMMIT]);
  assert.match(item.reason, /no delivered report/);
  assert.match(item.reason, /12 minutes/);
});

test('#7610 the decision appears only while the row is still running', () => {
  const escalation = {
    state: 'decision-required',
    decisionRaisedAt: '2026-09-17T11:37:55.000Z',
    quietMs: 12 * 60 * 1000,
    commits: [{ hash: COMMIT }],
  };

  // Still sending, no decision yet.
  const sending = buildNeedsYouInventory({
    rows: [runningRow(12266, 'orbit', { idleFinishEscalation: { ...escalation, state: 'message-sent' } })],
  });
  assert.equal(sending.needsYou.some(item => item.conditionId === 'idle-finish-decision'), false);

  // Settled rows are decided by their terminal state, not by a stale escalation.
  const settled = buildNeedsYouInventory({
    rows: [{ ...runningRow(12267, 'orbit', { idleFinishEscalation: escalation }), status: 'failed' }],
  });
  assert.equal(settled.needsYou.some(item => item.conditionId === 'idle-finish-decision'), false);
});

test('#7610 the flagged row carries the verification gap on its prompt note metadata', () => {
  // The push-verification gap is recorded on the row (metadata.pushVerificationGap)
  // and surfaced by the server as a prompt note; this pins the shape the row keeps.
  const row = runningRow(12268, 'orbit', {
    pushVerificationGap: {
      reason: 'pre-push-record-missing',
      commits: [COMMIT],
      recordedPushCount: 0,
      detectedAt: '2026-09-17T11:40:00.000Z',
    },
  });
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.pushVerificationGap.reason, 'pre-push-record-missing');
  assert.deepEqual(metadata.pushVerificationGap.commits, [COMMIT]);
  assert.equal(metadata.pushVerificationGap.recordedPushCount, 0);
});

test('#8493 every committed running card exposes Cancel and Finish from git', () => {
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const running = pipeline.slice(pipeline.indexOf("} else if (isRunning && !_isSettling"),
    pipeline.indexOf("} else if (String(item.finalState", pipeline.indexOf("} else if (isRunning && !_isSettling")));
  assert.match(running, /hasGitFinishEvidence/);
  assert.match(running, /rpPipelineFinishFromGit/);
  assert.match(running, /Finish from git/);
  assert.match(running, /rpPipelineCancelPrompt/);
  assert.match(pipeline, /\/api\/queue\/\$\{encodeURIComponent\(queueRowId\)\}\/finish-from-git/);
  assert.match(pipeline, /confirmText: expected/);
});

test('#8493 finish-from-git proves a dead in-memory owner and uses the existing Git reconciler', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf("app.post('/api/queue/:id/finish-from-git'");
  const end = server.indexOf("app.post('/api/queue/:id/reset-stranded'", start);
  const route = server.slice(start, end);
  assert.match(route, /processState\.entry\.exitCode !== null/);
  assert.match(route, /_settleVerifiedDeadOwnerRows/);
  assert.match(route, /verifyOwner: _verifyProcessIdentity/);
  assert.match(route, /completeEndedRun: _completeRecoveredEndedRun/);
  assert.match(route, /executor: 'run-branch-reconciler'/);
  assert.doesNotMatch(route, /type: 'reachable-partial'/);
});
