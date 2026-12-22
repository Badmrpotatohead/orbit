import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  AUTONOMY_STALL_CONDITIONS,
  createAutonomyStallDetector,
  inspectCanonicalProjectStates,
  suppressAutonomyStallIncident,
} from '../src/autonomy-stall-detector.js';
import { buildNeedsYouEntries, buildNeedsYouInventory } from '../src/needs-you.js';
import {
  parkCanonicalOverlay,
  pushProjectDefaultBranch,
} from '../src/needs-you-actions.js';
import { landRunBranch, listSalvageRefs } from '../src/run-branch-reconciler.js';

process.env.GIT_CONFIG_COUNT = '1';
process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
process.env.GIT_CONFIG_VALUE_0 = '/dev/null';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ORBIT_TEST_DISABLE_GIT_HOOKS: '1', MEMTRACE_PRECOMMIT: 'off' },
  });
  if (!allowFailure && result.status !== 0) throw new Error(String(result.stderr || result.stdout || `git ${args[0]} failed`).trim());
  return result;
}

function runGit(cwd, args) {
  const result = git(cwd, args, { allowFailure: true });
  return Promise.resolve({ status: result.status, stdout: result.stdout, stderr: result.stderr, signal: result.signal });
}

function initRepo(root, branch = 'main') {
  git(root, ['init', '-q', '-b', branch]);
  git(root, ['config', 'core.hooksPath', '/dev/null']);
  git(root, ['config', 'user.email', 'test@orbit.local']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, ['add', '--', 'base.txt']);
  git(root, ['commit', '-qm', 'base']);
}

function incidentFor(condition, index) {
  const metadataByCondition = {
    'queue-idle-with-capacity': { queueRowId: 10 },
    'waiting-on-terminal-dependency': { queueRowId: 11, dependencyQueueRowId: 9, dependency: 'orbit#6000' },
    'terminal-row-owns-pool-slot': { queueRowId: 12, slotId: 2 },
    'blocked-integration-transaction': { queueRowId: 13, transactionId: 4 },
    'reachable-partial-on-default-branch': { queueRowId: 14 },
    'abandoned-non-advancing-no-work': { queueRowId: 15 },
    'default-branch-ahead': { branch: 'main', upstream: 'origin/main' },
    'canonical-worktree-dirty': { branch: 'main', paths: ['src/app.js'] },
    'verification-unreported': { queueRowId: 16 },
    'evidence-incomplete': { queueRowId: 17 },
    'finalizing-blocked': { queueRowId: 18 },
  };
  return {
    id: index + 1,
    condition_id: condition.id,
    instance_key: `${condition.id}:${index}`,
    project: 'orbit',
    entity: `${condition.id} fixture`,
    diagnosis: `Diagnosis for ${condition.id}`,
    metadata_json: JSON.stringify(metadataByCondition[condition.id] || {}),
    alarmed_at: '2026-08-08T12:00:00.000Z',
    cleared_at: null,
    suppressed_at: null,
  };
}

test('every real autonomy condition is routed through admission or the reference surface', () => {
  assert.ok(AUTONOMY_STALL_CONDITIONS.length > 0);
  for (const [index, condition] of AUTONOMY_STALL_CONDITIONS.entries()) {
    const inventory = buildNeedsYouInventory({
      incidents: [incidentFor(condition, index)],
      lastSelfHealSweepAt: '2026-08-08T12:01:00.000Z',
      // Fixture clock: these incidents are fresh (#7472 folds week-old dirt).
      now: Date.parse('2026-08-08T12:02:00.000Z'),
    });
    const entry = [...inventory.needsYou, ...inventory.reference][0];
    assert.ok(entry, condition.id);
    assert.equal(entry.kind, 'autonomy_alarm');
    assert.equal(inventory.needsYou.length + inventory.reference.length, 1, `${condition.id} is visible exactly once`);
    if (entry.admission.admitted) {
      assert.ok(entry.primaryAction, `${condition.id} has a resolving primary action`);
      assert.equal(entry.actions.some(action => action.type === 'dismiss-item'), false, `${condition.id} cannot hide an unresolved decision`);
    } else {
      if (entry.admission.surface === 'pipeline') {
        assert.ok(entry.actions.length > 0, `${condition.id} keeps its Pipeline actions`);
      } else {
        assert.deepEqual(entry.actions, [], `${condition.id} reference item is informational`);
      }
    }
  }
});

test('push-branch pushes only the tracking default branch and the next detector pass clears its incident', async (t) => {
  const root = mkdtempSync(join(scratchRoot, 'push-branch-6122-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  git(root, ['init', '--bare', '-q', remote]);
  git(root, ['clone', '-q', remote, repo]);
  git(repo, ['config', 'core.hooksPath', '/dev/null']);
  git(repo, ['switch', '-c', 'main']);
  git(repo, ['config', 'user.email', 'test@orbit.local']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-qm', 'base']);
  git(repo, ['push', '-qu', 'origin', 'main']);
  writeFileSync(join(repo, 'ahead.txt'), 'ahead\n');
  git(repo, ['add', '--', 'ahead.txt']);
  git(repo, ['commit', '-qm', 'ahead']);

  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const project = { path: repo, canonicalBranch: 'main' };
  const selected = AUTONOMY_STALL_CONDITIONS.find(condition => condition.id === 'default-branch-ahead');
  const detector = createAutonomyStallDetector({
    db, projects: { fixture: project }, thresholds: { [selected.thresholdKey]: 0 }, conditions: [selected],
    inspectProjects: projects => inspectCanonicalProjectStates(projects, {
      runGit: async (_command, args, options) => {
        const result = await runGit(options.cwd, args);
        return { ...result, ok: result.status === 0 };
      },
    }),
    now: () => Date.parse('2026-08-08T16:00:00.000Z'),
  });
  const alarm = await detector.cycle();
  assert.equal(alarm.alarms.length, 1);
  const pushed = await pushProjectDefaultBranch({ projectSlug: 'fixture', project, runGit });
  assert.equal(pushed.forced, false);
  assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim(), pushed.pushedTip);
  const cleared = await detector.cycle();
  assert.equal(cleared.clears.length, 1);
  assert.ok(db.prepare("SELECT cleared_at FROM autonomy_stall_incidents WHERE condition_id='default-branch-ahead'").get().cleared_at);
});

test('push-branch refuses a non-fast-forward and never force-pushes', async (t) => {
  const root = mkdtempSync(join(scratchRoot, 'push-nff-6122-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  const peer = join(root, 'peer');
  git(root, ['init', '--bare', '-q', remote]);
  git(root, ['clone', '-q', remote, repo]);
  git(repo, ['config', 'core.hooksPath', '/dev/null']);
  git(repo, ['switch', '-c', 'main']);
  git(repo, ['config', 'user.email', 'test@orbit.local']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']); git(repo, ['commit', '-qm', 'base']); git(repo, ['push', '-qu', 'origin', 'main']);
  git(root, ['clone', '-q', '--branch', 'main', remote, peer]);
  git(peer, ['config', 'core.hooksPath', '/dev/null']);
  git(peer, ['config', 'user.email', 'peer@orbit.local']); git(peer, ['config', 'user.name', 'Peer']);
  writeFileSync(join(peer, 'peer.txt'), 'peer\n'); git(peer, ['add', '--', 'peer.txt']); git(peer, ['commit', '-qm', 'peer']); git(peer, ['push', '-q']);
  writeFileSync(join(repo, 'local.txt'), 'local\n'); git(repo, ['add', '--', 'local.txt']); git(repo, ['commit', '-qm', 'local']);
  const remoteBefore = execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim();
  await assert.rejects(
    pushProjectDefaultBranch({ projectSlug: 'fixture', project: { path: repo, canonicalBranch: 'main' }, runGit }),
    error => error.code === 'NON_FAST_FORWARD' && /Refusing to push/.test(error.message),
  );
  assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim(), remoteBefore);
});

test('park-overlay preserves exact tracked and untracked scope under refs/salvage and leaves the canonical tree clean', async (t) => {
  const root = mkdtempSync(join(scratchRoot, 'park-overlay-6122-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initRepo(root);
  writeFileSync(join(root, 'base.txt'), 'changed\n');
  writeFileSync(join(root, 'untracked.txt'), 'untracked\n');
  const project = { path: root, canonicalBranch: 'main' };
  const parked = await parkCanonicalOverlay({ projectSlug: 'fixture', project, runGit, now: new Date('2026-08-08T17:00:00.000Z') });
  assert.deepEqual(new Set(parked.paths), new Set(['base.txt', 'untracked.txt']));
  assert.equal(git(root, ['status', '--porcelain'], { allowFailure: true }).stdout.trim(), '');
  assert.equal(git(root, ['rev-parse', parked.ref]).stdout.trim(), parked.tip);
  assert.equal(git(root, ['stash', 'list']).stdout.trim(), '', 'stash is dropped only after the salvage ref is proven');
  const surface = listSalvageRefs({ projectSlug: 'fixture', project });
  const item = surface.find(candidate => candidate.ref === parked.ref);
  assert.ok(item, 'parked ref appears in salvage inventory');
  assert.equal(item.stashLike, true);
  assert.deepEqual(new Set(item.paths), new Set(['base.txt', 'untracked.txt']));
  const landed = landRunBranch({ projectSlug: 'fixture', project, branch: parked.ref });
  assert.equal(landed.landed, true, 'the existing land-salvage path accepts the stash-shaped ref');
  git(root, ['reset', '--hard', 'main']);
  assert.equal(readFileSync(join(root, 'base.txt'), 'utf8').replace(/\r\n/g, '\n'), 'changed\n');
  assert.equal(readFileSync(join(root, 'untracked.txt'), 'utf8').replace(/\r\n/g, '\n'), 'untracked\n');
});

test('an unknown condition cannot enter Needs You and Apollo actions never enqueue a pipeline prompt', () => {
  // Apollo chat is Sivants-covered; the pipeline runs on the user's own
  // subscription. If this surface ever enqueues again, the operator is silently
  // billed for repairs that were already covered — so assert the absence, not
  // just the presence.
  const incident = {
    id: 91, condition_id: 'future-condition', project: 'orbit', entity: 'orbit future entity',
    diagnosis: 'The future condition needs a durable repair.', metadata_json: JSON.stringify({ evidence: { log: 'bounded' }, queueRowId: 55 }),
  };
  const inventory = buildNeedsYouInventory({ incidents: [{ ...incident, alarmed_at: '2026-08-08T00:00:00Z' }] });
  assert.deepEqual(inventory.needsYou, []);
  const [entry] = inventory.reference;
  assert.match(entry.referenceReason, /no reviewed Needs You admission classification/);
  assert.deepEqual(entry.actions, []);
  assert.equal(entry.incidentId, 91);
  assert.equal(entry.metadata.evidence.log, 'bounded');

  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  // The Apollo chat is gone (#8579): the dashboard no longer hands an alarm to it at all.
  assert.doesNotMatch(dashboard, /needsYouAskApollo|openApolloWithContext/);

  // And no server route may accept one either.
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /needs-you\/incidents\/:id\/ask-apollo/);
  assert.doesNotMatch(server, /enqueueAlarmForApollo/);
});

test('dismissed incident remains one suppressed DB record across re-detection and leaves the active Needs You category', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const condition = Object.freeze({
    id: 'dismiss-fixture', thresholdKey: 'queueIdleMs',
    detect: () => [{ instanceKey: 'same', project: 'orbit', entity: 'same entity', diagnosis: 'still held', clearDiagnosis: 'cleared', metadata: { evidence: true } }],
  });
  const detector = createAutonomyStallDetector({ db, projects: { orbit: {} }, conditions: [condition], thresholds: { queueIdleMs: 0 }, now: () => Date.parse('2026-08-08T18:00:00.000Z') });
  await detector.cycle();
  const before = db.prepare('SELECT * FROM autonomy_stall_incidents').get();
  const dismissed = suppressAutonomyStallIncident(db, { incidentId: before.id, actor: 'test-operator' });
  assert.equal(dismissed.suppressed, true);
  await detector.cycle();
  const rows = db.prepare('SELECT * FROM autonomy_stall_incidents').all();
  assert.equal(rows.length, 1, 're-detection updates the same active incident instead of re-alarming');
  assert.ok(rows[0].suppressed_at);
  assert.equal(rows[0].cleared_at, null, 'dismissal is distinct from condition resolution');
  assert.deepEqual(buildNeedsYouEntries({ incidents: rows }), []);
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  assert.match(dashboard, /Dismissed alarms/);
  assert.match(dashboard, /condition remains detector-visible/);
});
