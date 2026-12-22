// tests/projection-ship-truth.test.js
//
// Phase 2a (#3387): the completed-vs-partial DECISION is sourced from the git
// projection, not an in-the-moment commit check. These tests cover the two pure
// helpers in src/ship-truth.js that the producers + the startup reconcile pass
// use: projectionShippedCommit (git ship-truth lookup) and
// promoteStatusFromShipTruth (promote-only decision).

import test from 'node:test';
import assert from 'node:assert/strict';

import { projectionShippedCommit, promoteStatusFromShipTruth } from '../src/ship-truth.js';
import { buildProjection, isChoreCommit } from '../src/completion-projection.js';

// Build a minimal newest-first commit list shaped like fetchGitCommits output.
function commit(hash, message, committedAt = '2026-06-12T00:00:00Z', files = null) {
  const c = { hash, shortHash: hash.slice(0, 8), message, committedAt };
  if (files) c.files = files;
  return c;
}

// ── projectionShippedCommit — does git show #N shipped? ──────────────────────

test('projectionShippedCommit: a #N-tagged code commit → returns its hash (shipped)', async () => {
  const commits = [
    commit('e295c80b47', '#3377 — fix: harden idle-frame normalizer'),
    commit('60d4fc7700', '#3376 — Fix CLI panel white on completion'),
  ];
  assert.strictEqual(
    await projectionShippedCommit(commits, 'orbit', '3377'),
    'e295c80b47',
    'a prompt with a #N-tagged commit must read as shipped with that commit',
  );
});

test('projectionShippedCommit: tagged commit not reachable from HEAD → null', async () => {
  const commits = [
    commit('eecf5a65a555', '#4532 — dangling tagged work'),
  ];
  assert.strictEqual(
    await projectionShippedCommit(commits, 'orbit', '4532', { isCommitReachable: () => false }),
    null,
    'a #N commit that exists but is not on the active branch must not read shipped',
  );
});

test('projectionShippedCommit: reachability check error → null', async () => {
  const commits = [
    commit('eecf5a65a555', '#4532 — dangling tagged work'),
  ];
  assert.strictEqual(
    await projectionShippedCommit(commits, 'orbit', '4532', { isCommitReachable: () => { throw new Error('git failed'); } }),
    null,
  );
});

test('projectionShippedCommit: no commit tagged for the prompt → null (not shipped)', async () => {
  const commits = [
    commit('aaaa1111', '#3376 — something else'),
    commit('bbbb2222', 'chore: tidy up'),
  ];
  assert.strictEqual(
    await projectionShippedCommit(commits, 'orbit', '3377'),
    null,
    'a prompt with no qualifying #N commit must NOT read as shipped',
  );
});

test('projectionShippedCommit: empty / missing inputs → null', async () => {
  assert.strictEqual(await projectionShippedCommit([], 'orbit', '3377'), null);
  assert.strictEqual(await projectionShippedCommit(null, 'orbit', '3377'), null);
  assert.strictEqual(await projectionShippedCommit([commit('a', '#1 — x')], 'orbit', null), null);
});

test('projectionShippedCommit: a completion-log-only / chore commit does NOT count as shipped', async () => {
  // The projection filters bookkeeping commits; a number whose ONLY commit is a
  // completion-log/chore commit must not be attributed as a real ship.
  const commits = [
    commit('cccc3333', '#3380 — completion log'),
    commit('dddd4444', '#3380 — completion log (commit hash)'),
  ];
  // Either null (filtered to phantom) — never a falsely-attributed ship.
  assert.strictEqual(
    await projectionShippedCommit(commits, 'orbit', '3380'),
    null,
    'a chore/completion-log-only commit must not be treated as a real ship',
  );
});

test('isChoreCommit: feature subject mentioning autostash is not chore', () => {
  assert.equal(
    isChoreCommit('#3450 — rebuild projection when external autostash recovery commit lands'),
    false,
    'a real feature commit that merely mentions autostash must remain ship-truth eligible',
  );
});

test('isChoreCommit: Orbit pre-pull autostash bookkeeping subject remains chore', () => {
  assert.equal(
    isChoreCommit('[orbit] commit completion log before pre-pull autostash (#3450)'),
    true,
    'Orbit autostash bookkeeping commits must stay filtered out of ship-truth',
  );
});

test('isChoreCommit: orbit-auto and completion_log chores remain chore', () => {
  assert.equal(
    isChoreCommit('[orbit-auto] chore: completion_log for prompt #4556 [vercel skip]'),
    true,
    'auto completion-log commits must not inflate duplicate prompt tags',
  );
  assert.equal(
    isChoreCommit('chore: completion-log hash for prompt #4556 [vercel skip]'),
    true,
    'hyphenated completion-log chores must be filtered like space-separated ones',
  );
});

test('buildProjection: log-only files never rank primary over source commit with same #N', () => {
  const commits = [
    commit(
      '791c9dc874eb0b4130cbf9f19d77a766b6101be9',
      '[Orbit] Prompt #3531a — stamp completion-log commit hash',
      '2026-06-15T14:09:15-04:00',
      ['COMPLETION_LOG.md'],
    ),
    commit(
      'e8a3a59000000000000000000000000000000000',
      '[Orbit] Prompt #3531a — Number guard: treat git-committed #N tags as used',
      '2026-06-15T14:09:04-04:00',
      ['src/server.js'],
    ),
  ];
  const projection = buildProjection({ commits, promptRows: [], slug: 'orbit' });
  const entry = projection.find(e => e.number === '3531a');

  assert.equal(entry?.shortCommit, 'e8a3a590');
  assert.equal(entry?.secondary?.[0]?.shortCommit, '791c9dc8');
  assert.equal(entry?.secondary?.[0]?.chore, true);
});

// ── promoteStatusFromShipTruth — promote-only decision ───────────────────────

test('promote: clean partial + shipped commit → completed', () => {
  assert.strictEqual(
    promoteStatusFromShipTruth('partial', { cleanExit: true, shippedCommit: 'e295c80b' }),
    'completed',
    'a clean run git shows shipped is promoted partial→completed',
  );
});

test('promote: partial with NO shipped commit → stays partial (genuinely not shipped)', () => {
  assert.strictEqual(
    promoteStatusFromShipTruth('partial', { cleanExit: true, shippedCommit: null }),
    'partial',
    'no #N commit → never promoted',
  );
});

test('promote: not a clean exit → never promoted even if a commit exists', () => {
  assert.strictEqual(
    promoteStatusFromShipTruth('partial', { cleanExit: false, shippedCommit: 'e295c80b' }),
    'partial',
    'a non-clean run is left as scraped',
  );
});

test('promote: never touches failed/completed (only partial is repointed)', () => {
  assert.strictEqual(promoteStatusFromShipTruth('failed', { cleanExit: true, shippedCommit: 'abc' }), 'failed',
    'a crash/lock-rejection failed is never promoted');
  assert.strictEqual(promoteStatusFromShipTruth('completed', { cleanExit: true, shippedCommit: null }), 'completed',
    'completed is never demoted');
});
