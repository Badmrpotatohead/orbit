import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyReportedCommitDirectly } from '../src/reported-commit-verification.js';

const hash = '21188af0123456789012345678901234567890';
const normalize = value => /^[a-f0-9]{7,40}$/i.test(String(value || ''))
  ? { kind: 'hash', value: String(value) }
  : { kind: 'missing' };
const sameHash = (left, right) => String(left).toLowerCase().startsWith(String(right).toLowerCase())
  || String(right).toLowerCase().startsWith(String(left).toLowerCase());
const matcher = number => new RegExp(`Prompt #${number}\\b`, 'i');

test('q9782-shaped recovery verifies the found HEAD commit against the row project root', async () => {
  const calls = [];
  const verify = input => verifyReportedCommitDirectly({
    ...input,
    normalizeReportedCommit: normalize,
    fetchCommit: async projectRoot => {
      calls.push(['commit', projectRoot]);
      return { hash, message: `[Fixture] Prompt #${input.promptNumber} — recovered implementation` };
    },
    sameCommitHash: sameHash,
    isReachableFromHead: async projectRoot => {
      calls.push(['reachable', projectRoot]);
      return projectRoot === input.projectRoot;
    },
    promptCommitMessageRegex: matcher,
    filesForCommit: async projectRoot => {
      calls.push(['files', projectRoot]);
      return ['src/server.js'];
    },
    isCompletionLogOnlyFilePath: file => /COMPLETION_LOG/i.test(file),
  });

  const ownProject = await verify({ projectRoot: 'C:/repos/orbit', promptNumber: '627', reportedCommit: hash.slice(0, 8) });
  const crossProject = await verify({ projectRoot: 'C:/repos/imagestudio', promptNumber: '628', reportedCommit: hash.slice(0, 8) });
  assert.equal(ownProject.ok, true);
  assert.equal(crossProject.ok, true);
  assert.deepEqual(calls.filter(([, root]) => root === 'C:/repos/orbit').map(([kind]) => kind), ['commit', 'reachable', 'files']);
  assert.deepEqual(calls.filter(([, root]) => root === 'C:/repos/imagestudio').map(([kind]) => kind), ['commit', 'reachable', 'files']);
});

test('recovery rejects a Shipped claim when its reported commit is absent', async () => {
  const result = await verifyReportedCommitDirectly({
    projectRoot: 'C:/repos/imagestudio',
    promptNumber: '628',
    reportedCommit: hash.slice(0, 8),
    normalizeReportedCommit: normalize,
    fetchCommit: async () => null,
    sameCommitHash: sameHash,
    isReachableFromHead: async () => true,
    promptCommitMessageRegex: matcher,
    filesForCommit: async () => ['src/app.ts'],
    isCompletionLogOnlyFilePath: () => false,
  });
  assert.deepEqual(result, { ok: false, reason: 'commit-not-found', hash: hash.slice(0, 8) });
});

test('targeted verification inspects the reported object without scanning repository history', async () => {
  let targetedReads = 0;
  let historyReads = 0;
  const result = await verifyReportedCommitDirectly({
    projectRoot: 'C:/repos/orbit',
    promptNumber: '6237',
    reportedCommit: hash.slice(0, 8),
    normalizeReportedCommit: normalize,
    fetchCommit: async (_projectRoot, reportedHash) => {
      targetedReads += 1;
      assert.equal(reportedHash, hash.slice(0, 8));
      return {
        hash,
        message: '[Orbit] Prompt #6237 — targeted verification',
        files: ['src/reported-commit-verification.js'],
      };
    },
    fetchGitCommits: async () => {
      historyReads += 1;
      return [];
    },
    sameCommitHash: sameHash,
    isReachableFromHead: async () => true,
    promptCommitMessageRegex: matcher,
    filesForCommit: async () => { throw new Error('files already came from the targeted object'); },
    isCompletionLogOnlyFilePath: file => /COMPLETION_LOG/i.test(file),
  });

  assert.equal(result.ok, true);
  assert.equal(targetedReads, 1);
  assert.equal(historyReads, 0, 'the n800 history scan is forbidden when a targeted reader exists');
});
