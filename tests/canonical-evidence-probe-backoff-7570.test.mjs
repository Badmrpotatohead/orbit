import assert from 'node:assert/strict';
import test from 'node:test';

import { createPartialMasterHistoryCache } from '../src/partial-master-history-cache.js';
import {
  canonicalPatchProbeBackoff,
  findCanonicalPatchEquivalents,
  resetCanonicalPatchEquivalenceCachesForTests,
} from '../src/canonical-patch-equivalence.js';
import { NEEDS_YOU_CLASSIFICATIONS, evaluateNeedsYouAdmission } from '../src/needs-you.js';

const CANONICAL_TIP = 'a'.repeat(40);
const MOVED_TIP = 'b'.repeat(40);
const RUN_COMMIT = 'c'.repeat(40);
const SECOND_RUN_COMMIT = 'd'.repeat(40);
const PROBE_FAILURE = 'candidate patch text could not be read';

// One scripted repository whose canonical probe fails exactly where the real
// one did: the window lists fine, and materializing candidate patch text is what
// runs out of time. The failure is a Git timeout (`ok: false`), never a thrown
// error, because the difference between "Git could not answer" and "the answer
// is empty" is the whole contract under test: null must never be read as a
// proven negative.
function scriptedGit({ canonicalShowFails = true } = {}) {
  const calls = [];
  let currentTip = CANONICAL_TIP;
  let canonicalShowAttempts = 0;
  let failing = canonicalShowFails;
  const runGit = async (_cwd, args, options = {}) => {
    calls.push(args.join(' '));
    const [operation] = args;
    if (operation === 'patch-id') {
      const commits = [...String(options.input || '').matchAll(/^commit ([0-9a-f]{40})$/gm)]
        .map(match => match[1]);
      return { ok: true, status: 0, stdout: commits.map(commit => `p${commit} ${commit}`).join('\n') };
    }
    if (operation === 'rev-parse') return { ok: true, status: 0, stdout: `${currentTip}\n` };
    if (operation === 'symbolic-ref') return { ok: true, status: 0, stdout: 'origin/master\n' };
    if (operation === 'log') {
      if (args.includes('--no-walk=sorted')) {
        return {
          ok: true,
          status: 0,
          stdout: `${RUN_COMMIT}\0src/thing.js\0${SECOND_RUN_COMMIT}\0src/other.js\0`,
        };
      }
      // #7570 — the window list and the path-filtered candidate list are the two
      // cheap halves of the scan that replaced one `log -p` over 500 commits.
      if (args.includes('--format=%H')) return { ok: true, status: 0, stdout: `${currentTip}\n` };
      return { ok: true, status: 0, stdout: '' };
    }
    if (operation === 'show') {
      const target = args[args.length - 1];
      if (target === RUN_COMMIT || target === SECOND_RUN_COMMIT) {
        return { ok: true, status: 0, stdout: `commit ${target}\n` };
      }
      canonicalShowAttempts += 1;
      if (failing) return { ok: false, status: null, stdout: '' };
      return { ok: true, status: 0, stdout: `commit ${target}\n` };
    }
    if (operation === 'ls-tree') return { ok: true, status: 0, stdout: 'src/thing.js\nsrc/other.js\n' };
    if (operation === 'merge-base') return { ok: false, status: 1, stdout: '' };
    return { ok: true, status: 0, stdout: '' };
  };
  return {
    calls,
    runGit,
    canonicalShowAttempts: () => canonicalShowAttempts,
    windowScans: () => calls.filter(call => call.startsWith('log -n 500 --format=%H')).length,
    countOf: prefix => calls.filter(call => call.startsWith(prefix)).length,
    repair: () => { failing = false; },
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

function probe(repoPath, tip, git, at) {
  return findCanonicalPatchEquivalents(repoPath, [RUN_COMMIT], 'refs/remotes/origin/master', {
    runGit: git.runGit,
    canonicalTip: tip,
    now: () => at.value,
  });
}

test('a probe that cannot finish is not re-attempted on the next evidence sweeps', async () => {
  resetCanonicalPatchEquivalenceCachesForTests();
  const git = scriptedGit();
  const cache = createPartialMasterHistoryCache({
    getProject: () => ({ path: '/repo', gitPublish: { remote: 'origin', branch: 'master' } }),
    runGit: git.runGit,
    ttlMs: 0,
  });
  const rows = [partialRow(1), partialRow(2)];

  const first = await cache.refreshRows(rows);
  assert.equal(git.canonicalShowAttempts(), 1, 'the first sweep must make a real attempt');
  for (const row of rows) {
    const state = first.get(Number(row.id));
    assert.equal(state.availability, 'unavailable', 'a failed probe is unavailable, not settled');
    assert.match(state.reason, /candidate patch text could not be read/, 'the probe reason is carried, not generic copy');
    assert.ok(!['integrated', 'unintegrated'].includes(state.state));
  }

  // Two further ticks of the 60 s evidence sweep. Before #7570 each tick repeated
  // the entire probe (measured 37,948 ms against the incident repository, over a
  // 20,000 ms timeout); now each must cost one cheap tip check and nothing else.
  for (let sweep = 0; sweep < 2; sweep += 1) {
    git.reset();
    const states = await cache.refreshRows(rows);
    assert.deepEqual(git.calls, ['rev-parse --verify refs/remotes/origin/master^{commit}']);
    assert.equal(git.canonicalShowAttempts(), 1, 'a pending backoff must not be re-probed');
    for (const row of rows) {
      const state = states.get(Number(row.id));
      assert.equal(state.availability, 'unavailable');
      assert.match(state.reason, /next attempt is after/);
      assert.ok(!['integrated', 'unintegrated'].includes(state.state));
    }
  }
});

test('the probe enforces its own backoff and escalates to the one-hour ceiling', async () => {
  resetCanonicalPatchEquivalenceCachesForTests();
  const git = scriptedGit();
  const at = { value: 1_000_000 };
  const expectedDelays = [300_000, 600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000];
  let retryAt = at.value;

  for (let attempt = 0; attempt < expectedDelays.length; attempt += 1) {
    at.value = retryAt;
    assert.equal(
      await probe('/repo', CANONICAL_TIP, git, at), null,
      'a probe that cannot finish answers unknown, never an empty Map (a proven negative)',
    );
    const entry = canonicalPatchProbeBackoff('/repo', CANONICAL_TIP, { now: () => at.value });
    assert.equal(entry.attempts, attempt + 1);
    assert.equal(entry.delayMs, expectedDelays[attempt], 'base 5 min, doubling, ceiling 1 h');
    assert.equal(entry.reason, PROBE_FAILURE);
    retryAt = entry.retryAt;

    // Inside the window the same question is refused without any Git work at all
    // (the tip is supplied, so the refusal is a Map lookup).
    git.reset();
    assert.equal(await probe('/repo', CANONICAL_TIP, git, at), null, 'an in-window ask must not re-probe');
    assert.deepEqual(git.calls, [], 'an in-window ask must not spawn a Git process');
    assert.equal(
      canonicalPatchProbeBackoff('/repo', CANONICAL_TIP, { now: () => at.value }).attempts, attempt + 1,
      'an in-window refusal is not a new attempt',
    );
  }
});

test('a probe that succeeds clears the entry and the window cache serves the next ask', async () => {
  resetCanonicalPatchEquivalenceCachesForTests();
  const git = scriptedGit();
  const at = { value: 5_000_000 };

  assert.equal(await probe('/repo', CANONICAL_TIP, git, at), null);
  assert.ok(canonicalPatchProbeBackoff('/repo', CANONICAL_TIP, { now: () => at.value }));

  git.repair();
  at.value += 300_000;
  const equivalents = await probe('/repo', CANONICAL_TIP, git, at);
  assert.ok(equivalents instanceof Map, 'a completed probe answers with a Map');
  assert.equal(equivalents.size, 0, 'no twin exists: an empty Map is a proven negative');
  assert.equal(
    canonicalPatchProbeBackoff('/repo', CANONICAL_TIP, { now: () => at.value }), null,
    'a completed probe clears the failure entry',
  );

  git.reset();
  const again = await probe('/repo', CANONICAL_TIP, git, at);
  assert.equal(again.size, 0);
  assert.equal(git.windowScans(), 0, 'the completed window is served from the cache');
  assert.equal(git.countOf('show'), 0, 'a commit patch id never changes and must not be recomputed');
});

test('a moved canonical tip is a fresh attempt, not a backoff hit', async () => {
  resetCanonicalPatchEquivalenceCachesForTests();
  const git = scriptedGit();
  const at = { value: 9_000_000 };

  assert.equal(await probe('/repo', CANONICAL_TIP, git, at), null);
  assert.ok(canonicalPatchProbeBackoff('/repo', CANONICAL_TIP, { now: () => at.value }));

  git.reset();
  assert.equal(await probe('/repo', MOVED_TIP, git, at), null, 'the moved tip must be attempted');
  assert.ok(git.calls.length > 0, 'a moved tip must spend real Git work');
  assert.equal(git.canonicalShowAttempts(), 2, 'the moved tip is a second real attempt');
  assert.equal(
    canonicalPatchProbeBackoff('/repo', CANONICAL_TIP, { now: () => at.value }).attempts, 1,
    'the old tip keeps its own attempt count',
  );
  assert.equal(canonicalPatchProbeBackoff('/repo', MOVED_TIP, { now: () => at.value }).attempts, 1);
});

test('an unavailable probe is reported as unavailable and never as settled', () => {
  const reason = 'Canonical patch-identity evidence is unavailable: candidate patch text could not be read. '
    + '3 consecutive failed attempt(s); the next attempt is after 2026-09-16T12:00:00.000Z.';
  const candidate = {
    policyKey: 'queue:integrated_publication_failed',
    project: 'orbit',
    metadata: { partialMasterState: { state: 'checking', availability: 'unavailable', reason } },
  };

  const unavailable = evaluateNeedsYouAdmission(candidate);
  assert.equal(unavailable.admitted, false, 'unavailable evidence is not an operator decision');
  assert.equal(unavailable.blocking, true);
  assert.equal(unavailable.classification, NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY);
  assert.match(unavailable.reason, /candidate patch text could not be read/);
  assert.match(unavailable.reason, /unavailable/i);
  assert.doesNotMatch(unavailable.reason, /already on the configured canonical branch|no longer exists/);

  // The settled claim is reachable only from a loaded probe, so availability is
  // what gates it: the same row with observed evidence reads as settled, which is
  // exactly the claim a failed probe must never be able to produce.
  const loaded = evaluateNeedsYouAdmission({
    ...candidate,
    metadata: { partialMasterState: { state: 'integrated', availability: 'loaded' } },
  });
  assert.match(loaded.reason, /already on the configured canonical branch/);
  assert.doesNotMatch(loaded.reason, /unavailable/i);
});
