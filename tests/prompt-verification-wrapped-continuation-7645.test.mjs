import assert from 'node:assert/strict';
import test from 'node:test';

import {
  evaluatePromptVerification,
  extractPromptVerificationSpecs,
} from '../src/completion-report-integrity.js';

// #7645 — a Verification bullet that wraps onto a following, two-space-indented
// continuation line (Markdown's normal reflow of a long list item) was being
// truncated at the line break: extractPromptVerificationSpecs kept only the
// first line, so the agent's full-sentence answer never keyed to it and the
// item showed as unanswered on the operator's Report integrity badge even
// though every item had actually been answered. This is #7634's exact shape
// (row q12306): reproduced verbatim below.
const WRAPPED_ITEM_FULL_TEXT = "Failing-first test: after a proven-integrated row, advancing the target does not re-check it or change its updated_at; an unmerged row is re-checked.";

function wrappedPrompt(items) {
  return `[Orbit] Prompt #7634 — fixture reproducing #7645's wrapped-bullet shape

## Task
Change the implementation.

## Verification
${items.join('\n')}

## FAILURE CONDITIONS
- none`;
}

const SIX_ITEM_PROMPT = wrappedPrompt([
  '- lint reports zero findings',
  '- Failing-first test: after a proven-integrated row, advancing the target does not re-check it or',
  '  change its updated_at; an unmerged row is re-checked.',
  '- focused unit test passes',
  '- a MERGED row is not re-checked when the target merely advances',
  '- an audit-only write does not bump updated_at',
  '- Run the completion-report-integrity suite through scripts/run-electron-node-test.mjs.',
]);

test('#7645 a wrapped bullet with two-space continuation extracts as one full-sentence item', () => {
  const specs = extractPromptVerificationSpecs(SIX_ITEM_PROMPT);
  assert.equal(specs.length, 6, 'six declared items, not seven lines');
  assert.deepEqual(specs.map(spec => spec.item), [
    'lint reports zero findings',
    WRAPPED_ITEM_FULL_TEXT,
    'focused unit test passes',
    'a MERGED row is not re-checked when the target merely advances',
    'an audit-only write does not bump updated_at',
    'Run the completion-report-integrity suite through scripts/run-electron-node-test.mjs.',
  ]);
});

test('#7645 a report answering the wrapped items with full sentences evaluates to verification_passed with 0 missing', () => {
  const report = {
    verification: [
      `PASS | lint reports zero findings | eslint exited 0`,
      `PASS | ${WRAPPED_ITEM_FULL_TEXT} | node --test 7/7 pass`,
      `PASS | focused unit test passes | node --test passed`,
      `PASS | a MERGED row is not re-checked when the target merely advances | assertion held`,
      `PASS | an audit-only write does not bump updated_at | assertion held`,
      `PASS | Run the completion-report-integrity suite through scripts/run-electron-node-test.mjs. | 55/55 pass`,
    ].join('\n'),
  };
  const result = evaluatePromptVerification({ promptText: SIX_ITEM_PROMPT, report });
  assert.equal(result.state, 'verification_passed');
  assert.equal(result.complete, true);
  assert.equal(result.missing.length, 0);
  assert.equal(result.items.filter(item => item.answered).length, 6);
});

test('#7645 sub-bullets under a root item still do not become extra items (Marketing #28 shape)', () => {
  // Regression guard alongside the existing coverage in verification-enforcement-6984.test.mjs:
  // a sub-bullet is itself a list item, so it starts its own outline entry
  // instead of being absorbed as a continuation of its parent.
  const nested = wrappedPrompt([
    '- Add focused tests proving:',
    '  - detail one',
    '  - detail two',
    '- Run the complete verification suite.',
  ]);
  const specs = extractPromptVerificationSpecs(nested);
  assert.deepEqual(specs.map(spec => spec.item), [
    'Add focused tests proving:',
    'Run the complete verification suite.',
  ]);
});

test('#7645 a blank line after an item ends it; a following unindented paragraph is not joined', () => {
  const withBlank = wrappedPrompt([
    '- Blank-line test: the item stops here.',
    '',
    'This paragraph is not indented and follows a blank line; it must not join.',
    '- final item',
  ]);
  const specs = extractPromptVerificationSpecs(withBlank);
  assert.deepEqual(specs.map(spec => spec.item), [
    'Blank-line test: the item stops here.',
    'final item',
  ]);
});

test('#7645 a [run: ...] item whose command wraps still parses as runnable with the joined command', () => {
  const withWrappedRun = wrappedPrompt([
    '- [run: node scripts/run-electron-node-test.mjs --test-force-exit tests/foo.test.mjs',
    '  tests/bar.test.mjs] the marked suite runs clean',
  ]);
  const specs = extractPromptVerificationSpecs(withWrappedRun);
  assert.equal(specs.length, 1);
  assert.equal(specs[0].runnable, true);
  assert.equal(specs[0].command, 'node scripts/run-electron-node-test.mjs --test-force-exit tests/foo.test.mjs tests/bar.test.mjs');
  assert.equal(specs[0].description, 'the marked suite runs clean');
});

test('#7645 q12304 (#7623a) report shape: recorded as a known limit, not fixed by this change', () => {
  // q12304's stored verificationParseDiagnostic was literally "see below." — the
  // agent's completion_report envelope contained "VERIFICATION: see below."
  // and then closed with </completion_report>; the actual PASS/FAIL/NOT-RUN
  // ledger was pasted as a *second*, separate "VERIFICATION:" section AFTER
  // the closing tag. completion-log.js's extractCompletionReportBlock captures
  // only the text strictly between <completion_report> and </completion_report>
  // (src/completion-log.js, sliceBlock: `content: filteredCandidate.slice(openEnd + 1, closeIdx)`)
  // — the trailing ledger is discarded there, before evaluatePromptVerification's
  // rawReport/report ever see it. That loss is not in parseVerificationLines or
  // verificationReportObservation (this module), so it is not fixed here; the
  // shape below is what those two functions actually receive in production and
  // this test documents that they still (correctly, given the input) cannot
  // recover it. See Prompt #7645's completion report NOTES and Agent Wiki finding.
  const promptText = wrappedPrompt([
    '- item one', '- item two', '- item three', '- item four', '- item five', '- item six',
  ]);
  const rawReport = [
    'STATUS: Shipped',
    'SUMMARY: fixture reproducing q12304 (#7623a)',
    'FILES: src/server.js',
    'COMMIT: aca2c4f7a72787389651ae04cdaf887381592040',
    'NOTES: fixture',
    'VERIFICATION: see below.',
    'TOKENS: unknown',
  ].join('\n');
  const result = evaluatePromptVerification({ promptText, rawReport });
  assert.equal(result.state, 'verification_unreported');
  assert.equal(result.complete, false);
  assert.equal(result.missing.length, 6);
});
