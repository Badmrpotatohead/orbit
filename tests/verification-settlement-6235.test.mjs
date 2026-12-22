import assert from 'node:assert/strict';
import test from 'node:test';

import { applySettlementVerdictGates } from '../src/post-publish-assertions.js';

const OPEN = '<completion' + '_report>';
const CLOSE = '</completion' + '_report>';

function prompt(items) {
  return `[Orbit] Prompt #6235 — settlement verification fixture

## Verification
${items.map(item => `- ${item}`).join('\n')}

## FAILURE CONDITIONS
- Do not discard verification evidence.`;
}

function rawReport(lines) {
  return [
    OPEN,
    'STATUS: Shipped',
    'SUMMARY: Exercised the settlement verification fixture.',
    'FILES: src/example.js',
    'COMMIT: not-a-commit',
    'VERIFICATION:',
    ...lines.map(line => `- ${line}`),
    CLOSE,
  ].join('\n');
}

test('#6358 settlement records a failed check without withholding Shipped', () => {
  const items = [
    'alpha check completes',
    'beta check completes',
    'gamma check completes',
    'delta check completes',
  ];
  const verification = [
    `PASS | ${items[0]} | command: alpha; result: passed`,
    `PASS | ${items[1]} | command: beta; result: passed`,
    `PASS | ${items[2]} | command: gamma; result: passed`,
    `FAIL | ${items[3]} | command: delta; result: assertion failed`,
  ];
  const result = applySettlementVerdictGates({
    verdict: 'shipped',
    promptText: prompt(items),
    terminalReason: { state: 'SHIPPED', evidence: {} },
    report: { verification },
    rawReport: rawReport(verification),
  });

  assert.equal(result.checklist.filter(item => item.answered).length, 4);
  assert.equal(result.checklist.length, 4);
  assert.equal(result.verificationState, 'verification_failed');
  assert.equal(result.verdict, 'shipped');
  assert.equal(result.gated, false);
  assert.equal(result.terminalReason.state, 'SHIPPED');
  assert.equal(result.terminalReason.evidence.verificationReviewRequired, true);
});

test('#6235 settlement never downgrades an answered stored checklist', () => {
  const items = ['stored alpha survives', 'stored beta survives'];
  const storedChecklist = items.map((item, index) => ({
    item,
    status: 'pass',
    evidence: `stored evidence ${index + 1}`,
    answered: true,
    provenance: 'agent',
  }));
  const result = applySettlementVerdictGates({
    verdict: 'shipped',
    promptText: prompt(items),
    terminalReason: { state: 'SHIPPED', evidence: {} },
    existingTerminalReason: {
      state: 'SHIPPED',
      evidence: { verificationChecklist: storedChecklist },
    },
    report: {},
    rawReport: '',
  });

  assert.equal(result.verdict, 'shipped');
  assert.equal(result.verificationState, 'verification_passed');
  assert.deepEqual(
    result.checklist.map(({ item, status, evidence, answered }) => ({ item, status, evidence, answered })),
    storedChecklist.map(({ item, status, evidence, answered }) => ({ item, status, evidence, answered })),
  );
});

test('#6235 genuinely absent items remain advisory with a parser diagnostic', () => {
  const result = applySettlementVerdictGates({
    verdict: 'shipped',
    promptText: prompt(['missing alpha remains advisory', 'missing beta remains advisory']),
    terminalReason: { state: 'SHIPPED', evidence: {} },
    report: {},
    rawReport: rawReport([]),
  });

  assert.equal(result.verdict, 'shipped');
  assert.equal(result.gated, false);
  assert.equal(result.terminalReason.evidence.verificationAdvisory, true);
  assert.equal(typeof result.terminalReason.evidence.verificationParseDiagnostic, 'string');
  assert.notEqual(result.terminalReason.evidence.verificationParseDiagnostic.trim(), '');
});
