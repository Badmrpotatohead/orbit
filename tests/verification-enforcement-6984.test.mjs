import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  applyPromptVerificationVerdictGate,
  evaluatePromptVerification,
  extractPromptVerificationItems,
  verificationReviewRequiredForState,
} from '../src/completion-report-integrity.js';
import { buildVerificationRepairEvidence } from '../src/completion-report-verification-repair.js';
import { repromptLiveAgentForMissingVerification } from '../src/completion-report-verification-reprompt.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';

const PROMPT = `[Orbit] Prompt #6984 — verification fixture

## Verification
- first requirement
- second requirement

## FAILURE CONDITIONS
- none`;

function terminalRow(id, terminalReason, createdAt = '2026-08-30T00:00:00.000Z') {
  return {
    id,
    project: 'orbit',
    status: 'completed',
    verdict: 'shipped',
    prompt_number: String(7000 + id),
    content: PROMPT,
    started_at: '2026-08-30T00:00:00.000Z',
    report_seen_at: '2026-08-30T00:00:00.000Z',
    report_status: 'Shipped',
    commit_verified_hash: 'a'.repeat(40),
    created_at: createdAt,
    terminal_reason: JSON.stringify(terminalReason),
  };
}

test('#7127 silence produces a distinct Pipeline outcome with accept, retry, and supersede', () => {
  const gate = applyPromptVerificationVerdictGate({
    verdict: 'shipped',
    promptText: PROMPT,
    terminalReason: { state: 'SHIPPED', headline: 'Shipped', evidence: { commit: 'a'.repeat(40) } },
    report: { status: 'Shipped', summary: 'work completed', commit: 'a'.repeat(40) },
    rawReport: '<completion_report>\nSTATUS: Shipped\nSUMMARY: work completed\nCOMMIT: aaaaaaa\n</completion_report>',
  });
  assert.equal(gate.verdict, 'shipped', 'Git-supported shipping remains non-blocking');
  assert.equal(gate.terminalReason.state, 'SHIPPED');
  assert.match(gate.terminalReason.headline, /Shipped with verification omitted — 2 unanswered/);
  assert.equal(gate.terminalReason.evidence.verificationParseDiagnostic, '(no verification report content)');
  assert.equal(gate.terminalReason.evidence.verificationReviewRequired, true);

  const inventory = buildNeedsYouInventory({ rows: [terminalRow(1, gate.terminalReason)] });
  assert.equal(inventory.needsYou.length, 0);
  assert.equal(inventory.reference[0].kind, 'verification_unreported');
  assert.equal(inventory.reference[0].severity, 'error');
  assert.equal(inventory.reference[0].admission.surface, 'pipeline');
  assert.match(inventory.reference[0].reason, /omitted entirely; 2 items went unanswered/);
  assert.deepEqual(inventory.reference[0].actions.map(action => action.type), [
    'accept-verification', 'retry', 'supersede',
  ]);
  assert.notEqual(inventory.reference[0].kind, 'verification_failed');

  const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboardSource, /data-needs-you-severity="\$\{severity\}"/);
  assert.match(dashboardSource, /action\.type === 'accept-verification'/);
  assert.match(dashboardSource, /\/accept-verification/);
});

test('#6984 reasoned NOT-RUN answers comply and remain distinct from silence', () => {
  const verification = [
    'NOT-RUN | first requirement | reason: fixture cannot reach the external service',
    'NOT-RUN | second requirement | reason: fixture has no production credentials',
  ].join('\n');
  const evaluation = evaluatePromptVerification({
    promptText: PROMPT,
    report: { verification },
    rawReport: `VERIFICATION: ${verification}`,
  });
  assert.equal(evaluation.state, 'verification_reported');
  assert.equal(evaluation.complete, true);
  assert.equal(evaluation.missing.length, 0);
  assert.equal(evaluation.reportContentMissing, false);
  assert.equal(evaluation.severity, 'info');
  assert.equal(evaluation.reviewRequired, false);
});

test('#6984 a live omission is re-prompted exactly once before settlement', () => {
  const evaluation = evaluatePromptVerification({
    promptText: PROMPT,
    report: { status: 'Shipped', summary: 'done' },
    rawReport: '<completion_report>\nSTATUS: Shipped\nSUMMARY: done\n</completion_report>',
  });
  const writes = [];
  const first = repromptLiveAgentForMissingVerification({
    evaluation,
    processAlive: true,
    alreadyReprompted: false,
    write: message => writes.push(message),
  });
  const second = repromptLiveAgentForMissingVerification({
    evaluation,
    processAlive: true,
    alreadyReprompted: first.reprompted,
    write: message => writes.push(message),
  });
  assert.equal(first.reprompted, true);
  assert.equal(second.reprompted, false);
  assert.equal(second.reason, 'already-reprompted');
  assert.equal(writes.length, 1);
  assert.match(writes[0], /mandatory VERIFICATION section/);
  assert.match(writes[0], /NOT-RUN \| first requirement \| reason:/);

  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(serverSource, /repromptLiveAgentForMissingVerification/);
  assert.match(serverSource, /_verificationSectionReprompted = true/);
});

test('#6984 nested checklist details count under their headers instead of as peers', () => {
  const nested = `[Orbit] Prompt #28 — Marketing fixture

## Verification
- Validate the primary behavior.
- Add focused tests proving:
${Array.from({ length: 12 }, (_, index) => `  - focused proof ${index + 1}`).join('\n')}
- Cover the remaining edge cases:
${Array.from({ length: 6 }, (_, index) => `  - edge case ${index + 1}`).join('\n')}
- Run the complete verification suite.

## FAILURE CONDITIONS
- none`;
  const verificationSection = nested.split('## FAILURE CONDITIONS')[0];
  assert.equal((verificationSection.match(/^\s*[-*+]\s+/gm) || []).length, 22, 'fixture preserves the inflated flattened count');
  assert.deepEqual(extractPromptVerificationItems(nested), [
    'Validate the primary behavior.',
    'Add focused tests proving:',
    'Cover the remaining edge cases:',
    'Run the complete verification suite.',
  ]);
});

test('#6984 integrity and repair paths agree on review-required for every state', () => {
  const states = [null, 'verification_passed', 'verification_reported', 'verification_failed', 'verification_unreported'];
  for (const state of states) {
    const expected = ['verification_failed', 'verification_unreported'].includes(state);
    assert.equal(verificationReviewRequiredForState(state), expected, state || 'no-contract');
    assert.equal(buildVerificationRepairEvidence({}, {
      state,
      complete: !expected,
      items: [],
    }).verificationReviewRequired, expected, state || 'no-contract');
  }
});

test('#6984 accepting review clears Needs You while retaining the historical omission', () => {
  const gate = applyPromptVerificationVerdictGate({ verdict: 'shipped', promptText: PROMPT });
  const accepted = {
    ...gate.terminalReason,
    evidence: {
      ...gate.terminalReason.evidence,
      verificationReviewRequired: false,
      verificationAccepted: true,
    },
  };
  const inventory = buildNeedsYouInventory({ rows: [terminalRow(2, accepted)] });
  assert.equal(inventory.needsYou.length, 0);
  assert.equal(inventory.reference.length, 0);
});

test('#7127 all 98 historical unreported rows remain detected on the Pipeline surface', () => {
  const gate = applyPromptVerificationVerdictGate({ verdict: 'shipped', promptText: PROMPT });
  const rows = Array.from({ length: 98 }, (_, index) => ({
    ...terminalRow(
      index + 1,
      gate.terminalReason,
      `2026-08-${String((index % 28) + 1).padStart(2, '0')}T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
    ),
    project: index % 2 === 0 ? 'orbit' : 'marketing',
  }));
  const inventory = buildNeedsYouInventory({ rows });
  assert.equal(inventory.needsYou.length, 0);
  assert.equal(inventory.reference.length, 98);
  assert.ok(inventory.reference.every(item => item.kind === 'verification_unreported'));
  assert.ok(inventory.reference.every(item => item.admission.surface === 'pipeline'));
});
