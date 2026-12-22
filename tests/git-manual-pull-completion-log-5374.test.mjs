import test from 'node:test';
import assert from 'node:assert/strict';
import { pullWithCompletionLogSafePath } from '../src/routes/git.js';

function runner(steps) {
  const calls = [];
  return {
    calls,
    runGit: async (args) => {
      calls.push(args);
      const step = steps.shift();
      assert.deepEqual(args, step.args);
      return step.result;
    },
  };
}

test('manual pull stashes and transactionally restores exempt completion logs', async () => {
  const mock = runner([
    { args: ['status', '--porcelain'], result: { code: 0, stdout: ' M COMPLETION_LOG.archive.md\n' } },
    { args: ['stash', 'push', '--include-untracked', '-m', 'test stash'], result: { code: 0 } },
    { args: ['pull'], result: { code: 0, stdout: 'Updated.' } },
  ]);
  let restoreCalls = 0;
  const result = await pullWithCompletionLogSafePath({
    runGit: mock.runGit,
    cwd: 'C:/repo',
    args: ['pull'],
    stashMessage: 'test stash',
    restoreStash: async () => {
      restoreCalls += 1;
      return { success: true, restoredFiles: ['COMPLETION_LOG.archive.md'] };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(restoreCalls, 1);
  assert.equal(mock.calls[1][0], 'stash');
});

test('manual pull does not autostash non-exempt changes', async () => {
  const mock = runner([
    { args: ['status', '--porcelain'], result: { code: 0, stdout: ' M src/server.js\n' } },
    { args: ['pull'], result: { code: 1, stderr: 'would overwrite source' } },
    { args: ['diff', '--name-only', '--diff-filter=U'], result: { code: 0, stdout: '' } },
  ]);
  const result = await pullWithCompletionLogSafePath({ runGit: mock.runGit, cwd: 'C:/repo', args: ['pull'] });
  assert.equal(result.ok, false);
  assert.equal(mock.calls.some(args => args[0] === 'stash'), false);
});

test('manual pull accepts only the shared exempt-conflict resolver for a failed merge', async () => {
  const mock = runner([
    { args: ['status', '--porcelain'], result: { code: 0, stdout: '' } },
    { args: ['pull'], result: { code: 1, stderr: 'CONFLICT (content)' } },
  ]);
  let resolverCalls = 0;
  const result = await pullWithCompletionLogSafePath({
    runGit: mock.runGit,
    cwd: 'C:/repo',
    args: ['pull'],
    resolveExemptConflict: async () => {
      resolverCalls += 1;
      return { resolved: true, exempt: ['COMPLETION_LOG.archive.md'], nonExempt: [] };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(resolverCalls, 1);
});
