import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  appendResultFileSalvageMetadata,
  computeFinalVerdict,
  planResultFileRecovery,
  planTerminalFailureClaim,
  resolveQueueFinalizationEvidence,
} from '../src/queue-finalization.js';

const salvageEvidence = {
  source: 'result-file-recovery',
  resultFile: 'C:/project/.orbit/runs/8727.result.json',
  reportSeenAt: '2026-07-10T05:19:53.000Z',
  reportStatus: 'Shipped',
  reportedCommit: null,
  verifiedCommit: null,
};

function simulateRace(order) {
  let row = { id: 8727, status: 'running', metadata: null, terminal_reason: null };
  let failedBroadcasts = 0;

  const salvage = () => {
    const plan = planResultFileRecovery(row, salvageEvidence);
    if (plan.action === 'complete') {
      row = {
        ...row,
        status: 'completed',
        terminal_reason: JSON.stringify({
          state: 'COMPLETED_UNVERIFIED',
          headline: 'Completed unverified',
          evidence: salvageEvidence,
        }),
      };
    } else if (plan.action === 'attach') {
      row = { ...row, metadata: JSON.stringify(plan.metadata) };
    }
  };

  const kill = () => {
    const plan = planTerminalFailureClaim(row);
    if (plan.action !== 'fail') return;
    if (plan.recoverableSalvage) {
      row = {
        ...row,
        metadata: JSON.stringify(appendResultFileSalvageMetadata(row, plan.terminalReason.evidence)),
      };
    }
    row = { ...row, status: 'failed' };
    failedBroadcasts += 1;
  };

  for (const action of order) ({ kill, salvage })[action]();
  return { row, failedBroadcasts };
}

for (const order of [['kill', 'salvage'], ['salvage', 'kill']]) {
  test(`terminal kill wins the finalization race in ${order.join('-then-')} order`, () => {
    const { row, failedBroadcasts } = simulateRace(order);
    const metadata = JSON.parse(row.metadata || '{}');
    assert.equal(row.status, 'failed');
    assert.equal(failedBroadcasts, 1);
    assert.equal(metadata.salvageResultFileEvidence.length, 1);
    assert.equal(metadata.salvageResultFileEvidence[0].resultFile, salvageEvidence.resultFile);
    assert.match(metadata.notes, /Supplementary result-file evidence/);
  });
}

test('server serializes result-file recovery and re-checks DB state inside the transaction', () => {
  const source = readFileSync('src/server.js', 'utf8');
  const start = source.indexOf('async function _normalizeRunningRowFromResultFile');
  const end = source.indexOf('async function _finalizeRunningRowFromCompletionReport', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const recovery = source.slice(start, end);
  assert.match(recovery, /acquirePromptFinalizationLock\(row\.project, row\.id, 'result-file recovery'\)/);
  assert.match(recovery, /getDb\(\)\.transaction\(\(\) => \{/);
  assert.match(recovery, /SELECT \* FROM prompts WHERE id = \?/);
  assert.match(recovery, /planResultFileRecovery\(currentRow, salvage\)/);
});

test('result expectsCommit=true overrides an inferred non-commit row outcome and records the mismatch', () => {
  const resolved = resolveQueueFinalizationEvidence({
    row: { status: 'completed', expected_outcome: 'file_write' },
    status: 'completed',
    expectedOutcome: 'file_write',
    terminalReason: {
      state: 'COMPLETED_UNVERIFIED',
      headline: 'Completed unverified — no artifact expected',
      evidence: { source: 'saved-result-file' },
    },
    hasImplementationCommit: false,
    rawEvidence: { result: { expectsCommit: true } },
  });

  assert.equal(resolved.finalState, 'WORK_NOT_COMMITTED');
  assert.equal(resolved.displayStatus, 'failed');
  assert.match(resolved.terminalReason.headline, /expected implementation commit was not verified/i);
  assert.match(resolved.note, /Expected-outcome mismatch: queue row recorded "file_write"/);
});

test('non-audit finalization never claims an audit artifact was verified', async () => {
  const verdict = await computeFinalVerdict({
    prompt: {
      number: '4954',
      content: '[Orbit] Prompt #4954 — Refresh cached project metadata',
      expectedOutcome: 'none',
      expectsCommit: false,
    },
    result: {
      exitCode: 0,
      expectsCommit: false,
      commits: [],
      agentSummary: 'Operation completed.',
    },
  });

  assert.equal(verdict.reasons.includes('audit-artifact-verified'), false);
  assert.equal(verdict.reasons.includes('no-audit-required'), true);
});

test('COMPLETED_UNVERIFIED without a report summary uses the neutral fallback note', () => {
  const resolved = resolveQueueFinalizationEvidence({
    row: { status: 'completed', expected_outcome: 'none' },
    status: 'completed',
    expectedOutcome: 'none',
    terminalReason: {
      state: 'COMPLETED_UNVERIFIED',
      headline: 'Completed unverified',
      evidence: { source: 'saved-result-file' },
    },
    report: { summary: null },
  });

  assert.equal(resolved.note, 'Completed unverified — process exited without a verifiable artifact.');
  assert.doesNotMatch(resolved.note, /audit artifact|wrapper error/i);
});
