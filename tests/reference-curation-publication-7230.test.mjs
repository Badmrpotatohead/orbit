import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  publishReferenceCurationCommit,
  evaluateReferenceRegistrySelection,
} from '../src/reference-curation-publication.js';
import { DEFAULT_CANONICAL_WRITE_PUSH_TIMEOUT_MS } from '../src/canonical-tracked-publication.js';

const HEAD = 'a'.repeat(40);
const REMOTE = 'b'.repeat(40);
const WORKTREE_COMMIT = 'd'.repeat(40);

function tempRepositoryRoot() {
  return mkdtempSync(join(tmpdir(), 'orbit-reference-curation-'));
}

/**
 * A git seam that can actually drive the publication funnel: fetch, the
 * plumbing sequence (`read-tree`/`hash-object`/`update-index`/`write-tree`/
 * `commit-tree`), and push.
 *
 * #7636 replaced the funnel's detached-worktree build (`worktree add`,
 * `add`, `commit`, `worktree remove`) with git plumbing against an isolated
 * index — no separate worktree directory exists any more, and every call
 * below runs with `cwd === options.projectRoot`. `BASE_TREE` and `NEW_TREE`
 * are deliberately distinct so the funnel's own no-op detection
 * (`newTree === baseTree` after `write-tree`) does not mistake a real
 * mutation for "nothing to commit".
 */
function funnelGit({ failPushes = 0, commitOnRemote = false, fetchResults = [], failFetchAfter = null } = {}) {
  const calls = [];
  let pushes = 0;
  let fetchIndex = 0;
  let committed = false;
  const BASE_TREE = 'e'.repeat(40);
  const NEW_TREE = 'c'.repeat(40);
  const BLOB = 'f'.repeat(40);
  return {
    calls,
    get committed() { return committed; },
    async runGit(cwd, args) {
      calls.push({ cwd, args: [...args] });
      const [command] = args;
      if (command === 'fetch') {
        const scripted = fetchResults[fetchIndex++];
        if (scripted) return scripted;
        if (failFetchAfter != null && fetchIndex > failFetchAfter) {
          return { status: 128, stdout: '', stderr: 'could not resolve host' };
        }
        return { status: 0, stdout: '', stderr: '' };
      }
      if (command === 'rev-parse') {
        const target = String(args[2] || '');
        if (target.endsWith('^{tree}')) return { status: 0, stdout: `${BASE_TREE}\n` };
        if (target.startsWith('refs/remotes/')) return { status: 0, stdout: `${REMOTE}\n` };
        return { status: 0, stdout: `${committed ? WORKTREE_COMMIT : REMOTE}\n` };
      }
      if (command === 'show') return { status: 1, stdout: '', stderr: 'not present at this base' };
      if (command === 'ls-tree') return { status: 0, stdout: '' };
      if (command === 'hash-object') return { status: 0, stdout: `${BLOB}\n` };
      if (command === 'read-tree') return { status: 0, stdout: '', stderr: '' };
      if (command === 'update-index') return { status: 0, stdout: '', stderr: '' };
      if (command === 'write-tree') return { status: 0, stdout: `${NEW_TREE}\n` };
      if (command === 'commit-tree') {
        committed = true;
        return { status: 0, stdout: `${WORKTREE_COMMIT}\n` };
      }
      if (command === 'push') {
        pushes += 1;
        return pushes <= failPushes
          ? { status: 1, stdout: '[rejected] non-fast-forward', stderr: 'failed to push some refs' }
          : { status: 0, stdout: '', stderr: '' };
      }
      if (command === 'merge-base') return { status: commitOnRemote ? 0 : 1, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  };
}

function curationInput(git, overrides = {}) {
  const mutations = [];
  // #7636: the funnel does real filesystem work (an isolated scratch
  // directory and temporary index under `<projectRoot>/.orbit/tmp/`) that is
  // NOT part of the injected runGit seam. A fake path like '/repo' used to be
  // harmless because the old worktree-based funnel never touched the real
  // filesystem when runGit was fully mocked; the new one does, so this needs
  // a real, disposable directory.
  const projectRoot = tempRepositoryRoot();
  return {
    mutations,
    projectRoot,
    options: {
      projectSlug: 'orbit',
      project: { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } },
      projectRoot,
      remote: 'origin',
      branch: 'master',
      paths: ['context/core/reference-delta.md'],
      message: '[vercel skip] orbit-reference-delta — curated review test',
      runGit: git.runGit,
      log: () => {},
      // The registered checkout's fast-forward is the existing sync's job and
      // is exercised against a real repository in
      // tests/canonical-writer-publication-7589.test.mjs.
      syncCanonicalCheckout: async () => ({ lastReconciliationAction: 'already-current' }),
      mutate: (worktreePath) => {
        mutations.push(worktreePath);
        git.mutateTarget = worktreePath;
        // The funnel stages whatever it finds on disk after mutate returns —
        // matching every production mutate in the codebase, this one must
        // actually write the file it wants published.
        const target = join(worktreePath, 'context', 'core', 'reference-delta.md');
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, 'curated content\n', 'utf8');
        return { changed: true };
      },
      ...overrides,
    },
  };
}

test('the curation mutation runs against an isolated index and is committed with plumbing', async () => {
  const git = funnelGit();
  const { mutations, options } = curationInput(git);
  try {
    const result = await publishReferenceCurationCommit(options);

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.changed, true);
    assert.equal(mutations.length, 1);
    // #7636: there is no separate worktree directory any more — the scratch
    // space mutate receives lives under the project's own `.orbit/tmp/`.
    assert.notEqual(mutations[0], options.projectRoot);
    assert.ok(mutations[0].startsWith(join(options.projectRoot, '.orbit', 'tmp')), mutations[0]);

    const readTrees = git.calls.filter(call => call.args[0] === 'read-tree');
    const updateIndexes = git.calls.filter(call => call.args[0] === 'update-index');
    const commits = git.calls.filter(call => call.args[0] === 'commit-tree');
    const pushes = git.calls.filter(call => call.args[0] === 'push');
    assert.equal(commits.length, 1);
    assert.ok(readTrees.length > 0, 'the base tree was read into the isolated index');
    assert.ok(updateIndexes.length > 0, 'the change was staged into the isolated index');
    // Every plumbing call runs against the registered checkout's own repo —
    // isolation comes from GIT_INDEX_FILE, not a separate directory.
    assert.equal(readTrees[0].cwd, options.projectRoot);
    assert.equal(commits[0].cwd, options.projectRoot);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].cwd, options.projectRoot, 'the push runs from the registered checkout');
    assert.ok(pushes[0].args.includes(`${WORKTREE_COMMIT}:refs/heads/master`), pushes[0].args.join(' '));
    // No checkout of any kind ran.
    assert.equal(git.calls.some(call => call.args[0] === 'checkout'), false);
    assert.equal(git.calls.some(call => call.args[0] === 'worktree'), false);
  } finally {
    rmSync(options.projectRoot, { recursive: true, force: true });
  }
});

test('a failed push leaves the curation unpublished and the next sweep retries it', async () => {
  // Every attempt of the first sweep fails; the commit is rebuilt on the
  // fetched tip each time and published on the next sweep.
  const git = funnelGit({ failPushes: 3 });
  const { options } = curationInput(git);
  try {
    const first = await publishReferenceCurationCommit(options);
    assert.equal(first.ok, false, JSON.stringify(first));
    assert.equal(first.reason, 'push_failed');
    assert.equal(first.retryable, true);
    assert.equal(git.calls.filter(call => call.args[0] === 'commit-tree').length, 3, 'each attempt rebuilds its own commit');

    const second = await publishReferenceCurationCommit(options);
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.changed, true);
  } finally {
    rmSync(options.projectRoot, { recursive: true, force: true });
  }
});

test('a failed push whose commit already reached the remote counts as published (#7511)', async () => {
  const git = funnelGit({ failPushes: 3, commitOnRemote: true });
  const { options } = curationInput(git);
  try {
    const result = await publishReferenceCurationCommit(options);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.reason, 'published_by_remote');
    assert.equal(result.commit, WORKTREE_COMMIT);
    assert.ok(git.calls.some(call => call.args[0] === 'merge-base'
      && call.args[2] === WORKTREE_COMMIT
      && call.args[3] === 'refs/remotes/origin/master'));
  } finally {
    rmSync(options.projectRoot, { recursive: true, force: true });
  }
});

test('an unreachable remote never turns a failed push into published (#7511)', async () => {
  const git = funnelGit({
    failPushes: 3,
    // Every planning fetch succeeds; the confirmation fetch cannot reach the remote.
    failFetchAfter: 3,
  });
  const { options } = curationInput(git);
  try {
    const result = await publishReferenceCurationCommit(options);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'push_failed');
  } finally {
    rmSync(options.projectRoot, { recursive: true, force: true });
  }
});

test('a remote that cannot be reached before planning publishes nothing at all', async () => {
  const git = funnelGit({ fetchResults: [{ status: 128, stdout: '', stderr: 'could not resolve host' }] });
  const { mutations, options } = curationInput(git);
  try {
    const result = await publishReferenceCurationCommit(options);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'remote_status_unavailable');
    assert.equal(result.retryable, true);
    assert.equal(mutations.length, 0, 'the delta is never planned against a base that cannot be read');
    assert.equal(git.calls.some(call => call.args[0] === 'commit-tree'), false);
  } finally {
    rmSync(options.projectRoot, { recursive: true, force: true });
  }
});

test('the curation push budget keeps the pre-push hook window', () => {
  // The hook documents a three-minute whole-tree gate run; the 30s default
  // killed every curation push before it could finish (#7230).
  assert.equal(DEFAULT_CANONICAL_WRITE_PUSH_TIMEOUT_MS, 580_000);
});

// #10.42-week regression: projects that never adopted versioned
// `<slug>-reference-vN.md` registries (every project except Orbit) resolved
// registryVersion=null and highestVersion=null, and the old gate
// (`registry.version != null && highestVersion === registry.version`) read
// that as unverified unconditionally — blocking publication for every one of
// them, permanently.
test('a project with no versioned registry at all is a legitimate state, not an unverified one', () => {
  const outcome = evaluateReferenceRegistrySelection({ registryVersion: null, highestVersion: null });
  assert.equal(outcome.selectionValid, true);
  assert.equal(outcome.state, 'no_versioned_registry');
});

test('resolving the highest of several versioned registries is verified', () => {
  const outcome = evaluateReferenceRegistrySelection({ registryVersion: 6, highestVersion: 6 });
  assert.equal(outcome.selectionValid, true);
  assert.equal(outcome.state, 'verified');
});

test('resolving anything other than the highest versioned registry still blocks publication', () => {
  const outcome = evaluateReferenceRegistrySelection({ registryVersion: 5, highestVersion: 6 });
  assert.equal(outcome.selectionValid, false);
  assert.equal(outcome.state, 'unverified');
});

void HEAD;
