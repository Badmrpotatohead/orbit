import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendCompletionReportRequirement,
  COMPLETION_REPORT_BLOCK,
  ISOLATED_COMPLETION_REPORT_BLOCK,
  buildStepThreeIntegration,
} from './prompt-preamble.js';
import {
  applyPromptVerificationVerdictGate,
  evaluatePromptVerification,
} from './completion-report-integrity.js';

test('appendCompletionReportRequirement appends the completion report block at the end', () => {
  const prompt = appendCompletionReportRequirement('Implement the requested fix.');

  assert.ok(prompt.endsWith(COMPLETION_REPORT_BLOCK), 'completion report block must be the final suffix');
  assert.ok(prompt.includes('Implement the requested fix.'), 'original prompt content should remain intact');
  assert.match(prompt, /Implement the requested fix\.\n\n## REQUIRED: Finish by committing, THEN reporting/);
  assert.match(prompt, /audit\/investigation findings/);
  assert.match(prompt, /context\/audits\/<short-name>\.md and commit them/);
});

test('appendCompletionReportRequirement isolated variant drops log-write instructions (worktree isolation Phase 3)', () => {
  const prompt = appendCompletionReportRequirement('Implement the requested fix.', { isolatedWorktreeRun: true });
  assert.match(prompt, /Do NOT write COMPLETION_LOG\.md or COMPLETION_LOG\.archive\.md/);
  assert.doesNotMatch(prompt, /write to COMPLETION_LOG\.archive\.md/);
  assert.match(prompt, /<completion_report>/);
});

test('appendCompletionReportRequirement names assigned number for collision-bumped rows', () => {
  const prompt = appendCompletionReportRequirement('[Orbit] Prompt #3481a - Fix attribution.', {
    assignedPromptNumber: '3481a',
    originalPromptNumber: '3481',
  });

  assert.match(prompt, /Assigned number #3481a replaces collision-bumped #3481/);
  assert.match(prompt, /Use only #3481a in the commit subject/);
  assert.match(prompt, /never use #3481 for this run/);
});

test('appendCompletionReportRequirement does not add assigned-number text for non-bumped rows', () => {
  const prompt = appendCompletionReportRequirement('[Orbit] Prompt #3482 - Normal prompt.', {
    assignedPromptNumber: '3482',
    originalPromptNumber: '3482',
  });

  assert.equal(prompt.includes('Assigned prompt number:'), false);
});

test('appendCompletionReportRequirement keeps declared verification items only in the task body', () => {
  const prompt = appendCompletionReportRequirement(`Task body.\n\n## Verification\n- lint exits zero\n2. card shows the review state\n\n## Scope\nFocused.`);

  assert.equal(prompt.match(/lint exits zero/g)?.length, 1);
  assert.equal(prompt.match(/card shows the review state/g)?.length, 1);
  assert.match(prompt, /single authoritative ## Verification list/);
});

test('verification is classified and recorded before the commit step', () => {
  const prompt = appendCompletionReportRequirement(`Task body.\n\n## Verification\n- [run: npm test] tests pass\n- the card renders on mobile`);

  assert.ok(prompt.indexOf('PRE-COMMIT VERIFICATION') < prompt.indexOf('STEP 2 — Commit your work'));
  assert.match(prompt, /Do not run or report items beginning `\[run: \.\.\.\]`/);
  assert.match(prompt, /Orbit executes those after the session/);
  assert.match(prompt, /For each unmarked item/);
  assert.match(prompt, /NOT-RUN \| <exact item> \| reason: <concrete reason>/);
  assert.match(prompt, /Do not commit until every unmarked item has an outcome/);
  assert.doesNotMatch(prompt, /\| \[run: npm test\] tests pass \|/);
  assert.equal(prompt.match(/the card renders on mobile/g)?.length, 1);
});

test('declared verification makes the field mandatory without plausible example answers', () => {
  const prompt = appendCompletionReportRequirement(`Task body.\n\n## Verification\n- npm test exits zero`);

  assert.match(prompt, /VERIFICATION is mandatory/);
  assert.match(prompt, /Missing, duplicated, reordered, placeholder, or unsupported PASS lines remain unanswered/);
  assert.doesNotMatch(prompt, /Omit this field/i);
  assert.doesNotMatch(prompt, /Implement feature X and fix bug Y/);
  assert.doesNotMatch(prompt, /8a4b2c1d/);
  assert.doesNotMatch(prompt, /STATUS: Shipped/);
  assert.match(prompt, /STATUS: <Shipped, Partial, or Failed>/);
});

test('a prompt with only [run: ...] items tells the agent Orbit owns the outcomes', () => {
  const prompt = appendCompletionReportRequirement(`Task body.\n\n## Verification\n- [run: node -e "process.exit(0)"] passes`);
  assert.match(prompt, /Do not run or report items beginning `\[run: \.\.\.\]`; Orbit executes those after the session/);
  assert.doesNotMatch(prompt, /<PASS, FAIL, or NOT-RUN> \| \[run:/);
});

test('simulated runnable report answers each item with command and result evidence', () => {
  const promptText = `Task body.\n\n## Verification\n- lint exits zero\n- focused tests pass`;
  const evaluated = evaluatePromptVerification({
    promptText,
    report: {
      verification: [
        '- PASS | lint exits zero | command: npm run lint; result: exited 0',
        '- PASS | focused tests pass | command: node --test src/prompt-preamble.test.js; result: 7 tests passed',
      ].join('\n'),
    },
  });

  assert.equal(evaluated.canShip, true);
  assert.deepEqual(evaluated.items.map(item => item.status), ['pass', 'pass']);
  assert.ok(evaluated.items.every(item => /command: .+; result: .+/.test(item.evidence)));
});

test('simulated observational NOT-RUN with a reason is answered and does not block Shipped', () => {
  const promptText = `Task body.\n\n## Verification\n- the card renders on mobile`;
  const evaluated = evaluatePromptVerification({
    promptText,
    report: {
      verification: '- NOT-RUN | the card renders on mobile | reason: live visual sessions are disabled',
    },
  });
  const gated = applyPromptVerificationVerdictGate({
    verdict: 'shipped',
    promptText,
    terminalReason: {
      state: 'SHIPPED',
      evidence: { verificationChecklist: evaluated.items },
    },
  });

  assert.equal(evaluated.state, 'verification_reported');
  assert.equal(evaluated.items[0].answered, true);
  assert.equal(evaluated.items[0].status, 'not-run');
  assert.equal(gated.verdict, 'shipped');
});

test('a report missing mandatory verification stays visible but is advisory', () => {
  const promptText = `Task body.\n\n## Verification\n- focused tests pass`;
  const gated = applyPromptVerificationVerdictGate({
    verdict: 'shipped',
    promptText,
    terminalReason: { state: 'SHIPPED', evidence: {} },
  });

  assert.equal(gated.verdict, 'shipped');
  assert.equal(gated.gated, false);
  assert.equal(gated.terminalReason.state, 'SHIPPED');
  assert.equal(gated.checklist[0].answered, false);
  assert.equal(gated.terminalReason.evidence.verificationAdvisory, true);
});

test('simulated end-to-end prompt preserves the completed checklist through verdict gating', () => {
  const promptText = `Task body.\n\n## Verification\n- focused tests pass\n- the mobile card renders correctly`;
  const dispatchedPrompt = appendCompletionReportRequirement(promptText, { isolatedWorktreeRun: true });
  const finalReport = `<completion_report>
STATUS: Shipped
SUMMARY: Updated the verification scaffold and its tests.
FILES: src/prompt-preamble.js, src/prompt-preamble.test.js
COMMIT: abc1234
NOTES: simulated end-to-end contract exercise
VERIFICATION:
- PASS | focused tests pass | command: node --test src/prompt-preamble.test.js; result: tests passed
- NOT-RUN | the mobile card renders correctly | reason: live visual verification is disabled
TOKENS: unknown
</completion_report>`;
  const evaluated = evaluatePromptVerification({ promptText: dispatchedPrompt, rawReport: finalReport });
  const gated = applyPromptVerificationVerdictGate({
    verdict: 'shipped',
    promptText: dispatchedPrompt,
    terminalReason: {
      state: 'SHIPPED',
      evidence: { verificationChecklist: evaluated.items },
    },
  });

  assert.deepEqual(
    evaluated.items.map(({ item, status, answered }) => ({ item, status, answered })),
    [
      { item: 'focused tests pass', status: 'pass', answered: true },
      { item: 'the mobile card renders correctly', status: 'not-run', answered: true },
    ],
  );
  assert.equal(gated.verdict, 'shipped');
});

// ── STEP 3 — developer integration (Chris's decision, proven on cadenze-api
// q11069 and the canary-b braid q11070/71/72) ───────────────────────────────

test('isolated-worktree remoted project gets the STEP 3 remote fetch/merge/push instructions with the right branch and remote', () => {
  const prompt = appendCompletionReportRequirement('Implement the requested fix.', {
    isolatedWorktreeRun: true,
    hasRemote: true,
    canonicalBranch: 'main',
    remoteName: 'origin',
  });

  assert.match(prompt, /STEP 3 — Integrate\. Fetch origin/);
  assert.match(prompt, /merge current main into your run branch/);
  assert.match(prompt, /git push origin HEAD:main/);
  assert.match(prompt, /fetch, merge, and retry until your work is an ancestor of origin\/main/);
  assert.doesNotMatch(prompt, /fast-forward the canonical checkout/);
  assert.doesNotMatch(prompt, /merge --ff-only/);
  assert.match(prompt, /integration path \(remote push to origin\/main\)/);
});

test('isolated remoteless project gets the STEP 3 ff-only dance with the right canonical path', () => {
  const prompt = appendCompletionReportRequirement('Implement the requested fix.', {
    isolatedWorktreeRun: true,
    hasRemote: false,
    canonicalBranch: 'master',
    canonicalPath: 'C:\\Sivants Projects\\some-repo',
  });

  assert.match(prompt, /STEP 3 — Integrate\. No remote is configured\./);
  assert.match(prompt, /Merge current master into your run branch/);
  assert.match(prompt, /git -C "C:\\Sivants Projects\\some-repo" merge --ff-only <sha-of-your-merge-commit>/);
  assert.match(prompt, /If the branch moved, merge again and retry/);
  assert.match(prompt, /retry an index\.lock after ~10 seconds/);
  assert.doesNotMatch(prompt, /git push/);
  assert.match(prompt, /ff-merge is the only permitted canonical-checkout operation/);
  assert.match(prompt, /integration path \(ff-only merge into the canonical checkout at C:\\Sivants Projects\\some-repo\)/);
});

test('shared-worktree remoted project gets fetch/merge/push with no ff-only dance', () => {
  const prompt = appendCompletionReportRequirement('Implement the requested fix.', {
    isolatedWorktreeRun: false,
    hasRemote: true,
    canonicalBranch: 'main',
  });

  assert.match(prompt, /STEP 3 — Integrate\. In the shared canonical checkout/);
  assert.match(prompt, /git push origin HEAD:main/);
  assert.doesNotMatch(prompt, /merge --ff-only/);
});

test('shared-worktree remoteless project gets a no-op STEP 3 since the commit already lands on canonical', () => {
  const prompt = appendCompletionReportRequirement('Implement the requested fix.', {
    isolatedWorktreeRun: false,
    hasRemote: false,
  });

  assert.match(prompt, /the STEP 2 commit is already integrated/);
  assert.doesNotMatch(prompt, /git push/);
  assert.doesNotMatch(prompt, /merge --ff-only/);
});

test('STEP 3 universal rails forbid force-push, rebase\\/reset, and discarding others\' work in every variant', () => {
  for (const opts of [
    { isolatedWorktreeRun: true, hasRemote: true },
    { isolatedWorktreeRun: true, hasRemote: false, canonicalPath: '/repo' },
    { isolatedWorktreeRun: false, hasRemote: true },
    { isolatedWorktreeRun: false, hasRemote: false },
  ]) {
    const block = buildStepThreeIntegration(opts);
    assert.match(block, /never force-push/);
    assert.match(block, /rebase\/reset the canonical branch/);
    assert.match(block, /discard others' work/);
    assert.match(block, /resolve conflicts by deleting contributions/);
    assert.match(block, /commit inside the canonical checkout/);
  }
});

test('STEP 3 falls back to a generic canonical-branch label when no branch is supplied', () => {
  const prompt = appendCompletionReportRequirement('Implement the requested fix.', {
    isolatedWorktreeRun: true,
    hasRemote: true,
  });
  assert.match(prompt, /the project's current canonical branch/);
});

test('step ordering and renumbering are correct: work -> verify -> commit -> integrate -> completion log -> report', () => {
  const isolatedPrompt = appendCompletionReportRequirement('Task body.', {
    isolatedWorktreeRun: true,
    hasRemote: true,
    canonicalBranch: 'main',
  });
  const sharedPrompt = appendCompletionReportRequirement('Task body.', {
    isolatedWorktreeRun: false,
    hasRemote: true,
    canonicalBranch: 'main',
  });

  for (const prompt of [isolatedPrompt, sharedPrompt]) {
    const iStep1 = prompt.indexOf('STEP 1 — Implement the task completely');
    const iVerify = prompt.indexOf('PRE-COMMIT VERIFICATION');
    const iStep2 = prompt.indexOf('STEP 2 — Commit your work');
    const iStep3 = prompt.indexOf('STEP 3 — Integrate.');
    const iStep4 = prompt.indexOf('STEP 4 —');
    const iStep5 = prompt.indexOf('STEP 5 — End with exactly this report structure');
    assert.ok([iStep1, iVerify, iStep2, iStep3, iStep4, iStep5].every((i) => i >= 0), 'every step marker must be present');
    assert.ok(iStep1 < iVerify, 'work precedes verification');
    assert.ok(iVerify < iStep2, 'verification precedes commit');
    assert.ok(iStep2 < iStep3, 'commit precedes integration');
    assert.ok(iStep3 < iStep4, 'integration precedes the completion-log step');
    assert.ok(iStep4 < iStep5, 'completion-log step precedes the final report');
    // no dangling "STEP 3"/"STEP 4" text pointing at the old (pre-insertion) steps
    assert.doesNotMatch(prompt, /STEP 3 — (Do NOT write|ONLY AFTER)/);
    assert.doesNotMatch(prompt, /STEP 4 — Output the following completion report/);
  }
});

test('default exported blocks (no integration options passed) still exactly match appendCompletionReportRequirement output — back-compat with pre-existing consumers', () => {
  const sharedPrompt = appendCompletionReportRequirement('Implement the requested fix.');
  assert.ok(sharedPrompt.endsWith(COMPLETION_REPORT_BLOCK));

  const isolatedPrompt = appendCompletionReportRequirement('Implement the requested fix.', { isolatedWorktreeRun: true });
  assert.ok(isolatedPrompt.endsWith(ISOLATED_COMPLETION_REPORT_BLOCK));
});
