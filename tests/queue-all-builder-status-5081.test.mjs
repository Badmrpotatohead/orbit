import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { buildQueueAllPayload } from '../src/queue-all-builder.js';

const NOW = Date.parse('2026-07-12T12:00:00.000Z');

function buildItems(rows, activeProcesses = []) {
  const dbReader = { readSnapshot: () => ({ rows: structuredClone(rows), total: rows.length }) };
  return JSON.parse(buildQueueAllPayload({
    dbReader,
    activeProcesses,
    nowMs: NOW,
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
  }).body).items;
}

test('#7873 moved rows stay active until the receiving node reports a terminal relay outcome', () => {
  const rows = [
    {
      id: 78731,
      project: 'orbit',
      prompt_number: 7873,
      content: '[Orbit] Prompt #7873 — relay move',
      status: 'moved',
      metadata: JSON.stringify({ relayMove: { state: 'running', targetNodeLabel: 'Mac-mini' } }),
    },
    {
      id: 78732,
      project: 'orbit',
      prompt_number: 7874,
      content: '[Orbit] Prompt #7874 — relay move complete',
      status: 'moved',
      metadata: JSON.stringify({ relayMove: { state: 'completed', verdict: 'shipped', targetNodeLabel: 'Mac-mini', commit: 'abc123def' } }),
    },
    {
      id: 78733,
      project: 'orbit',
      prompt_number: 7875,
      content: '[Orbit] Prompt #7875 — relay move failed',
      status: 'moved',
      metadata: JSON.stringify({ relayMove: { state: 'failed', reason: 'remote runner exited 1', targetNodeLabel: 'Mac-mini' } }),
    },
  ];
  const byId = new Map(buildItems(rows).map(item => [item.queueRowId, item]));

  assert.deepEqual(
    [byId.get(78731).status, byId.get(78731).section, byId.get(78731).verdict, byId.get(78731).relayMoveOrigin],
    ['moved', 'running', null, true],
  );
  assert.deepEqual(
    [byId.get(78732).status, byId.get(78732).section, byId.get(78732).verdict],
    ['completed', 'history', 'shipped'],
  );
  assert.deepEqual(
    [byId.get(78733).status, byId.get(78733).section, byId.get(78733).verdict, byId.get(78733).relayMove.reason],
    ['failed', 'history', 'failed', 'remote runner exited 1'],
  );
});

test('#5209 canonical queue builder does not manufacture verdicts from legacy status fields', () => {
  const rows = [
    { id: 1, project: 'orbit', prompt_number: 7001, content: '[Orbit] Prompt #7001 — completed legacy', status: 'completed' },
    { id: 2, project: 'orbit', prompt_number: 7002, content: '[Orbit] Prompt #7002 — shipped legacy', status: 'shipped' },
    { id: 3, project: 'orbit', prompt_number: null, content: 'legacy row without prompt number', status: 'completed' },
    { id: 4, project: 'orbit', prompt_number: 7004, content: '[Orbit] Prompt #7004 — persisted failure', status: 'failed', terminal_reason: JSON.stringify({ finalState: 'FAILED', headline: 'persisted failure' }) },
    { id: 5, project: 'orbit', prompt_number: 7005, content: '[Orbit] Prompt #7005 — persisted partial', status: 'partial', terminal_reason: JSON.stringify({ finalState: 'PARTIAL', headline: 'persisted partial' }) },
    { id: 6, project: 'orbit', prompt_number: 7006, content: '[Orbit] Prompt #7006 — summary', status: 'completed', report_summary: 'Golden summary remains intact' },
  ];
  const byId = new Map(buildItems(rows).map(item => [item.queueRowId, item]));

  assert.equal(byId.get(1).status, 'failed');
  assert.equal(byId.get(1).finalState, 'WORK_NOT_COMMITTED');
  assert.equal(byId.get(2).status, 'completed');
  assert.equal(byId.get(3).status, 'failed');
  assert.equal(byId.get(4).status, 'failed');
  assert.equal(byId.get(5).status, 'partial');
  assert.equal(byId.get(6).reportSummary, 'Golden summary remains intact');
  assert.equal(byId.get(6).verdict, null);
  assert.equal(byId.get(6).status, 'failed');
});

test('#5081 named passthrough fields preserve persisted values without synthesizing status', () => {
  const terminalReason = { finalState: 'SHIPPED', evidence: { unrelatedCommitObserved: true } };
  const [item] = buildItems([{
    id: 20,
    project: 'orbit',
    prompt_number: 7020,
    content: '[Orbit] Prompt #7020 — passthrough fixture',
    status: 'completed',
    metadata: JSON.stringify({ depends_on: '7019', fallback_to: 'codex', fallback_model: 'gpt-5', retryRecovery: { recovered: true }, expectedOutcomeReason: 'Outcome: none — inferred (AUDIT: title)' }),
    terminal_reason: JSON.stringify(terminalReason),
    preflight_json: '{"ok":true}',
    pre_approved: 1,
    depends_on: '7018',
    retries: 2,
    launch_failure_count: 3,
    initial_head: 'head-before',
    initial_snapshot_id: 'snapshot-before',
    attempt_launch_snapshot_id: 'snapshot-attempt',
    commit_verified_hash: 'abc123',
    expected_outcome: 'none',
    review_reconcile_original: 'original review',
    sandbox_diff_stat: '2 files changed',
  }]);

  assert.deepEqual({
    preflight_json: item.preflight_json,
    preApproved: item.preApproved,
    preApprovedReason: item.preApprovedReason,
    dependsOn: item.dependsOn,
    retries: item.retries,
    launchFailureCount: item.launchFailureCount,
    liveProcess: item.liveProcess,
    initialHead: item.initialHead,
    initialSnapshotId: item.initialSnapshotId,
    attemptLaunchSnapshotId: item.attemptLaunchSnapshotId,
    attributableTaskCommit: item.attributableTaskCommit,
    expectedOutcome: item.expectedOutcome,
    unrelatedCommitObserved: item.unrelatedCommitObserved,
    fallbackTo: item.fallbackTo,
    fallbackModel: item.fallbackModel,
    retryRecovery: item.retryRecovery,
    reviewReconcileOriginal: item.reviewReconcileOriginal,
    sandboxDiffStat: item.sandboxDiffStat,
  }, {
    preflight_json: '{"ok":true}',
    preApproved: false,
    preApprovedReason: null,
    dependsOn: '7018',
    retries: 2,
    launchFailureCount: 3,
    liveProcess: null,
    initialHead: 'head-before',
    initialSnapshotId: 'snapshot-before',
    attemptLaunchSnapshotId: 'snapshot-attempt',
    attributableTaskCommit: 'abc123',
    expectedOutcome: 'none',
    unrelatedCommitObserved: true,
    fallbackTo: 'codex',
    fallbackModel: 'gpt-5',
    retryRecovery: { recovered: true },
    reviewReconcileOriginal: 'original review',
    sandboxDiffStat: '2 files changed',
  });
  assert.equal(item.status, 'completed');
});

test('#5247 fallback queue rows expose an original-number display label without changing numeric identity', () => {
  const rows = [
    { id: 9289, project: 'orbit', prompt_number: null, authoritative_prompt_number: 5224, fallback_attempt: 1, is_fallback: 1, content: '[Orbit] fallback attempt', status: 'failed' },
    { id: 9290, project: 'orbit', prompt_number: null, authoritative_prompt_number: 5245, fallback_attempt: 2, is_fallback: 1, content: '[Orbit] fallback attempt', status: 'failed' },
    { id: 9291, project: 'orbit', prompt_number: null, fallback_attempt: 1, is_fallback: 1, content: '[Orbit] fallback attempt', status: 'failed' },
    { id: 9292, project: 'orbit', prompt_number: 5225, content: '[Orbit] Prompt #5225 — normal prompt', status: 'pending' },
  ];
  const byId = new Map(buildItems(rows).map(item => [item.queueRowId, item]));

  assert.equal(byId.get(9289).displayPromptNumber, '5224b');
  assert.equal(byId.get(9290).displayPromptNumber, '5245c');
  assert.equal(byId.get(9289).promptNumber, 9289);
  assert.equal(byId.get(9290).promptNumber, 9290);
  assert.equal(byId.get(9291).displayPromptNumber, null);
  assert.equal(byId.get(9292).displayPromptNumber, null);
  assert.deepEqual(buildItems(rows).map(item => item.promptNumber), [5225, 9291, 9290, 9289]);
  const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboardSource, /const displayPromptNumber = item\.displayPromptNumber \|\| item\.promptNumber/);
  assert.match(dashboardSource, /#\$\{esc\(String\(displayPromptNumber\)\.trim\(\)\)\}/);
});

test('manual retry rows retain the canonical prompt number without inventing a retry suffix', () => {
  const [item] = buildItems([{
    id: 10141,
    project: 'imagestudio',
    parent_queue_row_id: 10135,
    prompt_number: null,
    authoritative_prompt_number: '703',
    fallback_attempt: 0,
    is_fallback: 0,
    content: '[Image Studio] #703 — retry',
    status: 'completed',
  }]);

  assert.equal(item.promptNumber, '703');
  assert.equal(item.displayPromptNumber, null);
});

test('a running row with a completed agent report is shown as verifying, not newly in flight', () => {
  const reportedCommit = '8c437aa636a99fe5a2c927d46139332e7a98726b';
  const [item] = buildItems([{
    id: 10141,
    project: 'imagestudio',
    prompt_number: null,
    authoritative_prompt_number: '703',
    parent_queue_row_id: 10135,
    content: '[Image Studio] #703 — retry',
    status: 'running',
    report_seen_at: '2026-07-12T11:59:00.000Z',
    report_status: 'Shipped',
    reported_commit_hash: reportedCommit,
  }], [{
    queueRowId: 10141,
    sessionId: 'imagestudio--q10141',
    pid: 40484,
    exitCode: null,
    startedAt: '2026-07-12T11:50:00.000Z',
    elapsed: 540,
  }]);

  assert.equal(item.status, 'verifying');
  assert.equal(item.verdict, null);
  assert.equal(item.id, 'queued-imagestudio-10141');
  assert.equal(item.reportedCommitHash, reportedCommit);
  assert.equal(item.commitVerifiedHash, null);
  assert.equal(item.promptNumber, '703');
  assert.deepEqual(item.liveProcess, { alive: true, pid: 40484 });
});

test('#5217 queue payload keeps fallback evidence separate until canonical settlement', () => {
  const commit = '8c437aa636a99fe5a2c927d46139332e7a98726b';
  const rows = [
    {
      id: 9237,
      project: 'orbit',
      prompt_number: 5210,
      authoritative_prompt_number: 5210,
      root_queue_row_id: 9237,
      content: '[Orbit] Prompt #5210 — fallback fixture',
      status: 'partial',
      terminal_reason: JSON.stringify({ state: 'PARTIAL', headline: 'Primary failed' }),
      model: 'gpt-5.6-sol',
    },
    {
      id: 9242,
      project: 'orbit',
      authoritative_prompt_number: 5210,
      root_queue_row_id: 9237,
      parent_queue_row_id: 9237,
      fallback_attempt: 1,
      is_fallback: 1,
      content: '[Orbit] fallback attempt',
      status: 'completed',
      report_status: 'shipped',
      commit_verified_hash: commit,
      has_verified_owned_task_commit: 1,
      model: 'claude-opus-4-8',
    },
    {
      id: 9300,
      project: 'orbit',
      prompt_number: 5211,
      root_queue_row_id: 9300,
      content: '[Orbit] Prompt #5211 — genuine failure',
      status: 'failed',
      terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'Still failed' }),
    },
  ];
  const byId = new Map(buildItems(rows).map(item => [item.queueRowId, item]));

  assert.equal(byId.get(9237).status, 'partial');
  assert.equal(byId.get(9237).displayStatus, 'partial');
  assert.equal(byId.get(9237).finalState, 'PARTIAL');
  assert.equal(byId.get(9237).retryable, true);
  assert.equal(byId.get(9237).commit, undefined);
  assert.equal(byId.get(9237).model, 'gpt-5.6-sol');
  assert.equal(byId.get(9237).terminalReason.headline, 'Primary failed');
  assert.equal(byId.get(9242).status, 'completed');
  assert.equal(byId.get(9242).commitVerifiedHash, commit);
  assert.equal(byId.get(9300).status, 'failed');
  assert.equal(byId.get(9300).retryable, true);
});

test('#5217 canonical queue worker selects verified ownership evidence for lineage rows', () => {
  const source = readFileSync(new URL('../src/queue-all-worker-db.js', import.meta.url), 'utf8');
  // The explicit schema-derived projection replaces SELECT * to bound memory
  // and align retained archive columns, while keeping ownership evidence.
  assert.match(source, /SELECT \$\{snapshotProjection\}, \$\{queueAllVerifiedOwnershipSql\(\)\} AS has_verified_owned_task_commit[\s\S]*FROM \$\{snapshotSource\} AS prompts/);
  assert.match(source, /const snapshotSource = activeOnly \? 'prompts' : promptHistorySource/);
});

test('waiting work remains visible when terminal history exceeds the payload limit', () => {
  const rows = Array.from({ length: 125 }, (_, index) => ({
    id: index + 1,
    project: 'orbit',
    prompt_number: 8000 + index,
    content: `[Orbit] Prompt #${8000 + index} — completed history`,
    status: 'completed',
  }));
  rows.push({
    id: 500,
    project: 'orbit',
    prompt_number: 9000,
    content: '[Orbit] Prompt #9000 — dependency waiting',
    status: 'waiting',
    depends_on: '8999',
  });

  const items = buildItems(rows);
  assert.equal(items.length, 100);
  assert.equal(items.some((item) => item.queueRowId === 500 && item.status === 'waiting'), true);
});
