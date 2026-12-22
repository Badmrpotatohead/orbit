import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  buildDeterministicCompletionNote,
  computeFinalVerdict,
  evaluateFileWriteOutcomeEvidence,
  evaluateResultFileTerminalReportEvidence,
  resolveQueueFinalizationEvidence,
} from '../src/queue-finalization.js';
import { buildProjection, toViewEntry } from '../src/completion-projection.js';

function tmpProject() {
  const dir = join(tmpdir(), `orbit-resolver-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function terminalReport({ status = 'Shipped', file = 'context/audits/audit-4643.md' } = {}) {
  return `<completion_report>
STATUS: ${status}
SUMMARY: Wrote the requested audit artifact.
FILES: ${file}
COMMIT: none
NOTES: none
</completion_report>`;
}

test('terminal report after stale NEEDS_INPUT resolves as completed artifact', async () => {
  const dir = tmpProject();
  try {
    mkdirSync(join(dir, 'context', 'audits'), { recursive: true });
    writeFileSync(join(dir, 'context', 'audits', 'audit-4643.md'), '# audit\n');
    const verdict = await computeFinalVerdict({
      prompt: {
        number: '4643',
        queueRowId: 8302,
        projectPath: dir,
        expectsCommit: false,
        expectedOutcome: 'none',
        content: '[Orbit] Prompt #4643 - Audit',
      },
      result: {
        queueRowId: 8302,
        promptNumber: '4643',
        expectsCommit: false,
        needsInput: { pending: true, question: 'old question' },
        completionReport: terminalReport(),
        commits: [],
      },
      isCommitReachable: () => true,
    });
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.category, 'artifact');
    assert.equal(verdict.reasons.includes('needs-input'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unresolved NEEDS_INPUT without later terminal report remains paused/partial', async () => {
  const verdict = await computeFinalVerdict({
    prompt: { number: '4644', expectsCommit: false, expectedOutcome: 'none', projectPath: tmpdir() },
    result: { promptNumber: '4644', expectsCommit: false, needsInput: { pending: true, question: 'Need input?' }, commits: [] },
    isCommitReachable: () => true,
  });
  assert.equal(verdict.status, 'partial');
  assert.equal(verdict.category, 'needs_input');
});

test('q8303-shaped terminal report plus live wrapper resolves terminal, not running', () => {
  const normalized = resolveQueueFinalizationEvidence({
    row: { id: 8303, status: 'running', prompt_number: '4644', expected_outcome: 'none' },
    status: 'completed',
    terminalReason: { state: 'COMPLETED_UNVERIFIED', headline: 'Completed from terminal report' },
    evidenceSource: 'completion-report',
    liveProcess: { alive: true, pid: 1234 },
  });
  assert.equal(normalized.finalState, 'COMPLETED_UNVERIFIED');
  assert.equal(normalized.displayStatus, 'completed');
  assert.match(normalized.note, /Wrapper process is still cleaning up/);
});

test('#7004 explicit manual terminal state outranks a stale failed agent report', () => {
  const terminalReason = {
    state: 'SHIPPED',
    headline: 'Operator-marked shipped — ecb1e70',
    evidence: {
      source: 'operator_verified_commit',
      manualOverride: true,
      actor: 'dashboard-operator',
      commit: 'ecb1e70',
      commitVerified: true,
    },
  };
  const normalized = resolveQueueFinalizationEvidence({
    row: {
      id: 11399,
      status: 'completed',
      verdict: 'shipped',
      verdict_source: 'manual',
      report_status: 'Failed',
      terminal_reason: JSON.stringify(terminalReason),
    },
    status: 'completed',
    terminalReason,
    report: { status: 'Failed' },
    rawEvidence: { status: 'completed', reportStatus: 'Failed' },
    source: 'queue-all',
  });

  assert.equal(normalized.verdict, 'shipped');
  assert.equal(normalized.status, 'completed');
  assert.equal(normalized.displayStatus, 'completed');
  assert.equal(normalized.finalState, 'SHIPPED');
  assert.equal(normalized.retryable, false);
  assert.equal(normalized.terminalReason.state, 'SHIPPED');
  assert.equal(normalized.terminalReason.headline, terminalReason.headline);
  assert.equal(normalized.terminalReason.evidence.actor, 'dashboard-operator');
  assert.equal(normalized.terminalReason.evidence.manualOverride, true);
});

test('#7004 a failed report without an authenticated manual terminal decision stays failed', () => {
  const normalized = resolveQueueFinalizationEvidence({
    row: {
      id: 11401,
      status: 'failed',
      verdict: 'failed',
      report_status: 'Failed',
      terminal_reason: JSON.stringify({
        state: 'SHIPPED',
        headline: 'Untrusted shipped-looking reason',
        evidence: { manualOverride: true },
      }),
    },
    report: { status: 'Failed' },
    source: 'queue-all',
  });

  assert.equal(normalized.verdict, 'failed');
  assert.equal(normalized.status, 'failed');
  assert.equal(normalized.finalState, 'FAILED');
  assert.equal(normalized.retryable, true);
});

test('q8304-shaped no-first-turn launch failure is retryable and not content failure', () => {
  const normalized = resolveQueueFinalizationEvidence({
    row: { id: 8304, status: 'launch_failed', prompt_number: '4645', launch_state: 'no_first_turn' },
    rawEvidence: { noFirstTurn: true },
    evidenceSource: 'launch',
  });
  assert.equal(normalized.finalState, 'LAUNCH_NOT_ACCEPTED');
  assert.equal(normalized.displayStatus, 'failed');
  assert.equal(normalized.retryable, true);
  // #6817 — the resolver never read this row's worktree, so it may not report
  // that nothing is in it. Unobserved says unobserved.
  assert.equal(normalized.note, 'Launch failed — Orbit started the selected agent but did not detect an accepted first turn. Orbit has not inspected the run worktree, so it cannot say whether the agent wrote anything — check it before retrying.');
});

test('q8309-shaped launch-not-accepted result does not become implementation failure', () => {
  const normalized = resolveQueueFinalizationEvidence({
    row: {
      id: 8309,
      status: 'launch_failed',
      prompt_number: '4650',
      launch_state: 'terminal',
      terminal_reason: JSON.stringify({
        state: 'LAUNCH_NOT_ACCEPTED',
        headline: 'Launch failed - Codex did not accept this prompt. No work ran, and it is safe to retry.',
      }),
    },
    rawEvidence: {
      failureClass: 'LAUNCH_NOT_ACCEPTED',
      launchAccepted: false,
      firstTurnDetected: false,
      anchoredSessionJsonl: false,
    },
    evidenceSource: 'result-file',
  });
  assert.equal(normalized.finalState, 'LAUNCH_NOT_ACCEPTED');
  assert.equal(normalized.status, 'launch_failed');
  assert.equal(normalized.displayStatus, 'failed');
  assert.equal(normalized.retryable, true);
  // #6817 — the resolver never read this row's worktree, so it may not report
  // that nothing is in it. Unobserved says unobserved.
  assert.equal(normalized.note, 'Launch failed — Orbit started the selected agent but did not detect an accepted first turn. Orbit has not inspected the run worktree, so it cannot say whether the agent wrote anything — check it before retrying.');
});

test('PTY-unavailable launch failure preserves the actual cause and resolved runner', () => {
  const headline = "Orbit couldn't start the Claude run because its terminal/PTY component is unavailable. No work ran, and Orbit did not switch to paid headless mode.";
  const normalized = resolveQueueFinalizationEvidence({
    row: {
      status: 'launch_failed',
      runner: 'claude',
      terminal_reason: JSON.stringify({
        state: 'PTY_UNAVAILABLE',
        headline,
        evidence: { runner: 'claude', ptyFallbackReason: 'pty-load-failed:native module unavailable' },
      }),
    },
    rawEvidence: { launchAccepted: false },
  });

  assert.equal(normalized.finalState, 'PTY_UNAVAILABLE');
  assert.equal(normalized.terminalReason.state, 'PTY_UNAVAILABLE');
  assert.equal(normalized.note, headline);
  assert.match(normalized.note, /Claude/);
  assert.doesNotMatch(normalized.note, /Codex did not accept/);
});

test('q8288-shaped terminal evidence does not produce in-flight state', () => {
  const normalized = resolveQueueFinalizationEvidence({
    row: { id: 8288, status: 'running', prompt_number: '4633', expected_outcome: 'none' },
    status: 'completed',
    terminalReason: { state: 'COMPLETED_UNVERIFIED', headline: 'Completed unverified' },
    evidenceSource: 'saved-result-file',
  });
  assert.equal(normalized.displayStatus, 'completed');
  assert.notEqual(normalized.displayStatus, 'running');
});

test('q8302-style no-code artifact success normalizes consistently through projection and view', () => {
  const row = {
    id: 8302,
    project: 'orbit',
    prompt_number: '4643',
    status: 'completed',
    content: '[Orbit] Prompt #4643 - Registry audit',
    expected_outcome: 'none',
    terminal_reason: JSON.stringify({ state: 'COMPLETED_UNVERIFIED', headline: 'Audit artifact recovered' }),
  };
  const entries = buildProjection({ commits: [], promptRows: [row], slug: 'orbit' });
  assert.equal(entries[0].finalState, 'COMPLETED_UNVERIFIED');
  assert.equal(entries[0].status, 'completed');
  const view = toViewEntry(entries[0]);
  assert.equal(view.finalState, 'COMPLETED_UNVERIFIED');
  assert.equal(view.terminalReason.state, 'COMPLETED_UNVERIFIED');
  assert.equal(view.status, 'Completed - unverified');
});

test('onboarding file_write build row completes without commit and projects as success', () => {
  const row = {
    id: 4922,
    project: 'qubic',
    prompt_number: '12',
    status: 'completed',
    content: '[Qubic] Prompt #12 - Theme Qubic',
    expected_outcome: 'file_write',
  };
  const entries = buildProjection({ commits: [], promptRows: [row], slug: 'qubic' });
  assert.equal(entries[0].status, 'completed');
  assert.equal(entries[0].finalState, 'SHIPPED');
  assert.equal(entries[0].notShippedKind, null);
  assert.equal(entries[0].flags.includes('completed-no-commit'), false);

  const view = toViewEntry(entries[0]);
  assert.equal(view.status, '✅ Shipped');
  assert.equal(view.finalState, 'SHIPPED');
});

test('PTY row without expected outcome still fails when completed without commit', () => {
  const normalized = resolveQueueFinalizationEvidence({
    row: { id: 4923, status: 'completed', prompt_number: '13', metadata: JSON.stringify({ resolvedRunner: 'codex' }) },
    status: 'completed',
    hasImplementationCommit: false,
    evidenceSource: 'queue-row',
  });
  assert.equal(normalized.status, 'failed');
  assert.equal(normalized.finalState, 'WORK_NOT_COMMITTED');
  assert.equal(normalized.displayStatus, 'failed');
  assert.equal(normalized.terminalReason.state, 'WORK_NOT_COMMITTED');
});

test('API executor route without expected outcome completes without commit', () => {
  const normalized = resolveQueueFinalizationEvidence({
    row: { id: 4924, status: 'completed', prompt_number: '14', metadata: JSON.stringify({ resolvedRunner: 'deepseek' }) },
    status: 'completed',
    hasImplementationCommit: false,
    evidenceSource: 'queue-row',
  });
  assert.equal(normalized.status, 'completed');
  assert.equal(normalized.finalState, 'SHIPPED');
  assert.equal(normalized.displayStatus, 'completed');
});

test('deterministic onboarding build is commitless while embed rows stay file_write', () => {
  const source = readFileSync('src/server.js', 'utf8');
  assert.match(source, /action === 'embed-pieces' \|\| action === 'embed-app' \? 'file_write' : null/);
  const buildEnqueues = source.match(/source: 'onboarding-build'[\s\S]{0,700}\}, 'pending_approval', null, \{ expectedOutcome: 'none' \}\);/g) || [];
  assert.equal(buildEnqueues.length, 2, 'both guided Qubic build enqueue routes must finalize without an agent commit');
  assert.match(source, /source: 'onboarding-action'[\s\S]{0,400}\}, 'pending_approval', null, expectedOutcome \? \{ expectedOutcome \} : \{\}\);/);
});

test('file_write expected outcome requires commit evidence or post-launch mtime', () => {
  const dir = tmpProject();
  try {
    mkdirSync(join(dir, 'context', 'audits'), { recursive: true });
    const path = join(dir, 'context', 'audits', 'audit-4648.md');
    writeFileSync(path, '# audit\n');
    const launchAfterExisting = new Date(Date.now() + 60_000).toISOString();
    const stale = evaluateFileWriteOutcomeEvidence({
      projectPath: dir,
      launchTimeIso: launchAfterExisting,
      outcomePaths: ['context/audits/audit-4648.md'],
      commits: [],
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'expected-path-not-touched-after-launch');

    const committed = evaluateFileWriteOutcomeEvidence({
      projectPath: dir,
      launchTimeIso: launchAfterExisting,
      outcomePaths: ['context/audits/audit-4648.md'],
      commits: [{ changedFiles: ['context/audits/audit-4648.md'] }],
    });
    assert.equal(committed.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed/template completion reports cannot determine terminal state', () => {
  const evidence = evaluateResultFileTerminalReportEvidence({
    result: {
      queueRowId: 8302,
      promptNumber: '4643',
      completionReport: `<completion_report>
STATUS: [Shipped | Partial | Failed]
SUMMARY: Implement feature X and fix bug Y.
FILES: src/components/Button.jsx
COMMIT: 8a4b2c1d
NOTES: none
</completion_report>`,
    },
    prompt: { queueRowId: 8302, promptNumber: '4643' },
    projectPath: tmpdir(),
    queueRowId: 8302,
    promptNumber: '4643',
  });
  assert.equal(evidence.ok, false);
  assert.equal(evidence.reason, 'template-report');
});

test('terminal-state readers are wired to the shared resolver', () => {
  for (const file of [
    'src/completion-projection.js',
    'src/completion-projection-cache.js',
    'src/routes/queue.js',
    'src/server.js',
  ]) {
    const source = readFileSync(file, 'utf8');
    assert.match(source, /resolveQueueFinalizationEvidence/, `${file} must consume resolver output`);
  }
});

test('deterministic completion note is created from commit evidence', () => {
  const note = buildDeterministicCompletionNote({
    status: 'completed',
    finalState: 'SHIPPED',
    commitHash: 'f0ab47233efaf4e61ca8e198cd8547e8678d4a72',
    changedFiles: [
      'src/queue-finalization.js',
      'src/routes/queue.js',
      'src/server.js',
      'tests/queue-finalization-resolver.test.js',
      'tests/queue.test.js',
    ],
  });
  assert.equal(note.completionNoteSource, 'deterministic_finalizer');
  assert.equal(note.completionNoteStatus, 'deterministic');
  assert.match(note.completionNote, /^Deterministic note: Shipped f0ab4723\. Updated /);
  assert.match(note.completionNote, /and 1 more file/);
});

test('deterministic completion note stays null when no evidence exists', () => {
  const note = buildDeterministicCompletionNote();
  assert.equal(note.completionNote, null);
  assert.equal(note.completionNoteStatus, 'no_evidence');
});

test('projection supplies deterministic notes for shipped commits without DB notes', () => {
  const [entry] = buildProjection({
    slug: 'orbit',
    promptRows: [],
    commits: [{
      hash: '4372878e56b566a2befebeb0a873a10f2623baf0',
      shortHash: '4372878e',
      committedAt: '2026-07-05T23:09:20-04:00',
      author: 'Codex',
      message: '[Orbit] Prompt #4654 - Parse DSML tool calls in live chat',
      changedFiles: [
        'src/apollo/tool-call-normalizer.js',
        'src/chat.js',
        'tests/apollo-tools-smoke.test.js',
      ],
    }],
  });
  assert.equal(entry.number, '4654');
  assert.match(entry.notes, /^Deterministic note: Shipped 4372878e\. Updated /);
  assert.equal(entry.fieldNotes.source, 'deterministic_finalizer');
  assert.equal(entry.fieldNotes.authorName, 'Orbit');
});
