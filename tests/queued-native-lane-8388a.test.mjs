import test from 'node:test';
import assert from 'node:assert/strict';
import { appendCompletionReportRequirement, buildStepThreeIntegration } from '../src/prompt-preamble.js';
import { resolvePublicationContract } from '../src/publication-contract.js';
import { nativeVerificationForRow, NATIVE_VERIFICATION_INSTRUCTIONS } from '../src/native-verification-contract.js';

const branch = 'codex/native-lane-8388a';
const content = `Repair native lane.\npublication: review-only\npublication_branch: ${branch}\nUse review-only branches and draft PRs with hooks enabled.`;
const project = { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } };

test('#8388a review finish instructions use the lifecycle contract despite a deployment baseline', () => {
  const contract = resolvePublicationContract({ row: { content }, projectConfig: project });
  const prompt = appendCompletionReportRequirement(content, { isolatedWorktreeRun: true,
    assignedPromptNumber: '8388a', canonicalBranch: 'master', publicationContract: contract });
  assert.match(prompt, /git push origin HEAD:refs\/heads\/codex\/native-lane-8388a/);
  assert.match(prompt, /Use hooks and a draft PR/);
  assert.match(prompt, /Do not integrate into a deployment branch/);
  assert.doesNotMatch(prompt, /HEAD:master|merge current master|git -C/);
  assert.match(prompt, /STEP 4 — Do NOT write COMPLETION_LOG/);
});

test('#8388a standalone prompt composition resolves review scope and refuses missing or deployment targets', () => {
  const options = { isolatedWorktreeRun: true, canonicalBranch: 'master' };
  assert.match(appendCompletionReportRequirement(content, options), /HEAD:refs\/heads\/codex\/native-lane-8388a/);
  for (const text of [content.replace(`publication_branch: ${branch}\n`, ''), content.replace(branch, 'master')]) {
    assert.throws(() => appendCompletionReportRequirement(text, options), /explicit non-deployment/);
  }
  const disabled = resolvePublicationContract({ row: { content }, projectConfig: { gitPublish: { mode: 'disabled' } } });
  assert.throws(() => buildStepThreeIntegration({ publicationContract: disabled }), /disabled/);
});

test('#8388a custom review remote and ordinary canonical finish keep their exact destinations', () => {
  const contract = resolvePublicationContract({ row: { content: `${content}\npublication_remote: review` }, projectConfig: project });
  assert.match(buildStepThreeIntegration({ publicationContract: contract }), /git push review HEAD:refs\/heads\/codex\/native-lane-8388a/);
  assert.match(buildStepThreeIntegration({ canonicalBranch: 'master' }), /git push origin HEAD:master/);
});

test('#8388b queued native finish delegates only the exact review ref to the existing publisher', () => {
  const target = 'codex/people-v1-repair-20261024';
  const row = { content: content.replace(branch, target),
    metadata: { nativeVerification: { version: 1, kind: 'postgres16' } } };
  const publicationContract = resolvePublicationContract({ row, projectConfig: project });
  assert.deepEqual(nativeVerificationForRow({ row, projectConfig: project, platform: 'darwin',
    runner: 'codex', executionBoundary: 'workspace-only' }), { version: 1, kind: 'postgres16' });
  const prompt = appendCompletionReportRequirement(row.content, {
    isolatedWorktreeRun: true, assignedPromptNumber: '8388b', canonicalBranch: 'master',
    publicationContract, lifecyclePublication: true,
  });
  assert.match(prompt, /hook-enabled push to origin\/codex\/people-v1-repair-20261024 after the report/);
  assert.match(prompt, /Do not fetch or push from the agent, write deployment refs, or waive hooks/);
  assert.match(prompt, /publisher's remote readback; native acceptance is a separate observation/);
  assert.doesNotMatch(prompt, /git push|HEAD:master|git -C|merge current master/);
  assert.match(NATIVE_VERIFICATION_INSTRUCTIONS, /one long-lived provider/);
  assert.match(NATIVE_VERIFICATION_INSTRUCTIONS, /If another launch is refused after cleanup/);
});
