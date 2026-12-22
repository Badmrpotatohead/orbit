import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  applyPromptVerificationVerdictGate,
  evaluatePromptVerification,
  extractPromptVerificationItems,
} from '../src/prompt-verification.js';
import { completionReportIntegrity } from '../src/completion-report-integrity.js';
import { computeFinalizeRunVerdict, computeFinalVerdict } from '../src/queue-finalization.js';
import { writePromptVerificationEvidence } from '../src/prompt-verification-runner.js';
import { resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';

const prompt = `[Orbit] Prompt #6096 — Verification gate fixture

## Task
Change the implementation.

## Verification
- lint reports zero findings
- focused unit test passes

## FAILURE CONDITIONS
- Do not discard work.`;

function completionReport(verification = '') {
  return `<completion_report>
STATUS: Shipped
SUMMARY: Implemented the change.
FILES: src/server.js
COMMIT: abc1234
NOTES: none
${verification ? `VERIFICATION:\n${verification}\n` : ''}</completion_report>`;
}

function finalizationInput(promptContent, report) {
  return {
    result: {
      exitCode: 0,
      completionReport: report,
      commits: [{
        hash: 'abc1234',
        committedAt: '2026-08-07T12:02:00.000Z',
        message: '[Orbit] Prompt #6096 — Verification gate fixture',
        files: ['src/server.js'],
      }],
    },
    prompt: {
      number: '6096',
      content: promptContent,
      startedAt: '2026-08-07T12:00:00.000Z',
      completedAt: '2026-08-07T12:03:00.000Z',
    },
    isCommitReachable: () => true,
  };
}

test('extracts only the declared Verification checklist', () => {
  assert.deepEqual(extractPromptVerificationItems(prompt), [
    'lint reports zero findings',
    'focused unit test passes',
  ]);
});

test('#6358 failed verification is recorded while the shipped result and commit remain authoritative', async () => {
  const report = completionReport([
    '- FAIL | lint reports zero findings | eslint reported 30 no-undef findings',
    '- PASS | focused unit test passes | node --test passed',
  ].join('\n'));
  const verdict = await computeFinalVerdict(finalizationInput(prompt, report));

  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.attributedCommit, 'abc1234');
  assert.equal(verdict.promptVerification.firstUnmet.item, 'lint reports zero findings');
  assert.equal(verdict.promptVerification.firstUnmet.status, 'fail');
  assert.equal(verdict.promptVerification.state, 'verification_failed');
});

test('#6358 settlement records failed verification without replacing the shipped state', async () => {
  const scratch = join(process.cwd(), '.orbit', 'tmp', `verification-6096-${process.pid}`);
  mkdirSync(scratch, { recursive: true });
  const resultPath = join(scratch, 'result.json');
  const report = completionReport([
    '- FAIL | lint reports zero findings | eslint reported 30 no-undef findings',
    '- NOT-RUN | focused unit test passes | runner skipped the focused test',
  ].join('\n'));
  writeFileSync(resultPath, JSON.stringify({
    exitCode: 0,
    expectsCommit: true,
    completionReport: report,
    commits: [{
      hash: 'abc1234',
      committedAt: '2026-08-07T12:02:00.000Z',
      message: '[Orbit] Prompt #6096 — Verification gate fixture',
      files: ['src/server.js'],
    }],
  }));

  try {
    const settled = await computeFinalizeRunVerdict(6096, resultPath, {
      projectRoot: process.cwd(),
      slug: 'orbit',
      row: {
        id: 6096,
        prompt_number: '6096',
        content: prompt,
        started_at: '2026-08-07T12:00:00.000Z',
        completed_at: '2026-08-07T12:03:00.000Z',
        expected_outcome: 'commit',
      },
      isCommitReachable: () => true,
      listCommitFiles: () => ['src/server.js'],
    });

    assert.equal(settled.status, 'completed');
    assert.equal(settled.displayStatus, 'completed');
    assert.equal(settled.finalState, 'SHIPPED');
    assert.equal(settled.commit, 'abc1234');
    assert.equal(settled.terminalReason.state, 'SHIPPED');
    assert.equal(settled.terminalReason.evidence.verificationState, 'verification_failed');
    assert.equal(settled.terminalReason.evidence.verificationReviewRequired, true);
    assert.equal(settled.terminalReason.evidence.verificationChecklist[1].status, 'not-run');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('#6222 finalization treats the sidecar as authoritative over a stale stored checklist', async () => {
  const scratch = join(process.cwd(), '.orbit', 'tmp', `verification-sidecar-6222-${process.pid}`);
  mkdirSync(scratch, { recursive: true });
  const resultPath = join(scratch, '6222.result.json');
  const markedPrompt = `[Orbit] Prompt #6222 — Sidecar authority fixture

## Verification
- [run: node -e "console.log('sidecar-output')"] syntax passes`;
  const item = '[run: node -e "console.log(\'sidecar-output\')"] syntax passes';
  writeFileSync(resultPath, JSON.stringify({
    exitCode: 0,
    expectsCommit: true,
    completionReport: completionReport(),
    commits: [{
      hash: 'abc1234', committedAt: '2026-08-07T12:02:00.000Z',
      message: '[Orbit] Prompt #6222 — Sidecar authority fixture', files: ['src/server.js'],
    }],
  }));

  try {
    await writePromptVerificationEvidence(resultPath, [{
      item,
      status: 'pass',
      answered: true,
      provenance: 'orbit',
      command: 'node -e "console.log(\'sidecar-output\')"',
      exitCode: 0,
      outcome: 'pass',
      executed: true,
      output: '[stdout] sidecar-output',
      outputTruncated: false,
      evidence: 'command: node; outcome: pass; exit code: 0; captured output: sidecar-output',
    }]);
    const settled = await computeFinalizeRunVerdict(6222, resultPath, {
      projectRoot: process.cwd(), slug: 'orbit', executedVerification: [],
      row: {
        id: 6222, prompt_number: '6222', content: markedPrompt,
        started_at: '2026-08-07T12:00:00.000Z', completed_at: '2026-08-07T12:03:00.000Z',
        expected_outcome: 'commit',
        terminal_reason: JSON.stringify({
          state: 'FINALIZING',
          evidence: { verificationChecklist: [{ item, status: 'unreported', evidence: 'No outcome reported', answered: false }] },
        }),
      },
      isCommitReachable: () => true,
      listCommitFiles: () => ['src/server.js'],
    });

    const [stored] = settled.terminalReason.evidence.verificationChecklist;
    assert.equal(stored.status, 'pass');
    assert.equal(stored.command, 'node -e "console.log(\'sidecar-output\')"');
    assert.equal(stored.provenance, 'orbit');
    assert.equal(stored.exitCode, 0);
    assert.equal(stored.output, '[stdout] sidecar-output');
    assert.equal(settled.terminalReason.evidence.verificationComplete, true);
    const cardReadModel = completionReportIntegrity({
      content: markedPrompt,
      status: 'completed',
      started_at: '2026-08-11T12:00:00.000Z',
      report_seen_at: '2026-08-11T12:03:00.000Z',
      report_status: 'Shipped',
      terminal_reason: settled.terminalReason,
    });
    assert.equal(cardReadModel.verificationContract.summary, 'Verification: 1 of 1 checked');
    assert.equal(cardReadModel.verificationContract.items[0].status, 'pass');
    assert.equal(cardReadModel.verificationContract.items[0].provenance, 'orbit');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('all verification items passed keeps the shipped verdict', async () => {
  const report = completionReport([
    '- PASS | lint reports zero findings | eslint exited 0',
    '- PASS | focused unit test passes | 4 tests passed',
  ].join('\n'));
  const verdict = await computeFinalVerdict(finalizationInput(prompt, report));

  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.category, 'shipped');
  assert.equal(verdict.promptVerification.complete, true);
});

test('prompt without Verification keeps existing behavior', async () => {
  const verdict = await computeFinalVerdict(finalizationInput(
    '[Orbit] Prompt #6096 — No verification fixture\n\n## Task\nChange the implementation.',
    completionReport(),
  ));

  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.category, 'shipped');
  assert.equal('promptVerification' in verdict, false);
});

test('#6079 stored success report without per-item outcomes stays unanswered but advisory', async () => {
  const stored6079Prompt = `[Orbit] Prompt #6079 — Fix no-undef findings

## Verification
- npx eslint src/server.js reports ZERO no-undef findings`;
  const verdict = await computeFinalVerdict(finalizationInput(stored6079Prompt, completionReport()));

  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.category, 'shipped');
  assert.equal(verdict.promptVerification.state, 'verification_unreported');
  assert.equal(verdict.promptVerification.complete, false);
  assert.deepEqual(verdict.promptVerification.items, [{
    item: 'npx eslint src/server.js reports ZERO no-undef findings',
    status: 'unreported',
    evidence: 'No outcome reported',
    answered: false,
  }]);
});

test('tolerates object and map report shapes; unparseable prose remains unanswered', () => {
  const objectShape = evaluatePromptVerification({
    promptText: prompt,
    report: {
      verificationResults: {
        'lint reports zero findings': { outcome: 'pass', details: 'eslint exited 0' },
        'focused unit test passes': { outcome: 'pass', details: '4 tests passed' },
      },
    },
  });
  assert.equal(objectShape.complete, true);

  const unparseable = evaluatePromptVerification({ promptText: prompt, report: { verification: 'looked good' } });
  assert.equal(unparseable.complete, false);
  assert.equal(unparseable.state, 'verification_unreported');
  assert.equal(unparseable.items[0].status, 'unreported');
});

test('#6358 the canonical verdict choke point preserves failed evidence without demoting Shipped', () => {
  const correction = applyPromptVerificationVerdictGate({
    verdict: 'shipped',
    promptText: prompt,
    terminalReason: {
      state: 'SHIPPED',
      evidence: { commit: 'abc1234' },
    },
    existingTerminalReason: {
      state: 'PARTIAL',
      evidence: {
        verificationChecklist: [
          { item: 'lint reports zero findings', status: 'fail', evidence: '30 findings' },
          { item: 'focused unit test passes', status: 'pass', evidence: '4 passed' },
        ],
      },
    },
  });

  assert.equal(correction.verdict, 'shipped');
  assert.equal(correction.gated, false);
  assert.equal(correction.verificationState, 'verification_failed');
  assert.equal(correction.terminalReason.state, 'SHIPPED');
  assert.equal(correction.terminalReason.evidence.verificationReviewRequired, true);
  assert.equal(correction.terminalReason.evidence.commit, 'abc1234');
  assert.equal(correction.terminalReason.evidence.verificationChecklist[0].status, 'fail');
});

test('#6190 unreported verification is advisory and does not block dependents', async () => {
  const verdict = await computeFinalVerdict(finalizationInput(prompt, completionReport()));
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.promptVerification.state, 'verification_unreported');

  const settled = applyPromptVerificationVerdictGate({
    verdict: 'shipped',
    promptText: prompt,
    terminalReason: { state: 'SHIPPED', evidence: { commit: 'abc1234' } },
  });
  assert.equal(settled.gated, false);
  assert.equal(settled.verdict, 'shipped');
  assert.equal(settled.terminalReason.state, 'SHIPPED');
  assert.equal(settled.terminalReason.evidence.verificationReviewRequired, true);

  const dependency = resolveDependencySatisfaction({
    dependency: '6096',
    queueRows: [{ id: 6096, status: 'completed', terminal_reason: JSON.stringify(settled.terminalReason) }],
    projectionEntry: {
      number: '6096', status: 'completed', finalState: 'SHIPPED',
      terminalReason: settled.terminalReason, commit: 'abc1234', hasImplementationCommit: true,
    },
    logShipped: true,
  });
  assert.equal(dependency.satisfied, true);
  assert.equal(dependency.resolvedState, 'SHIPPED');
});

test('#6190 finalization persists unreported verification as shipped with advisory evidence', async () => {
  const scratch = join(process.cwd(), '.orbit', 'tmp', `verification-unreported-6113-${process.pid}`);
  mkdirSync(scratch, { recursive: true });
  const resultPath = join(scratch, 'result.json');
  writeFileSync(resultPath, JSON.stringify({
    exitCode: 0,
    expectsCommit: true,
    completionReport: completionReport(),
    commits: [{
      hash: 'abc1234', committedAt: '2026-08-07T12:02:00.000Z',
      message: '[Orbit] Prompt #6096 — Verification gate fixture', files: ['src/server.js'],
    }],
  }));

  try {
    const settled = await computeFinalizeRunVerdict(6096, resultPath, {
      projectRoot: process.cwd(), slug: 'orbit',
      row: {
        id: 6096, prompt_number: '6096', content: prompt,
        started_at: '2026-08-07T12:00:00.000Z', completed_at: '2026-08-07T12:03:00.000Z',
        expected_outcome: 'commit',
      },
      isCommitReachable: () => true,
      listCommitFiles: () => ['src/server.js'],
    });
    assert.equal(settled.status, 'completed');
    assert.equal(settled.displayStatus, 'completed');
    assert.equal(settled.terminalReason.state, 'SHIPPED');
    assert.equal(settled.terminalReason.evidence.verificationReviewRequired, true);
    assert.equal(settled.terminalReason.evidence.verificationAdvisory, true);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('#6358 legacy verification failure cannot block dependents when an implementation commit exists', () => {
  const terminalReason = {
    state: 'VERIFICATION_FAILED',
    headline: 'verification failed: lint reports zero findings',
    evidence: { verificationState: 'verification_failed' },
  };
  const dependency = resolveDependencySatisfaction({
    dependency: '6096',
    queueRows: [{ id: 6096, status: 'partial', terminal_reason: JSON.stringify(terminalReason) }],
    projectionEntry: {
      number: '6096', status: 'partial', finalState: 'PARTIAL', terminalReason,
      commit: 'abc1234', hasImplementationCommit: true,
    },
  });
  assert.equal(dependency.satisfied, true);
  assert.equal(dependency.resolvedState, 'SHIPPED');
  assert.equal(dependency.reason, 'legacy-verification-advisory-with-implementation-commit');
});

test('a reported NOT-RUN with a reason satisfies the contract without becoming PASS', () => {
  const result = evaluatePromptVerification({
    promptText: prompt,
    report: { verification: [
      '- PASS | lint reports zero findings | eslint exited 0',
      '- NOT-RUN | focused unit test passes | runner could not start the test',
    ].join('\n') },
  });
  assert.equal(result.state, 'verification_reported');
  assert.equal(result.complete, true);
  assert.equal(result.canShip, true);
  assert.equal(result.notRun[0].status, 'not-run');
});

test('accepts bulleted, numbered, prefixed, bracketed, and structured report shapes', () => {
  const shapes = [
    '- PASS | lint reports zero findings | eslint exited 0\n- PASS | focused unit test passes | 4 passed',
    '1. PASS: lint reports zero findings | eslint exited 0\n2) PASS: focused unit test passes | 4 passed',
    'Verification 1: [PASS] lint reports zero findings | eslint exited 0\nCheck 2: status=PASS | focused unit test passes | 4 passed',
    '• lint reports zero findings | PASS | eslint exited 0\n• focused unit test passes | PASS | 4 passed',
  ];
  for (const verification of shapes) {
    const result = evaluatePromptVerification({ promptText: prompt, report: { verification } });
    assert.equal(result.state, 'verification_passed', verification);
  }
});

test('stored-report-shaped fixtures remain unreported rather than failed or passing', () => {
  const storedReportFixtures = new Map([
    ['6101', completionReport()],
    ['6103', completionReport()],
    ['6105', completionReport()],
    ['6112', completionReport()],
  ]);
  for (const [number, rawReport] of storedReportFixtures) {
    const result = evaluatePromptVerification({ promptText: prompt, rawReport });
    assert.equal(result.state, 'verification_unreported', `#${number}`);
    assert.equal(result.complete, false, `#${number}`);
  }
});
