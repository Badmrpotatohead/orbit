import assert from 'node:assert/strict';
import test from 'node:test';

import { createPartialMasterHistoryCache } from '../src/partial-master-history-cache.js';
import {
  findCanonicalPatchEquivalents,
  resetCanonicalPatchEquivalenceCachesForTests,
} from '../src/canonical-patch-equivalence.js';
import { execGitInWorker, gitExecutorDiagnostics, runWithGitLane } from '../src/git-executor.js';

const CANONICAL_TIP = 'a'.repeat(40);
const MOVED_TIP = 'b'.repeat(40);
const RUN_COMMIT = 'c'.repeat(40);

// One scripted repository. Every answer is stable, so any second Git process
// asking the same question is pure background waste — which is exactly what
// this suite measures.
function scriptedGit({ tip = CANONICAL_TIP } = {}) {
  const calls = [];
  let currentTip = tip;
  const runGit = async (_cwd, args, options = {}) => {
    calls.push(args.join(' '));
    const [operation] = args;
    if (operation === 'patch-id') {
      // Real `git patch-id` prints "<patchId> <commit>" for each commit in the
      // stream it is fed, which is what makes a patch id cacheable per commit.
      const commits = [...String(options.input || '').matchAll(/^commit ([0-9a-f]{40})$/gm)]
        .map(match => match[1]);
      return { ok: true, status: 0, stdout: commits.map(commit => `p${commit} ${commit}`).join('\n') };
    }
    if (operation === 'rev-parse') return { ok: true, status: 0, stdout: `${currentTip}\n` };
    if (operation === 'symbolic-ref') return { ok: true, status: 0, stdout: 'origin/master\n' };
    if (operation === 'log') {
      // #7570 split the single `log -p` window scan into a window list, a
      // path-filtered candidate list and a run-commit path read, so the stub
      // has to answer all three shapes or the probe is refused (and therefore
      // never measured) instead of measured. Order matters: the path read also
      // carries `--format=%H`.
      if (args.includes('--no-walk=sorted')) {
        return { ok: true, status: 0, stdout: `${RUN_COMMIT}\0src/thing.js\0` };
      }
      if (args.includes('--format=%H')) return { ok: true, status: 0, stdout: `${currentTip}\n` };
      // The remaining plain `log` is the subject grep.
      return { ok: true, status: 0, stdout: '' };
    }
    if (operation === 'ls-tree') return { ok: true, status: 0, stdout: 'src/thing.js\n' };
    if (operation === 'show') return { ok: true, status: 0, stdout: `commit ${RUN_COMMIT}\n` };
    if (operation === 'cat-file') return { ok: true, status: 0, stdout: 'canonical file body\n' };
    if (operation === 'diff-tree') return { ok: true, status: 0, stdout: 'M\tsrc/thing.js\n' };
    if (operation === 'merge-base') return { ok: false, status: 1, stdout: '' };
    return { ok: true, status: 0, stdout: '' };
  };
  return {
    calls,
    runGit,
    countOf: prefix => calls.filter(call => call.startsWith(prefix)).length,
    moveTip: () => { currentTip = MOVED_TIP; },
    reset: () => { calls.length = 0; },
  };
}

function partialRow(id) {
  return {
    id,
    project: 'orbit',
    prompt_number: `70${id}`,
    status: 'partial',
    run_commit_hash: RUN_COMMIT,
    integration_push_state: null,
    push_confirmed_at: null,
  };
}

test('an unchanged canonical tip costs one Git process per needs-you sweep', async () => {
  resetCanonicalPatchEquivalenceCachesForTests();
  const git = scriptedGit();
  const cache = createPartialMasterHistoryCache({
    getProject: () => ({ path: '/repo', gitPublish: { remote: 'origin', branch: 'master' } }),
    runGit: git.runGit,
    ttlMs: 0,
  });
  const rows = [partialRow(1), partialRow(2), partialRow(3)];

  await cache.refreshRows(rows);
  const coldCalls = git.calls.length;
  assert.ok(coldCalls >= 5, `cold sweep should do the real work, saw ${coldCalls}`);

  // Two further sweeps with nothing moved. Before #7089 each of these repeated
  // the entire cold batch; now each may only re-verify the canonical tip.
  git.reset();
  await cache.refreshRows(rows);
  await cache.refreshRows(rows);
  assert.deepEqual(git.calls, [
    `rev-parse --verify refs/remotes/origin/master^{commit}`,
    `rev-parse --verify refs/remotes/origin/master^{commit}`,
  ]);

  // A moved tip is new information and must re-open the full batch.
  git.reset();
  git.moveTip();
  await cache.refreshRows(rows);
  assert.ok(git.calls.length > 2, `a moved tip must re-check evidence, saw ${git.calls.join(', ')}`);
  assert.equal(git.countOf('ls-tree'), 1);
});

test('a new row re-opens the batch even when the canonical tip has not moved', async () => {
  resetCanonicalPatchEquivalenceCachesForTests();
  const git = scriptedGit();
  const cache = createPartialMasterHistoryCache({
    getProject: () => ({ path: '/repo', gitPublish: { remote: 'origin', branch: 'master' } }),
    runGit: git.runGit,
    ttlMs: 0,
  });

  await cache.refreshRows([partialRow(1)]);
  git.reset();
  await cache.refreshRows([partialRow(1), partialRow(2)]);
  assert.equal(git.countOf('ls-tree'), 1, 'an unseen row must be evaluated, not assumed');
});

test('canonical file evidence reads every path in one cat-file batch', async () => {
  resetCanonicalPatchEquivalenceCachesForTests();
  const git = scriptedGit();
  const cache = createPartialMasterHistoryCache({
    getProject: () => ({ path: '/repo', gitPublish: { remote: 'origin', branch: 'master' } }),
    runGit: git.runGit,
    ttlMs: 0,
  });
  await cache.refreshRows([{
    ...partialRow(9),
    status: 'completed',
    integration_push_state: 'integrated-awaiting-push',
    push_confirmed_at: null,
  }]);

  assert.equal(git.countOf('cat-file --batch='), 1);
  // The only `show` left is the run commit's own patch; canonical file bodies
  // no longer cost one Git process each.
  assert.equal(git.calls.filter(call => /^show .*refs\/remotes/.test(call)).length, 0);
});

test('the canonical patch window is computed once per tip and shared by every caller', async () => {
  resetCanonicalPatchEquivalenceCachesForTests();
  const git = scriptedGit();
  const options = { runGit: git.runGit, canonicalTip: CANONICAL_TIP };

  // #7570 — the window scan is the window list plus the path-filtered
  // candidate list; materializing patch text is a third, separately bounded
  // step (`show`). Counting the old `log -p` shape would now always be zero and
  // would silently stop measuring the very scan this test exists to bound.
  const windowScans = () => git.calls.filter(call => call.startsWith('log -n 500 --format=%H')).length;
  const candidateScans = () => git.calls.filter(call => call.startsWith('log --format=%H')).length;

  await findCanonicalPatchEquivalents('/repo', [RUN_COMMIT], 'refs/remotes/origin/master', options);
  assert.equal(windowScans(), 1);
  assert.equal(candidateScans(), 1, 'the path filter is applied inside the same window scan');

  git.reset();
  await findCanonicalPatchEquivalents('/repo', [RUN_COMMIT], 'refs/remotes/origin/master', options);
  assert.equal(windowScans(), 0, 'the 500-commit patch window must not be rescanned');
  assert.equal(candidateScans(), 0, 'the candidate list is part of the cached window scan');
  assert.equal(git.countOf('show'), 0, 'a commit patch id never changes and must not be recomputed');

  git.reset();
  await findCanonicalPatchEquivalents('/repo', [RUN_COMMIT], 'refs/remotes/origin/master', {
    runGit: git.runGit, canonicalTip: MOVED_TIP,
  });
  assert.equal(windowScans(), 1, 'a moved tip must rescan the window');
});

test('an interactive Git call is dispatched ahead of a queued housekeeping backlog', async () => {
  const repo = process.cwd();
  const before = gitExecutorDiagnostics().gitProcessesStarted;
  const finished = [];
  const housekeeping = [];
  // Distinct argv per job so the executor's read coalescing cannot merge them
  // into a single observation, and enough of them to fill the queue behind the
  // two workers.
  for (let index = 0; index < 8; index += 1) {
    housekeeping.push(
      execGitInWorker(repo, ['rev-list', '--max-count', String(index + 1), 'HEAD'], {
        label: 'test-housekeeping', timeout: 30_000,
      }).then(() => finished.push(`housekeeping-${index}`)),
    );
  }
  const interactive = runWithGitLane('interactive', () => execGitInWorker(
    repo, ['rev-list', '--max-count', '9', 'HEAD'], { label: 'test-interactive', timeout: 30_000 },
  )).then(() => finished.push('interactive'));

  await interactive;
  const positionOfInteractive = finished.indexOf('interactive');
  assert.notEqual(positionOfInteractive, -1);
  // Two workers may already be running housekeeping when the interactive job
  // arrives; it must not wait for the rest of the backlog.
  assert.ok(
    positionOfInteractive <= 2,
    `interactive job finished after ${positionOfInteractive} housekeeping jobs: ${finished.join(', ')}`,
  );
  await Promise.all(housekeeping);
  assert.ok(gitExecutorDiagnostics().gitProcessesStarted > before);
});
