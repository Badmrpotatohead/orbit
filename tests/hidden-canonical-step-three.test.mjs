// Claude's Linux sandbox hides the canonical checkout behind a writable tmpfs.
// A run told to `git -C <canonical> merge --ff-only` then advanced master and
// its index in the shared .git while every new file vanished with the mount
// (tip-calc q13, 2026-11-14). Such runs must leave integration to Orbit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendCompletionReportRequirement, buildStepThreeIntegration } from '../src/prompt-preamble.js';

const local = { isolatedWorktreeRun: true, hasRemote: false, canonicalBranch: 'master', canonicalPath: '/home/u/Projects/tip-calc' };

test('a local isolated run whose checkout is visible keeps the ff-merge step', () => {
  assert.match(buildStepThreeIntegration(local), /merge --ff-only/);
});

test('a run whose sandbox hides the canonical checkout is told not to touch it', () => {
  const step = buildStepThreeIntegration({ ...local, canonicalCheckoutHidden: true });
  assert.doesNotMatch(step, /merge --ff-only/);
  assert.doesNotMatch(step, /tip-calc/);
  assert.match(step, /^STEP 3 — Do not integrate\./);
  assert.match(step, /Orbit integrates that branch into master after your report/);
});

test('the flag reaches STEP 3 through the completion-report contract', () => {
  const prompt = appendCompletionReportRequirement('Build it.', { ...local, canonicalCheckoutHidden: true });
  assert.match(prompt, /STEP 3 — Do not integrate\./);
  assert.doesNotMatch(prompt, /merge --ff-only/);
});

test('remote and shared-checkout variants are unchanged by the flag', () => {
  assert.match(buildStepThreeIntegration({ ...local, hasRemote: true, canonicalCheckoutHidden: true }), /git push origin HEAD:master/);
  assert.match(buildStepThreeIntegration({ ...local, isolatedWorktreeRun: false, canonicalCheckoutHidden: true }), /already integrated/);
});
