import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  githubMergePull,
  githubPull,
  githubPulls,
} from '../src/github.js';
import {
  inspectGuardedPullMerge,
  performGuardedPullMerge,
} from '../src/github-pull-merge.js';

const readyPull = {
  number: 6,
  title: 'Ready pull',
  state: 'open',
  draft: false,
  mergeable: true,
  mergeable_state: 'clean',
  head_ref: 'feature',
  base_ref: 'master',
  html_url: 'https://github.com/acme/orbit/pull/6',
  created_at: '2026-07-20T00:00:00Z',
  updated_at: '2026-07-21T00:00:00Z',
  author: 'octocat',
};

function response(body, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test('githubPulls uses the pulls endpoint and hydrates bounded mergeability detail', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/repos/acme/orbit/pulls?state=open&per_page=30')) {
      return response([
        {
          number: 6,
          title: 'Ready pull',
          state: 'open',
          draft: false,
          head: { ref: 'feature' },
          base: { ref: 'master' },
          html_url: readyPull.html_url,
          created_at: readyPull.created_at,
          updated_at: readyPull.updated_at,
          user: { login: 'octocat' },
        },
        {
          number: 7,
          title: 'Draft pull',
          state: 'open',
          draft: true,
          head: { ref: 'draft-feature' },
          base: { ref: 'master' },
          html_url: 'https://github.com/acme/orbit/pull/7',
          user: { login: 'hubot' },
        },
      ]);
    }
    if (url.endsWith('/repos/acme/orbit/pulls/6')) {
      return response({
        number: 6,
        title: 'Ready pull',
        state: 'open',
        draft: false,
        mergeable: true,
        mergeable_state: 'clean',
        head: { ref: 'feature' },
        base: { ref: 'master' },
        html_url: readyPull.html_url,
        created_at: readyPull.created_at,
        updated_at: readyPull.updated_at,
        user: { login: 'octocat' },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const pulls = await githubPulls('acme/orbit', 'open', { github_token: 'test-token' });
    assert.equal(pulls.length, 2);
    assert.deepEqual(pulls[0], readyPull);
    assert.equal(pulls[1].draft, true);
    assert.equal(pulls[1].mergeable, null);
    assert.deepEqual(calls.map(call => new URL(call.url).pathname + new URL(call.url).search), [
      '/repos/acme/orbit/pulls?state=open&per_page=30',
      '/repos/acme/orbit/pulls/6',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('githubPull and githubMergePull use pull-detail and merge endpoints', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/repos/acme/orbit/pulls/6')) {
      return response({
        number: 6,
        title: readyPull.title,
        state: 'open',
        draft: false,
        mergeable: true,
        mergeable_state: 'clean',
        head: { ref: 'feature' },
        base: { ref: 'master' },
        html_url: readyPull.html_url,
        created_at: readyPull.created_at,
        updated_at: readyPull.updated_at,
        user: { login: 'octocat' },
      });
    }
    if (url.endsWith('/repos/acme/orbit/pulls/6/merge')) {
      return response({ merged: true, message: 'Pull Request successfully merged', sha: 'abc123' });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    assert.deepEqual(await githubPull('acme/orbit', 6, { github_token: 'test-token' }), readyPull);
    assert.deepEqual(await githubMergePull('acme/orbit', 6, { github_token: 'test-token' }), {
      merged: true,
      message: 'Pull Request successfully merged',
      sha: 'abc123',
    });
    assert.equal(calls[1].options.method, 'PUT');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('unconfirmed merge performs fresh readiness and queue checks but no mutation', async () => {
  const events = [];
  const outcome = await performGuardedPullMerge({
    confirmed: false,
    getPull: async () => { events.push('pull'); return readyPull; },
    getActiveRunCount: async () => { events.push('active'); return 2; },
    getQueuePauseState: async () => { events.push('queue'); return { paused: false }; },
    setQueuePaused: async () => events.push('pause'),
    mergePull: async () => { events.push('merge'); return { merged: true }; },
    validateBaseBranch: async () => ({ ok: true }),
    runGit: async () => ({ code: 0, stdout: '' }),
  });

  assert.equal(outcome.code, 'CONFIRMATION_REQUIRED');
  assert.equal(outcome.confirmation_required, true);
  assert.equal(outcome.activeRuns, 2);
  assert.deepEqual(events, ['pull', 'active', 'queue']);
});

test('confirmed safe merge pauses, merges, fetches and fast-forwards before resuming', async () => {
  const events = [];
  const outcome = await performGuardedPullMerge({
    confirmed: true,
    mode: 'pause-merge-resume',
    getPull: async () => { events.push('pull'); return readyPull; },
    getActiveRunCount: async () => { events.push('active'); return 3; },
    getQueuePauseState: async () => { events.push('queue'); return { paused: false }; },
    setQueuePaused: async paused => events.push(`pause:${paused}`),
    mergePull: async () => { events.push('merge'); return { merged: true, sha: 'abc123' }; },
    validateBaseBranch: async branch => { events.push(`validate:${branch}`); return { ok: true }; },
    runGit: async args => {
      events.push(`git:${args.join(' ')}`);
      if (args[0] === 'branch') return { code: 0, stdout: 'master\n' };
      return { code: 0, stdout: '' };
    },
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.queueResumed, true);
  assert.equal(outcome.activeRunsAtConfirmation, 3);
  assert.deepEqual(events, [
    'pull',
    'active',
    'queue',
    'validate:master',
    'pause:true',
    'merge',
    'git:fetch origin master',
    'git:status --porcelain=v1 --untracked-files=normal',
    'git:branch --show-current',
    'git:merge --ff-only origin/master',
    'pause:false',
  ]);
});

test('dirty local tree stops after origin merge and leaves queue paused', async () => {
  const pauses = [];
  const gitCommands = [];
  const outcome = await performGuardedPullMerge({
    confirmed: true,
    mode: 'pause-merge-resume',
    getPull: async () => readyPull,
    getActiveRunCount: async () => 1,
    getQueuePauseState: async () => ({ paused: false }),
    setQueuePaused: async paused => pauses.push(paused),
    mergePull: async () => ({ merged: true, sha: 'abc123' }),
    validateBaseBranch: async () => ({ ok: true }),
    runGit: async args => {
      gitCommands.push(args);
      if (args[0] === 'status') return { code: 0, stdout: ' M src/server.js\n' };
      return { code: 0, stdout: '' };
    },
  });

  assert.equal(outcome.code, 'LOCAL_DIRTY');
  assert.equal(outcome.originMerged, true);
  assert.equal(outcome.queuePaused, true);
  assert.deepEqual(pauses, [true]);
  assert.equal(gitCommands.some(args => args[0] === 'merge'), false);
});

test('non-fast-forward local sync reports the exact block and never resumes', async () => {
  const pauses = [];
  const outcome = await performGuardedPullMerge({
    confirmed: true,
    mode: 'pause-merge-resume',
    getPull: async () => readyPull,
    getActiveRunCount: async () => 0,
    getQueuePauseState: async () => ({ paused: false }),
    setQueuePaused: async paused => pauses.push(paused),
    mergePull: async () => ({ merged: true, sha: 'abc123' }),
    validateBaseBranch: async () => ({ ok: true }),
    runGit: async args => {
      if (args[0] === 'branch') return { code: 0, stdout: 'master\n' };
      if (args[0] === 'merge') return { code: 1, stderr: 'fatal: Not possible to fast-forward, aborting.' };
      return { code: 0, stdout: '' };
    },
  });

  assert.equal(outcome.code, 'LOCAL_FAST_FORWARD_FAILED');
  assert.match(outcome.message, /Not possible to fast-forward/);
  assert.match(outcome.message, /did not rebase or force/);
  assert.deepEqual(pauses, [true]);
});

test('draft and unmergeable pulls are refused before queue mutation', async () => {
  for (const pull of [
    { ...readyPull, draft: true },
    { ...readyPull, mergeable: false, mergeable_state: 'dirty' },
  ]) {
    const events = [];
    const outcome = await inspectGuardedPullMerge({
      getPull: async () => pull,
      getActiveRunCount: async () => { events.push('active'); return 0; },
      getQueuePauseState: async () => { events.push('queue'); return { paused: false }; },
    });
    assert.equal(outcome.ok, false);
    assert.deepEqual(events, []);
  }
});

test('server and Git UI preserve the guarded route and distinct PR states', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const github = readFileSync(new URL('../src/github.js', import.meta.url), 'utf8');
  const mergeFlow = readFileSync(new URL('../src/github-pull-merge.js', import.meta.url), 'utf8');

  assert.match(server, /app\.get\('\/api\/github\/pulls\/:slug', requireLocalhost/);
  assert.match(server, /Date\.now\(\) - cached\.ts < 60000/);
  assert.match(server, /status IN \('running','launching'\)/);
  assert.match(server, /app\.post\('\/api\/github\/pulls\/:slug\/:number\/merge', requireLocalhost/);
  assert.match(mergeFlow, /runGit\(\['merge', '--ff-only', `origin\/\$\{baseRef\}`\]\)/);
  assert.doesNotMatch(mergeFlow, /runGit\(\['rebase'/);
  assert.doesNotMatch(mergeFlow, /runGit\(\['push'/);

  assert.match(dashboard, /\{ id: 'pulls', label: 'Pull Requests' \}/);
  assert.match(dashboard, /\$\{activeRuns\} runs active — merging now can trigger a reconcile conflict/);
  assert.match(dashboard, /Pause queue, merge, then resume/);
  assert.match(dashboard, /GitHub is not connected/);
  assert.match(dashboard, /Pull requests could not be loaded/);
  assert.match(dashboard, /No open pull requests/);
  assert.match(dashboard, /mergeable \? `<button onclick="_pullRequestMerge/);

  assert.match(github, /\.filter\(i => !i\.pull_request\)\.map/);
});
