import test from 'node:test';
import assert from 'node:assert/strict';
import { publishAttributedFinalizationCommit } from '../src/finalization-publish.js';
import { runRunnerPublish } from '../src/runner-commit.js';

const AGENT_COMMIT = 'a'.repeat(40);
const ORBIT_COMMIT = 'b'.repeat(40);

function harness({ publishCommit } = {}) {
  const calls = [];
  const persisted = [];
  const logs = [];
  return {
    calls,
    persisted,
    logs,
    publishCommit: publishCommit || (async options => {
      calls.push(options);
      return {
        state: 'SHIPPED',
        push: { attempted: true, exitCode: 0, category: null, remote: 'origin', branch: 'master' },
      };
    }),
    persistPushResult: (rowId, push) => persisted.push({ rowId, push }),
    log: message => logs.push(message),
  };
}

test('agent-created attributable commit reaches publish and persists non-null push_result', async () => {
  const h = harness();
  const result = await publishAttributedFinalizationCommit({
    rowId: 9721,
    slug: 'orbit',
    attributedCommit: AGENT_COMMIT,
    commitOrigin: 'agent',
    worktreePath: 'C:/repo/orbit',
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    ...h,
  });

  assert.equal(result.published, true);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.calls[0].commitResult, { commitHash: AGENT_COMMIT });
  assert.equal(h.persisted.length, 1);
  assert.equal(h.persisted[0].push.attempted, true);
  assert.ok(h.persisted[0].push.reason);
  assert.match(h.logs[0], /^\[publish\].*origin=agent/);
});

test('Orbit-created attributable commit still reaches the same publish path', async () => {
  const h = harness();
  await publishAttributedFinalizationCommit({
    rowId: 5546,
    slug: 'orbit',
    attributedCommit: ORBIT_COMMIT,
    commitOrigin: 'orbit',
    worktreePath: 'C:/repo/orbit',
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    ...h,
  });

  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.calls[0].commitResult, { commitHash: ORBIT_COMMIT });
  assert.equal(h.persisted[0].push.attempted, true);
  assert.match(h.logs[0], /origin=orbit/);
});

test('policy-forbidden auto-push records attempted false with an explicit reason', async () => {
  const h = harness({ publishCommit: runRunnerPublish });
  const result = await publishAttributedFinalizationCommit({
    rowId: 5547,
    slug: 'orbit',
    attributedCommit: AGENT_COMMIT,
    commitOrigin: 'agent',
    worktreePath: 'C:/repo/orbit',
    projectConfig: { gitPublish: { mode: 'commit-only' } },
    runGit: async args => { throw new Error(`git must not run for commit-only policy: ${args.join(' ')}`); },
    ...h,
  });

  assert.equal(result.push.attempted, false);
  assert.equal(result.push.category, 'no-upstream');
  assert.match(result.push.reason, /policy mode "commit-only" does not allow automatic push/);
  assert.equal(h.persisted.length, 1);
  assert.notEqual(h.persisted[0].push, null);
  assert.match(h.logs[0], /skipped.*attempted=false.*reason=/);
});

test('run with no attributable commit records a named skipped publication outcome', async () => {
  const h = harness();
  const result = await publishAttributedFinalizationCommit({
    rowId: 5548,
    slug: 'orbit',
    attributedCommit: null,
    commitOrigin: 'agent',
    worktreePath: 'C:/repo/orbit',
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    ...h,
  });

  assert.equal(result.published, false);
  assert.equal(result.decision, 'skipped');
  assert.equal(result.reason, 'no-attributable-commit');
  assert.equal(h.calls.length, 0);
  assert.equal(h.persisted.length, 1);
  assert.equal(h.persisted[0].push.attempted, false);
  assert.equal(h.persisted[0].push.category, 'no-attributable-commit');
  assert.match(h.persisted[0].push.reason, /no attributable commit/i);
  assert.match(h.logs[0], /skipped reason=no-attributable-commit/);
});

test('publisher failure is persisted and logged loudly instead of leaving NULL', async () => {
  const h = harness({ publishCommit: async () => { throw new Error('remote exploded'); } });
  const result = await publishAttributedFinalizationCommit({
    rowId: 5549,
    slug: 'orbit',
    attributedCommit: AGENT_COMMIT,
    commitOrigin: 'agent',
    worktreePath: 'C:/repo/orbit',
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    ...h,
  });

  assert.equal(result.decision, 'failed');
  assert.equal(h.persisted.length, 1);
  assert.equal(h.persisted[0].push.category, 'publish-exception');
  assert.match(h.persisted[0].push.reason, /remote exploded/);
  assert.match(h.logs[0], /^\[publish\].*failed.*reason=/);
});
