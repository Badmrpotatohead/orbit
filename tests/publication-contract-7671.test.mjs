import test from 'node:test';
import assert from 'node:assert/strict';

import {
  publicationIntentFromPrompt,
  resolvePublicationContract,
} from '../src/publication-contract.js';
import { publishAttributedFinalizationCommit } from '../src/finalization-publish.js';
import { formatStatusMarkdown } from '../src/parser.js';
import { overlayQueuePublicationStatus } from '../src/status-queue-projection.js';

const COMMIT = 'a'.repeat(40);

function finalizationHarness(publishCommit) {
  const persisted = [];
  return {
    persisted,
    publishCommit,
    persistPushResult: async (rowId, push) => persisted.push({ rowId, push }),
    checkBootIntegrity: async () => ({ ok: true, shipCommit: COMMIT, concerns: [] }),
    log: () => {},
  };
}

test('explicit push-to-main intent becomes a remote contract and surfaces a commit-only conflict', () => {
  const content = '[Second Date] Prompt #2 — ship\ncomplexity: high\n\nFinish with `git push origin HEAD:main`.';
  const intent = publicationIntentFromPrompt(content);
  const contract = resolvePublicationContract({
    projectConfig: { gitPublish: { mode: 'commit-only' } },
    row: { content, metadata: JSON.stringify({ publicationIntent: intent }) },
  });

  assert.equal(intent.requirement, 'remote-canonical');
  assert.equal(intent.remote, 'origin');
  assert.equal(intent.branch, 'main');
  assert.equal(contract.mode, 'push-upstream');
  assert.equal(contract.authority, 'remote-canonical');
  assert.equal(contract.source, 'prompt-explicit-push');
  assert.deepEqual(contract.policyConflict, {
    configuredMode: 'commit-only',
    requiredMode: 'push-upstream',
    resolution: 'prompt-requirement-overrides-commit-only',
  });
});

test('commit-only policy resolves to local canonical authority when the prompt has no push request', () => {
  const contract = resolvePublicationContract({
    projectConfig: { gitPublish: { mode: 'commit-only', remote: 'origin', branch: 'main' } },
    row: { content: '[Second Date] Prompt #2 — integrate locally', metadata: '{}' },
  });

  assert.equal(contract.mode, 'commit-only');
  assert.equal(contract.authority, 'local-canonical');
  assert.equal(contract.publicationRequired, false);
  assert.equal(contract.policyConflict, null);
});

test('remote contract routes a successful authorized publication through the existing publisher', async () => {
  const calls = [];
  const h = finalizationHarness(async options => {
    calls.push(options);
    return {
      state: 'SHIPPED',
      push: { attempted: true, confirmed: true, ok: true, remote: 'origin', branch: 'main' },
    };
  });
  const result = await publishAttributedFinalizationCommit({
    rowId: 2,
    slug: 'second-date',
    attributedCommit: COMMIT,
    worktreePath: 'C:/repo/second-date',
    projectConfig: { gitPublish: { mode: 'commit-only' } },
    publicationContract: {
      mode: 'push-upstream', authority: 'remote-canonical', publicationRequired: true,
      remote: 'origin', branch: 'main', source: 'prompt-explicit-push',
    },
    ...h,
  });

  assert.equal(result.published, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].projectConfig.gitPublish.mode, 'push-upstream');
  assert.equal(calls[0].projectConfig.gitPublish.branch, 'main');
  assert.equal(h.persisted[0].push.confirmed, true);
});

test('remote contract keeps a failed publication actionable and non-shipped', async () => {
  const h = finalizationHarness(async () => {
    throw new Error('protected branch rejected the update');
  });
  const result = await publishAttributedFinalizationCommit({
    rowId: 2,
    slug: 'second-date',
    attributedCommit: COMMIT,
    worktreePath: 'C:/repo/second-date',
    projectConfig: { gitPublish: { mode: 'commit-only' } },
    publicationContract: {
      mode: 'push-upstream', authority: 'remote-canonical', publicationRequired: true,
      remote: 'origin', branch: 'main', source: 'prompt-explicit-push',
    },
    ...h,
  });

  assert.equal(result.decision, 'failed');
  assert.equal(h.persisted[0].push.category, 'publish-exception');
  assert.match(h.persisted[0].push.reason, /protected branch rejected/);
});

test('dashboard and markdown status projection include a prelaunch dependency wait and reason', () => {
  const waitingReason = 'Waiting for #2 commit 191a3825 to reach origin/main.';
  const status = overlayQueuePublicationStatus({
    slug: 'second-date', project: 'Second Date', code_status: 'idle', current_prompt: null,
  }, [{
    id: 4,
    project: 'second-date',
    prompt_number: '4',
    status: 'running',
    content: '[Second Date] Prompt #4 — current work',
    metadata: '{}',
  }, {
    id: 3,
    project: 'second-date',
    prompt_number: '3',
    status: 'waiting',
    content: '[Second Date] Prompt #3 — dependent work',
    metadata: JSON.stringify({
      dependencyBaselineWait: { code: 'DEPENDENCY_BASELINE_BLOCKED', reason: waitingReason },
      prelaunchDeferral: { waitingReason },
    }),
  }]);

  assert.equal(status.code_status, 'working');
  assert.equal(status.current_prompt.number, '4');
  assert.equal(status.waiting_prompts[0].number, '3');
  assert.equal(status.waiting_prompts[0].status, 'waiting');
  assert.equal(status.waiting_prompts[0].waitingReason, waitingReason);
  const markdown = formatStatusMarkdown(status);
  assert.match(markdown, /#3/);
  assert.match(markdown, /Waiting for #2 commit 191a3825 to reach origin\/main/);
});
