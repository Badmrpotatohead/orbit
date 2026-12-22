import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AUTHORITATIVE_NO_CHANGE_HEADLINE,
  resolveAuthoritativeNoChange,
} from '../src/authoritative-no-change.js';
import { resolveDisplayedOutcome } from '../src/displayed-outcome.js';
import { resolveCompletionVerdictAuthority } from '../src/completion-verdict-authority.js';
import { applyCompletionLogAuthorityToProjectionEntry } from '../src/completion-projection-cache.js';
import { toViewEntry } from '../src/completion-projection.js';
import { completionListEntry } from '../src/completion-list-response.js';
import {
  computeFinalizeRunVerdict,
  normalizeExposedFinalization,
  reconcileExposedStatusTriple,
} from '../src/queue-finalization.js';

const fixtureUrl = new URL('./fixtures/finalization/image-studio-742-no-change.json', import.meta.url);
const fixture = async () => JSON.parse(await readFile(fixtureUrl, 'utf8'));

function metadata(row) {
  return typeof row.metadata === 'string' ? JSON.parse(row.metadata) : structuredClone(row.metadata || {});
}

function withIntegration(base, patch = {}) {
  const row = structuredClone(base);
  const next = metadata(row);
  next.worktreeIntegration = { ...next.worktreeIntegration, ...patch };
  row.metadata = JSON.stringify(next);
  return row;
}

test('Image Studio #742-shaped evidence becomes authoritative ALREADY_DONE without shipping its empty run commit', async () => {
  const data = await fixture();
  const outcome = resolveAuthoritativeNoChange(data);
  assert.equal(outcome.authoritative, true);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.finalState, 'ALREADY_DONE');
  assert.equal(outcome.headline, AUTHORITATIVE_NO_CHANGE_HEADLINE);
  assert.equal(outcome.commit, null);
  assert.equal(outcome.commitVerifiedHash, null);
  assert.equal(outcome.retryable, false);
  assert.equal(outcome.decision.integration.diagnosticRunCommit, data.result.headAfter);
  assert.equal(outcome.terminalReason.evidence.commit, null);

  const publicRow = {
    ...data.row,
    status: 'completed',
    verdict: 'shipped',
    verdict_source: 'completion_log',
    commit_verified_hash: null,
    reported_commit_hash: null,
    terminal_reason: JSON.stringify(outcome.terminalReason),
  };
  const displayed = resolveDisplayedOutcome({ row: publicRow });
  assert.equal(displayed.status, 'completed');
  assert.equal(displayed.state, 'ALREADY_DONE');
  assert.equal(displayed.headline, AUTHORITATIVE_NO_CHANGE_HEADLINE);
  assert.equal(displayed.retryable, false);
  assert.equal(displayed.verifiedOwnedTaskCommit, null);

  const authority = resolveCompletionVerdictAuthority({ row: publicRow, entries: [] });
  assert.equal(authority.authoritative, true);
  assert.equal(authority.status, 'completed');
  assert.equal(authority.finalState, 'ALREADY_DONE');
  assert.equal(authority.entry, null);

  const projection = {
    status: 'failed',
    finalState: 'WORK_NOT_COMMITTED',
    commit: data.result.headAfter,
    shortCommit: data.result.headAfter.slice(0, 8),
    retryable: true,
    verdictSource: 'completion_log',
  };
  assert.equal(applyCompletionLogAuthorityToProjectionEntry(projection, outcome.terminalReason), true);
  assert.equal(projection.status, 'completed');
  assert.equal(projection.finalState, 'ALREADY_DONE');
  assert.equal(projection.commit, null);
  assert.equal(projection.shortCommit, null);
  assert.equal(projection.retryable, false);

  const dashboardEntry = toViewEntry({
    ...projection,
    number: '742',
    source: 'queue-stub',
    expectedOutcome: 'commit',
  });
  assert.equal(dashboardEntry.status, '✔️ Already done — no change');
  assert.equal(dashboardEntry.finalState, 'ALREADY_DONE');
  assert.equal(dashboardEntry.commit, null);
  const completionListPayload = completionListEntry(dashboardEntry);
  assert.equal(completionListPayload.status, '✔️ Already done — no change');
  assert.equal(completionListPayload.terminalReason.state, 'ALREADY_DONE');
  assert.equal(completionListPayload.terminalReason.headline, AUTHORITATIVE_NO_CHANGE_HEADLINE);
  assert.equal(completionListPayload.commit, null);

  const exposed = reconcileExposedStatusTriple({
    status: 'failed',
    finalState: 'WORK_NOT_COMMITTED',
    terminalReason: outcome.terminalReason,
    commit: data.result.headAfter,
  });
  assert.equal(exposed.finalState, 'ALREADY_DONE');
  assert.equal(exposed.terminalReason.headline, AUTHORITATIVE_NO_CHANGE_HEADLINE);

  const normalized = normalizeExposedFinalization({
    status: 'failed',
    terminalReason: outcome.terminalReason,
    expectedOutcome: 'commit',
    hasImplementationCommit: false,
  });
  assert.equal(normalized.status, 'completed');
  assert.equal(normalized.finalState, 'ALREADY_DONE');
});

test('process-exit result-file finalization uses the same authoritative no-change decision', async () => {
  const data = await fixture();
  const dir = await mkdtemp(join(tmpdir(), 'orbit-no-change-finalize-'));
  const resultPath = join(dir, 'result.json');
  try {
    await writeFile(resultPath, JSON.stringify({
      ...data.result,
      commits: [],
      expectsCommit: true,
      expectedOutcome: 'commit',
      needsInput: { pending: false, question: null },
    }));
    const computed = await computeFinalizeRunVerdict(data.row.id, resultPath, {
      row: {
        ...data.row,
        content: '[Project] Prompt — verify existing fix',
      },
    });
    assert.equal(computed.status, 'completed');
    assert.equal(computed.displayStatus, 'completed');
    assert.equal(computed.finalState, 'ALREADY_DONE');
    assert.equal(computed.terminalReason.headline, AUTHORITATIVE_NO_CHANGE_HEADLINE);
    assert.equal(computed.commit, 'none');
    assert.equal(computed.verdict.category, 'already_done');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an empty commit without the complete evidence agreement proves neither ALREADY_DONE nor SHIPPED', async () => {
  const data = await fixture();
  const row = structuredClone(data.row);
  row.metadata = '{}';
  const outcome = resolveAuthoritativeNoChange({ row, result: data.result });
  assert.equal(outcome.authoritative, false);
  assert.equal(outcome.reason, 'integration-not-already-done');

  const displayed = resolveDisplayedOutcome({
    row: {
      ...row,
      verdict: 'shipped',
      status: 'completed',
      commit_verified_hash: data.result.headAfter,
    },
  });
  assert.equal(displayed.authoritativeNoChange, undefined);
  assert.notEqual(displayed.state, 'ALREADY_DONE');
  // CONTRACT (supersedes #6391, per 3e0431940): commit_verified_hash locates a
  // commit but does not testify that canonical contains it. #6391 briefly let
  // this bare hash plus verdict 'shipped' assert authoritativeShipped, and the
  // 2026-08-20 stranded batch showed why that was wrong: five of six failed
  // prompts rendered COMPLETED while their work sat unintegrated on run
  // branches. Landing now requires the integration transaction record,
  // integration-named evidence, or canonical reachability evidence
  // (tests/displayed-outcome-landed-commit.test.mjs covers the tiers).
  assert.equal(displayed.authoritativeShipped, false);
});

test('clean no-commit exits require an explicit structured no-change declaration', async () => {
  const data = await fixture();
  const outcome = resolveAuthoritativeNoChange({
    row: { ...data.row, report_status: 'Partial', report_summary: 'Tests passed successfully.' },
    result: {
      ...data.result,
      completionReport: { status: 'Partial', summary: 'Tests passed successfully.', files: [] },
    },
  });
  assert.equal(outcome.authoritative, false);
  assert.equal(outcome.reason, 'structured-report-did-not-declare-no-change');
});

test('uncommitted implementation files remain WORK_NOT_COMMITTED', async () => {
  const data = await fixture();
  const dirtyRow = withIntegration(data.row, { changedPaths: ['src/implementation.js'] });
  const outcome = resolveAuthoritativeNoChange({ row: dirtyRow, result: data.result });
  assert.equal(outcome.authoritative, false);
  assert.equal(outcome.reason, 'meaningful-diff-not-proven-empty');

  const normalized = normalizeExposedFinalization({
    status: 'completed',
    terminalReason: null,
    expectedOutcome: 'commit',
    hasImplementationCommit: false,
  });
  assert.equal(normalized.status, 'failed');
  assert.equal(normalized.finalState, 'WORK_NOT_COMMITTED');
});

test('failed, cancelled, authentication-failed, conflicting, lock-violating, and failed-verification runs cannot become ALREADY_DONE', async () => {
  const data = await fixture();
  const controls = [
    { name: 'failed exit', result: { ...data.result, exitCode: 1 } },
    { name: 'cancelled', row: { ...data.row, cancelled_by_user: 1 } },
    { name: 'authentication failed', row: { ...data.row, terminal_reason: JSON.stringify({ state: 'AUTH_FAILED', evidence: {} }) } },
    { name: 'conflict', row: { ...data.row, terminal_reason: JSON.stringify({ state: 'FINALIZING_BLOCKED', evidence: {} }) } },
    { name: 'lock violation', row: { ...data.row, terminal_reason: JSON.stringify({ state: 'LOCK_VIOLATION', evidence: {} }) } },
    { name: 'verification failed', result: { ...data.result, verification: { ok: false, failed: 1 } } },
  ];
  for (const control of controls) {
    const outcome = resolveAuthoritativeNoChange({
      row: control.row || data.row,
      result: control.result || data.result,
    });
    assert.equal(outcome.authoritative, false, control.name);
  }
});

test('existing explicit expected_outcome none behavior remains authoritative without structural worktree evidence', () => {
  const decision = resolveCompletionVerdictAuthority({
    row: {
      id: 42,
      expected_outcome: 'none',
      report_seen_at: 'captured',
      report_status: 'Unchanged',
      metadata: JSON.stringify({ expectedOutcomeSource: 'explicit' }),
    },
    entries: [{
      entryId: 'explicit-none',
      number: '9',
      queueRowId: 42,
      status: 'Partial',
      commit: 'none',
    }],
  });
  assert.equal(decision.authoritative, true);
  assert.equal(decision.status, 'completed');
  assert.equal(decision.terminalReason.state, 'ALREADY_DONE');
});
