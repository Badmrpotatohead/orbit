import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  applyPromptVerificationVerdictGate,
  completionReportIntegrity,
  evaluatePromptVerification,
} from '../src/completion-report-integrity.js';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';

const PROMPT = `[Orbit] Prompt #6173 — verification contract fixture

## Task
Make the change.

## Verification
- lint reports zero findings
- focused unit test passes
- service restart check completes

## FAILURE CONDITIONS
- Do not fabricate evidence.`;

function report(lines) {
  return {
    verification: lines.join('\n'),
  };
}

function gateWith(lines) {
  const evaluated = evaluatePromptVerification({ promptText: PROMPT, report: report(lines) });
  return applyPromptVerificationVerdictGate({
    verdict: 'shipped',
    promptText: PROMPT,
    terminalReason: {
      state: 'SHIPPED',
      evidence: { commit: 'abc1234', verificationChecklist: evaluated.items },
    },
  });
}

test('#6173 all declared items answered with PASS evidence reach Shipped', () => {
  const result = gateWith([
    '- PASS | lint reports zero findings | eslint exited 0',
    '- PASS | focused unit test passes | 12 tests passed',
    '- PASS | service restart check completes | restart smoke exited 0',
  ]);
  assert.equal(result.verdict, 'shipped');
  assert.equal(result.gated, false);
  assert.equal(result.verificationState, 'verification_passed');
});

test('#6190 no answers remain visible without withholding Shipped', () => {
  const evaluation = evaluatePromptVerification({ promptText: PROMPT, report: { verification: 'looks good' } });
  assert.equal(evaluation.state, 'verification_unreported');
  assert.deepEqual(evaluation.missing.map(item => item.item), [
    'lint reports zero findings',
    'focused unit test passes',
    'service restart check completes',
  ]);
  const result = gateWith([]);
  assert.equal(result.verdict, 'shipped');
  assert.equal(result.gated, false);
  assert.equal(result.terminalReason.state, 'SHIPPED');
  assert.equal(result.terminalReason.evidence.verificationAdvisory, true);
  assert.equal(result.checklist.every(item => item.answered === false), true);
});

test('#6173 partial answers report exactly which items are missing', () => {
  const evaluation = evaluatePromptVerification({
    promptText: PROMPT,
    report: report(['- PASS | focused unit test passes | 12 tests passed']),
  });
  assert.deepEqual(evaluation.missing.map(item => item.item), [
    'lint reports zero findings',
    'service restart check completes',
  ]);
  assert.equal(evaluation.items[1].status, 'pass');
});

test('#6173 NOT-RUN with a reason is accepted and remains distinct from PASS', () => {
  const result = gateWith([
    '- PASS | lint reports zero findings | eslint exited 0',
    '- PASS | focused unit test passes | 12 tests passed',
    '- NOT-RUN | service restart check completes | requires a server restart',
  ]);
  assert.equal(result.verdict, 'shipped');
  assert.equal(result.verificationState, 'verification_reported');
  assert.equal(result.checklist[2].status, 'not-run');
  assert.equal(result.checklist[2].evidence, 'requires a server restart');
});

test('#6173 PASS without evidence and NOT-RUN without a reason do not satisfy the contract', () => {
  const evaluation = evaluatePromptVerification({
    promptText: PROMPT,
    report: report([
      '- PASS | lint reports zero findings',
      '- PASS | focused unit test passes | 12 tests passed',
      '- NOT-RUN | service restart check completes',
    ]),
  });
  assert.equal(evaluation.state, 'verification_unreported');
  assert.deepEqual(evaluation.missing.map(item => item.evidence), [
    'PASS requires evidence',
    'NOT-RUN requires a reason',
  ]);
});

test('#6173 prose and non-contract synonyms do not count as per-item outcomes', () => {
  const evaluation = evaluatePromptVerification({
    promptText: PROMPT,
    report: report([
      '- SUCCESS | lint reports zero findings | eslint exited 0',
      '- VERIFIED | focused unit test passes | 12 tests passed',
      '- SKIPPED | service restart check completes | requires a restart',
    ]),
  });
  assert.equal(evaluation.state, 'verification_unreported');
  assert.equal(evaluation.missing.length, 3);
});

test('#6358 explicit FAIL remains answered and visible without blocking Shipped', () => {
  const result = gateWith([
    '- FAIL | lint reports zero findings | eslint found 2 errors',
    '- PASS | focused unit test passes | 12 tests passed',
    '- NOT-RUN | service restart check completes | requires a server restart',
  ]);
  assert.equal(result.verdict, 'shipped');
  assert.equal(result.gated, false);
  assert.equal(result.terminalReason.state, 'SHIPPED');
  assert.equal(result.terminalReason.evidence.verificationState, 'verification_failed');
  assert.equal(result.firstUnmet.item, 'lint reports zero findings');
});

test('#6173 prompts without a Verification section keep the existing ship path', () => {
  const result = applyPromptVerificationVerdictGate({
    verdict: 'shipped',
    promptText: '[Orbit] Prompt #6173\n\n## Task\nNo declared checks.',
    terminalReason: { state: 'SHIPPED', evidence: { commit: 'abc1234' } },
  });
  assert.equal(result.verdict, 'shipped');
  assert.equal(result.gated, false);
});

test('#6803 duplicate, reordered, and fuzzy verification ledgers are rejected', () => {
  const promptText = `Task body.\n\n## Verification\n- first exact check\n- second exact check`;
  const duplicate = evaluatePromptVerification({
    promptText,
    report: { verification: [
      '- PASS | first exact check | command: one; result: pass',
      '- PASS | first exact check | command: one again; result: pass',
      '- PASS | second exact check | command: two; result: pass',
    ].join('\n') },
  });
  const reordered = evaluatePromptVerification({
    promptText,
    report: { verification: [
      '- PASS | second exact check | command: two; result: pass',
      '- PASS | first exact check | command: one; result: pass',
    ].join('\n') },
  });
  const fuzzy = evaluatePromptVerification({
    promptText,
    report: { verification: [
      '- PASS | first exact | command: one; result: pass',
      '- PASS | second exact check | command: two; result: pass',
    ].join('\n') },
  });
  assert.equal(duplicate.complete, false);
  assert.equal(reordered.complete, false);
  assert.equal(fuzzy.complete, false);
  assert.equal(fuzzy.items[0].answered, false);
});

test('#6173 historical rows now identify the contract as not yet in force', () => {
  const q543Row = {
    id: 543,
    project: 'orbit',
    prompt_number: '6159',
    content: `[Orbit] Prompt #6159 — Fix verdict split healer writes\n\n## Verification\n- node scripts/heal-verdict-split.js --write --limit 5 applies 5 rows and exits 0`,
    status: 'completed',
    verdict: 'shipped',
    verdict_source: 'inferred',
    report_status: 'Shipped',
    report_summary: 'Implement feature X and fix bug Y.',
    report_seen_at: '2026-08-09T15:44:00.000Z',
    report_status: 'Shipped',
    started_at: '2026-08-09T15:40:00.000Z',
    commit_verified_hash: 'f4ce1b5561527d012d271f6abc8e9e77aec93ad7',
    has_verified_owned_task_commit: 1,
    terminal_reason: {
      state: 'VERIFICATION_UNREPORTED',
      evidence: { verificationState: 'verification_unreported', verificationChecklist: [] },
    },
  };
  const q543 = completionReportIntegrity(q543Row);
  assert.equal(q543.verificationContract.contractSatisfied, true);
  assert.equal(q543.verificationContract.predatesContract, true);

  const q548 = completionReportIntegrity({
    id: 548,
    content: `[Orbit] Prompt #6164 — Finish per-node completion log writes\n\n## Verification\n- a newly completed prompt writes its entry to COMPLETION_LOG.<node>.md, not to COMPLETION_LOG.md`,
    status: 'completed',
    started_at: '2026-08-09T16:00:00.000Z',
    report_seen_at: '2026-08-09T16:04:00.000Z',
    report_status: 'Shipped',
    commit_verified_hash: 'abc1234',
    verdict_source: 'inferred',
    terminal_reason: { state: 'VERIFICATION_UNREPORTED', evidence: { verificationChecklist: [] } },
  });
  assert.equal(q548.verificationContract.contractSatisfied, true);
  assert.equal(q548.verificationContract.predatesContract, true);

  const pipeline = buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows: [{ ...q543Row, terminal_reason: JSON.stringify(q543Row.terminal_reason) }], total: 1 }) },
    activeProcesses: [],
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 20 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    nowMs: Date.parse('2026-08-09T18:00:00.000Z'),
  });
  const [pipelineItem] = JSON.parse(pipeline.body).items;
  assert.equal(pipelineItem.status, 'completed');
  assert.equal(pipelineItem.verdict, 'shipped');
  assert.equal(pipelineItem.finalState, 'SHIPPED');
});

test('#6173 pipeline card, completion log, and actual mobile PWA render the shared per-item result', () => {
  const sources = {
    pipeline: readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8'),
    completionLog: readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    mobilePwa: readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8'),
  };
  assert.match(sources.pipeline, /data-rp-verification-contract/);
  assert.match(sources.completionLog, /data-completion-verification-contract/);
  assert.match(sources.mobilePwa, /data-orbit-prompt-verification/);
  for (const [surface, source] of Object.entries(sources)) {
    assert.match(source, /reportIntegrity/, `${surface} consumes the canonical annotation`);
    assert.doesNotMatch(source, /extractPromptVerificationItems|evaluatePromptVerification/, `${surface} must not evaluate the contract`);
  }
});

test('#6173 contract parsing and evaluation have exactly one implementation module', () => {
  const integrity = readFileSync(new URL('../src/completion-report-integrity.js', import.meta.url), 'utf8');
  const compatibility = readFileSync(new URL('../src/prompt-verification.js', import.meta.url), 'utf8');
  assert.match(integrity, /SINGLE SOURCE OF TRUTH:[\s\S]*verification-contract parsing\/evaluation/);
  assert.equal((integrity.match(/function evaluateVerificationItems\s*\(/g) || []).length, 1);
  assert.doesNotMatch(compatibility, /function\s+(?:evaluatePromptVerification|extractPromptVerificationItems|applyPromptVerificationVerdictGate)\s*\(/);
  assert.match(compatibility, /from '\.\/completion-report-integrity\.js'/);
});
