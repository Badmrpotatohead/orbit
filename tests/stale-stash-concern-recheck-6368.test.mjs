import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { recheckStaleStashConcerns } from '../src/server.js';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function concern(id = 1, stashSha = SHA) {
  return { id, evidence: { stashSha } };
}

test('a stale-stash concern clears server-side when its recorded SHA is gone', async () => {
  const held = new Map([[1, concern()]]);
  const result = await recheckStaleStashConcerns({
    concerns: [...held.values()],
    runGitList: async () => ({ status: 0, stdout: '' }),
    clearConcern: async ({ id }) => ({ changed: held.delete(id) }),
  });

  assert.equal(result.checked, true);
  assert.equal(result.stalePresent, false);
  assert.equal(result.cleared, 1);
  assert.equal(held.size, 0);
  assert.match(result.message, /stash is gone.*concern was cleared/i);
});

test('a stale-stash concern remains when its recorded SHA still exists', async () => {
  const held = new Map([[1, concern()]]);
  const result = await recheckStaleStashConcerns({
    concerns: [...held.values()],
    runGitList: async () => ({
      status: 0,
      stdout: `${SHA}\x1fstash@{2}\x1fOn main: preserved work\n`,
    }),
    clearConcern: async ({ id }) => ({ changed: held.delete(id) }),
  });

  assert.equal(result.checked, true);
  assert.equal(result.stalePresent, true);
  assert.equal(result.cleared, 0);
  assert.equal(held.size, 1);
  assert.match(result.message, /stash is still present.*concern remains/i);
});

test('a concern without re-checkable SHA evidence never reports a successful check', async () => {
  let gitCalled = false;
  const result = await recheckStaleStashConcerns({
    concerns: [concern(1, '')],
    runGitList: async () => { gitCalled = true; return { status: 0, stdout: '' }; },
    clearConcern: async () => ({ changed: true }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.checked, false);
  assert.equal(gitCalled, false);
  assert.match(result.error, /no valid stash SHA evidence/i);
});

test('a changed concern cannot be cleared or reported as resolved by an older check', async () => {
  const result = await recheckStaleStashConcerns({
    concerns: [concern()],
    runGitList: async () => ({ status: 0, stdout: '' }),
    clearConcern: async () => ({ changed: false }),
  });

  assert.equal(result.checked, true);
  assert.equal(result.ok, false);
  assert.equal(result.stalePresent, true);
  assert.equal(result.retained, 1);
  assert.match(result.message, /concern changed.*remains/i);
});

test('stale-stash UI routes by concern kind while merge-marker unblock semantics stay isolated', () => {
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const routes = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

  assert.match(pipeline, /rpRescanWorkingTree\('\$\{escJsAttr\(item\.project\)\}', 'stale-stash'\)/);
  assert.match(pipeline, /const endpoint = concernKind \? '\/queue\/operator-concern\/recheck' : '\/queue\/unblock'/);
  assert.match(pipeline, /Stash re-check complete: the recorded stash is still present/);
  assert.match(pipeline, /Stash re-check complete: the recorded stash is gone and the concern was cleared/);

  const unblock = routes.slice(routes.indexOf("app.post('/queue/unblock'"), routes.indexOf("app.post('/queue/operator-concern/recheck'"));
  assert.match(unblock, /scanQueueMergeMarkers\(project\)/);
  assert.match(unblock, /releasePrePullFailureHolds\(project\)/);
  assert.doesNotMatch(unblock, /recheckOperatorConcern/);
  assert.match(server, /setInterval\([\s\S]{0,1800}_sweepResolvedStaleStashConcerns\(\)/);
});
