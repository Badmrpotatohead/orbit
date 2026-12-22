import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  isEvidenceIncompleteRecheckEligible,
  isStoredCompletionVerdictSettled,
  runCompletionVerdictReconcileRows,
  shouldRecheckTerminalRow,
} from '../src/completion-verdict-reconcile.js';

const COMPLETION_LOG_SOURCE = 'completion_log';
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('evidence-incomplete rows remain sweep-eligible for a bounded late-evidence window', () => {
  const parked = {
    status: 'evidence_incomplete',
    terminal_reason: JSON.stringify({ evidence: { finalizingDeadlineAt: '2026-07-20T16:42:19.000Z' } }),
  };
  assert.equal(isEvidenceIncompleteRecheckEligible(parked, Date.parse('2026-07-20T17:12:18.000Z')), true);
  assert.equal(isEvidenceIncompleteRecheckEligible(parked, Date.parse('2026-07-20T17:12:20.000Z')), false);
  assert.match(serverSource, /isEvidenceIncompleteRecheckEligible\(row\)/);
});

test('#5842 terminal recheck skips settled rows and preserves late-evidence recovery', () => {
  const settledManual = {
    status: 'failed',
    verdict_source: 'manual',
    terminal_reason: JSON.stringify({ state: 'FAILED', evidence: { source: 'manual' } }),
  };
  const provisional = {
    status: 'evidence_incomplete',
    terminal_reason: JSON.stringify({ state: 'FAILED', provisional: true }),
  };
  const staleNegativeWithNewCommit = {
    status: 'failed',
    commit_verified_hash: 'b'.repeat(40),
    terminal_reason: JSON.stringify({
      state: 'WORK_NOT_COMMITTED',
      resolvedForCommit: 'a'.repeat(40),
      evidence: { source: 'git' },
    }),
  };

  assert.equal(shouldRecheckTerminalRow(settledManual), false);
  assert.equal(shouldRecheckTerminalRow(provisional), true);
  assert.equal(shouldRecheckTerminalRow(staleNegativeWithNewCommit), true);
});

function reasonFor(state) {
  return JSON.stringify({ state, evidence: { source: COMPLETION_LOG_SOURCE } });
}

function cloneRows(rows) {
  return rows.map(row => ({ ...row }));
}

test('steady-state prefilter resolves only rows whose stored canonical pair differs', async () => {
  const rows = Array.from({ length: 957 }, (_, index) => ({
    id: index + 1,
    status: 'completed',
    terminal_reason: reasonFor('SHIPPED'),
    verdict_source: COMPLETION_LOG_SOURCE,
  }));
  rows.at(-1).status = 'failed';
  let clock = 0;
  let resolveCalls = 0;

  const result = await runCompletionVerdictReconcileRows({
    rows,
    classifyRow: row => {
      clock += 1;
      return isStoredCompletionVerdictSettled(row, COMPLETION_LOG_SOURCE) ? 'settled' : 'resolve';
    },
    resolveRow: async () => {
      resolveCalls++;
      clock += 12;
      return { state: 'SHIPPED' };
    },
    applyResolvedRow: (row) => {
      const corrected = row.status !== 'completed';
      row.status = 'completed';
      return { corrected: corrected ? 1 : 0 };
    },
    yieldEveryRows: 25,
    yieldAfterMs: 75,
    maxResolveWorkMs: 350,
    maxResolves: 25,
    now: () => clock,
    yieldToEventLoop: async () => {},
  });

  assert.equal(resolveCalls, 1);
  assert.equal(result.scanned, 957);
  assert.equal(result.resolved, 1);
  assert.equal(result.skippedSettled, 956);
  assert.equal(result.corrected, 1);
  assert.equal(result.hasMore, false);
  assert.ok(result.yields >= 38);
  assert.ok(result.longestUninterruptedMs < 500);
  console.log(`steady-state before: scanned=957 resolved=957 corrected=1 longest-uninterrupted-ms=unbounded`);
  console.log(`steady-state after: scanned=${result.scanned} resolved=${result.resolved} corrected=${result.corrected} longest-uninterrupted-ms=${result.longestUninterruptedMs}`);
});

test('bounded passes preserve the old full-pass correction and linkage sets', async () => {
  const initial = [
    { id: 1, prompt_number: '1', status: 'completed', terminal_reason: reasonFor('SHIPPED'), verdict_source: COMPLETION_LOG_SOURCE },
    { id: 2, prompt_number: '2', status: 'failed', terminal_reason: reasonFor('SHIPPED'), verdict_source: COMPLETION_LOG_SOURCE },
    { id: 3, prompt_number: '3', status: 'partial', terminal_reason: reasonFor('FAILED'), verdict_source: COMPLETION_LOG_SOURCE },
    { id: 4, prompt_number: '4', status: 'partial', terminal_reason: null, verdict_source: null },
    { id: 5, prompt_number: '5', status: 'completed', terminal_reason: reasonFor('SHIPPED'), verdict_source: COMPLETION_LOG_SOURCE },
    { id: 6, prompt_number: '6', status: 'failed', terminal_reason: reasonFor('SHIPPED'), verdict_source: COMPLETION_LOG_SOURCE },
  ];
  const canonicalById = new Map([
    [1, 'SHIPPED'], [2, 'SHIPPED'], [3, 'FAILED'],
    [4, 'SHIPPED'], [5, 'SHIPPED'], [6, 'SHIPPED'],
  ]);

  const runOldFullPass = async (rows, unlinkedIds) => {
    const corrections = new Set();
    const links = new Set();
    for (const row of rows) {
      const state = canonicalById.get(row.id);
      const status = state === 'SHIPPED' ? 'completed' : 'failed';
      if (row.status !== status || row.verdict_source !== COMPLETION_LOG_SOURCE
          || JSON.parse(row.terminal_reason || '{}').state !== state) corrections.add(row.id);
      if (unlinkedIds.delete(row.id)) links.add(row.id);
      row.status = status;
      row.terminal_reason = reasonFor(state);
      row.verdict_source = COMPLETION_LOG_SOURCE;
    }
    return { corrections, links };
  };

  const runNewBoundedPasses = async (rows, unlinkedIds) => {
    const corrections = new Set();
    const links = new Set();
    const resolvedByPass = [];
    let cursorId = 0;
    for (let pass = 0; pass < 10; pass++) {
      const result = await runCompletionVerdictReconcileRows({
        rows,
        cursorId,
        classifyRow: row => (!unlinkedIds.has(row.id)
          && isStoredCompletionVerdictSettled(row, COMPLETION_LOG_SOURCE)) ? 'settled' : 'resolve',
        resolveRow: async row => ({ state: canonicalById.get(row.id) }),
        applyResolvedRow: (row, resolved) => {
          const status = resolved.state === 'SHIPPED' ? 'completed' : 'failed';
          const corrected = row.status !== status || row.verdict_source !== COMPLETION_LOG_SOURCE
            || JSON.parse(row.terminal_reason || '{}').state !== resolved.state;
          const linked = unlinkedIds.delete(row.id);
          if (corrected) corrections.add(row.id);
          if (linked) links.add(row.id);
          row.status = status;
          row.terminal_reason = reasonFor(resolved.state);
          row.verdict_source = COMPLETION_LOG_SOURCE;
          return { corrected: corrected ? 1 : 0, linked: linked ? 1 : 0 };
        },
        maxResolves: 3,
        maxResolveWorkMs: 5000,
        yieldEveryRows: 2,
        yieldAfterMs: 1000,
        yieldToEventLoop: async () => {},
      });
      resolvedByPass.push(result.resolved);
      cursorId = result.nextCursorId;
      if (!result.hasMore) break;
    }
    return { corrections, links, resolvedByPass };
  };

  const oldRows = cloneRows(initial);
  const newRows = cloneRows(initial);
  const oldResult = await runOldFullPass(oldRows, new Set([5]));
  const newResult = await runNewBoundedPasses(newRows, new Set([5]));

  assert.deepEqual(newRows, oldRows);
  assert.deepEqual([...newResult.corrections].sort(), [...oldResult.corrections].sort());
  assert.deepEqual([...newResult.links].sort(), [...oldResult.links].sort());
  assert.deepEqual(newResult.resolvedByPass, [3, 2]);
  assert.ok(newResult.corrections.has(6), 'the tail correction must be reached by pass two');
});

test('full-scan escape hatch bypasses prefilter and budget but still yields', async () => {
  const rows = Array.from({ length: 80 }, (_, index) => ({
    id: index + 1,
    status: 'completed',
    terminal_reason: reasonFor('SHIPPED'),
    verdict_source: COMPLETION_LOG_SOURCE,
  }));
  let resolveCalls = 0;
  let yieldCalls = 0;
  const result = await runCompletionVerdictReconcileRows({
    rows,
    fullScan: true,
    classifyRow: () => 'settled',
    resolveRow: async () => {
      resolveCalls++;
      return { state: 'SHIPPED' };
    },
    applyResolvedRow: () => ({}),
    maxResolves: 1,
    maxResolveWorkMs: 1,
    yieldEveryRows: 25,
    yieldAfterMs: 5000,
    yieldToEventLoop: async () => { yieldCalls++; },
  });

  assert.equal(resolveCalls, 80);
  assert.equal(result.resolved, 80);
  assert.equal(result.hasMore, false);
  assert.ok(yieldCalls >= 3);
});

test('rows without completion-log authority are skipped without consuming resolve budget', async () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({ id: index + 1 }));
  let resolveCalls = 0;
  const result = await runCompletionVerdictReconcileRows({
    rows,
    classifyRow: row => row.id === 100 ? 'resolve' : 'no-authority',
    resolveRow: async () => {
      resolveCalls++;
      return { state: 'SHIPPED' };
    },
    applyResolvedRow: () => ({ corrected: 1 }),
    maxResolves: 1,
    yieldEveryRows: 25,
    yieldToEventLoop: async () => {},
  });

  assert.equal(resolveCalls, 1);
  assert.equal(result.skippedNoAuthority, 99);
  assert.equal(result.corrected, 1);
  assert.equal(result.hasMore, false);
});

test('resolve-work budget stops a pass and resumes strictly after its cursor', async () => {
  const rows = Array.from({ length: 5 }, (_, index) => ({ id: index + 1 }));
  let clock = 0;
  const resolvedIds = [];
  const first = await runCompletionVerdictReconcileRows({
    rows,
    classifyRow: () => 'resolve',
    resolveRow: async row => {
      resolvedIds.push(row.id);
      clock += 200;
      return {};
    },
    applyResolvedRow: () => ({}),
    maxResolves: 25,
    maxResolveWorkMs: 350,
    yieldAfterMs: 50,
    now: () => clock,
    yieldToEventLoop: async () => {},
  });
  assert.deepEqual(resolvedIds, [1, 2]);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursorId, 2);

  const secondIds = [];
  const second = await runCompletionVerdictReconcileRows({
    rows,
    cursorId: first.nextCursorId,
    classifyRow: () => 'resolve',
    resolveRow: async row => {
      secondIds.push(row.id);
      return {};
    },
    applyResolvedRow: () => ({}),
    maxResolves: 25,
    maxResolveWorkMs: 350,
    yieldToEventLoop: async () => {},
  });
  assert.deepEqual(secondIds, [3, 4, 5]);
  assert.equal(second.hasMore, false);
});

test('server reconcile wiring keeps targeted manual rechecks and bounded continuation paths', () => {
  assert.match(serverSource, /runCompletionVerdictReconcileRows\(\{/);
  assert.match(serverSource, /return 'no-authority';/);
  assert.match(serverSource, /_completionLogVerdictReconcileCursor\.set\(slug, metrics\.nextCursorId\)/);
  assert.match(serverSource, /trigger: 'bounded-continuation'/);
  assert.doesNotMatch(serverSource, /trigger: 'manual-recheck', fullScan: true/);
  assert.match(serverSource, /Resolve only the row the user expanded/);
});

test('evidence-incomplete timeout recovery has a bounded scheduler and terminal manual-review copy', () => {
  assert.match(serverSource, /EVIDENCE_INCOMPLETE_RECHECK_MAX_ATTEMPTS = 3/);
  assert.match(serverSource, /Verification could not complete — needs manual review after/);
  assert.match(serverSource, /_armEvidenceIncompleteRecheck\(expired\.row \|\| queueGetById\(queueRowId\)\)/);
});

test('#8346 a recovered attributed run commit can refresh a stale negative publication verdict', () => {
  const row = { id: 1524, status: 'failed', verdict_source: 'inferred',
    run_commit_hash: '5e475f0020443850ba29176f35c8359db5f26a32',
    reported_commit_hash: null, commit_verified_hash: null,
    terminal_reason: JSON.stringify({ state: 'FAILED', evidence: { publicationConfirmed: false,
      runTruth: { integrated: 'no', provenance: { commit: '5e475f0020443850ba29176f35c8359db5f26a32' } } } }) };
  assert.equal(shouldRecheckTerminalRow(row), true);
  assert.equal(shouldRecheckTerminalRow({ ...row, verdict_source: 'manual' }), false);
  assert.equal(shouldRecheckTerminalRow({ ...row, run_commit_hash: null, integrated_commit_hash: row.run_commit_hash }), true);
  assert.equal(shouldRecheckTerminalRow({ ...row, status: 'partial', terminal_reason: JSON.stringify({ state: 'PARTIAL_IMPLEMENTATION' }) }), false);
});

test('#8346 a published partial run can refresh an older negative integration observation', () => {
  const row = { id: 1525, status: 'partial', verdict: 'partial', verdict_source: 'inferred',
    implementation_completeness: 'incomplete', commit_verified_hash: '1767f2fbdc91fca9f1b8b0a77bdad34f3a38ec4e',
    terminal_reason: JSON.stringify({ state: 'WORK_NOT_INTEGRATED',
      evidence: { commit: '1767f2fbdc91fca9f1b8b0a77bdad34f3a38ec4e' } }) };
  assert.equal(shouldRecheckTerminalRow(row), true);
  assert.equal(shouldRecheckTerminalRow({ ...row, verdict_source: 'manual' }), false);
  assert.equal(shouldRecheckTerminalRow({ ...row, terminal_reason: JSON.stringify({ state: 'PARTIAL_IMPLEMENTATION' }) }), false);
});
