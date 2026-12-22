import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GIT_REMOTE_TIMEOUT_MS,
  describeRemoteHealthFailure,
  inspectCommitPublishState,
  normalizeGitPublishPolicy,
} from '../src/git-publish-state.js';
import { sweepGitPushBacklogWithWorkers } from '../src/git-push-backlog-worker.js';
import { nextRemoteRetryState } from '../src/push-reconciliation.js';

const COMMIT = 'e'.repeat(40);

function result(status = 0, stdout = '', stderr = '', extra = {}) {
  return { status, stdout, stderr, ...extra };
}

function remoteCheckGit(fetchResult) {
  return async (args) => {
    const command = args.join(' ');
    if (args[0] === 'symbolic-ref') return result(0, 'master\n');
    if (command === 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}') return result(0, 'origin/master\n');
    if (command === 'rev-parse --symbolic-full-name @{upstream}') return result(0, 'refs/remotes/origin/master\n');
    if (command === 'config --get branch.master.remote') return result(0, 'origin\n');
    if (command === 'config --get branch.master.merge') return result(0, 'refs/heads/master\n');
    if (args[0] === 'cat-file') return result(0);
    if (command === `merge-base --is-ancestor ${COMMIT} refs/heads/master`) return result(0);
    if (args[0] === 'fetch') return fetchResult;
    throw new Error(`unexpected git command: ${command}`);
  };
}

test('remote checks use a practical default timeout instead of the former five-second budget', () => {
  assert.equal(DEFAULT_GIT_REMOTE_TIMEOUT_MS, 30_000);
  assert.equal(normalizeGitPublishPolicy({}).fetchTimeoutMs, 30_000);
});

test('timed-out remote checks preserve an actionable, redacted diagnosis', async () => {
  const inspected = await inspectCommitPublishState({
    cwd: 'C:/synthetic/hereforit',
    commit: COMMIT,
    project: { gitPublish: { mode: 'push-upstream', branch: 'master', remote: 'origin' } },
    forceRefresh: true,
    runGit: remoteCheckGit(result(-1, '', 'fatal: https://alice:secret@example.test/repo timed out', {
      error: { code: 'ETIMEDOUT' },
    })),
  });

  assert.equal(inspected.state, 'REMOTE_STATUS_UNKNOWN');
  assert.equal(inspected.upstream.fetchStatus.category, 'timeout');
  assert.equal(inspected.upstream.fetchStatus.timeoutMs, 30_000);
  assert.doesNotMatch(inspected.upstream.fetchStatus.stderrSummary, /alice|secret/);
  assert.match(describeRemoteHealthFailure(inspected.upstream), /timeout: git fetch exceeded 30000ms/);
  assert.match(describeRemoteHealthFailure(inspected.upstream), /\[redacted\]@example\.test/);
});

test('one unavailable project does not starve later backlog projects and logs the cause', async () => {
  const seen = [];
  const logs = [];
  const backlog = await sweepGitPushBacklogWithWorkers([
    { slug: 'stuck', projectRoot: 'C:/stuck' },
    { slug: 'later', projectRoot: 'C:/later' },
  ], {
    delayMs: 0,
    log: (line) => logs.push(line),
    runProjectWorker: async (project) => {
      seen.push(project.slug);
      if (project.slug === 'stuck') {
        return { ok: true, remoteUnavailable: { reason: 'timeout: git fetch exceeded 30000ms' } };
      }
      return {
        ok: true,
        backlog: {
          slug: 'later',
          aheadCount: 2,
          path: project.projectRoot,
          branch: 'master',
          upstream: 'origin/master',
        },
      };
    },
  });

  assert.deepEqual(seen, ['stuck', 'later']);
  assert.equal(backlog.length, 1);
  assert.equal(backlog[0].slug, 'later');
  assert.ok(logs.some((line) => line.includes('stuck: Remote status unavailable (timeout: git fetch exceeded 30000ms)')));
});

test('persistent unknown status escalates after a bounded number of attempts', () => {
  const first = nextRemoteRetryState({
    failure: 'timeout: git fetch exceeded 30000ms',
    checkedAt: 'check-1',
  });
  const second = nextRemoteRetryState({ previous: first, failure: first.lastFailure, checkedAt: 'check-2' });
  const third = nextRemoteRetryState({ previous: second, failure: second.lastFailure, checkedAt: 'check-3' });
  const fourth = nextRemoteRetryState({ previous: third, failure: third.lastFailure, checkedAt: 'check-4' });

  assert.equal(first.escalated, false);
  assert.equal(second.escalated, false);
  assert.equal(third.escalated, true);
  assert.equal(third.escalatedNow, true);
  assert.match(third.userMessage, /needs attention after 3 consecutive attempts/);
  assert.match(third.userMessage, /Later reconciliation rows continue independently/);
  assert.equal(fourth.escalated, true);
  assert.equal(fourth.escalatedNow, false);
});

// #7240 — the four tests that stood here exercised `applyRemoteVerification`,
// the sweep's per-row decision layer. That layer is deleted: the one follow-up
// reads the agent's word off the row and submits it, and `applyCanonicalVerdict`
// alone decides what may be written (manual outranks everything; a same-verdict
// write is a publication state refresh; a write that would change the agent's
// word is refused). Those properties are asserted end-to-end against a real
// database in tests/publication-settlement-7220.test.mjs, and the retry
// escalation they also touched is covered above by `nextRemoteRetryState`.
