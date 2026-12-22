import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  clearImmediateAutonomyAlarm,
  createAutonomyStallDetector,
  recordImmediateAutonomyAlarm,
  STALL_DETECTOR_CONDITIONS,
} from '../src/autonomy-stall-detector.js';
import {
  canonicalCheckoutInstanceKey,
  reconcileCanonicalWorkspace,
  setCanonicalDirtyBehindReporter,
} from '../src/canonical-worktree-sync.js';
import { syncProjectCanonicalCheckout } from '../src/needs-you-actions.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import { runGitInWorker } from '../src/git-executor.js';
import { buildExecutionRuleContent } from '../src/project-rule-files.js';

const PUBLISHED = Buffer.from('published\n');
const ANCIENT = Buffer.from('ancient\n');
const HEAD_STALE = Buffer.from('head-version\n');
const UNIQUE = Buffer.from('unique unshipped notes\n');
const UNTRACKED = Buffer.from('untracked unique\n');

function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_CONFIG_COUNT;
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:KEY|VALUE)_/.test(key)) delete env[key];
  }
  return env;
}

const git = (cwd, args, encoding = 'utf8') => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
  cwd, encoding, env: gitEnv(),
});

function fixture(t, { unique = true, localEdits = true, incomingAddsAndDeletes = false } = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'orbit-8427-'));
  const root = join(parent, 'checkout');
  const origin = join(parent, 'origin.git');
  mkdirSync(root);
  mkdirSync(origin);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  git(root, ['init', '-q', '-b', 'master']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test']);
  git(root, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, '.gitignore'), 'secret.tmp\n');
  writeFileSync(join(root, 'tracked.txt'), 'base\n');
  writeFileSync(join(root, 'stale.txt'), ANCIENT);
  writeFileSync(join(root, 'notes.md'), 'base notes\n');
  if (incomingAddsAndDeletes) writeFileSync(join(root, 'removed.txt'), 'old upstream bytes\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  writeFileSync(join(root, 'stale.txt'), HEAD_STALE);
  git(root, ['add', 'stale.txt']);
  git(root, ['commit', '-qm', 'head']);
  const previous = git(root, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(root, 'tracked.txt'), PUBLISHED);
  if (incomingAddsAndDeletes) {
    unlinkSync(join(root, 'removed.txt'));
    writeFileSync(join(root, 'added.txt'), 'new upstream bytes\n');
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'publish']);
  const target = git(root, ['rev-parse', 'HEAD']).trim();
  git(origin, ['init', '-q', '--bare', '--initial-branch=master']);
  git(root, ['remote', 'add', 'origin', origin]);
  git(root, ['push', '-q', '-u', 'origin', 'master']);
  git(root, ['reset', '-q', '--hard', previous]);
  if (localEdits) {
    writeFileSync(join(root, 'tracked.txt'), PUBLISHED);
    writeFileSync(join(root, 'stale.txt'), ANCIENT);
  }
  if (unique) {
    writeFileSync(join(root, 'notes.md'), UNIQUE);
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'new.txt'), UNTRACKED);
  }
  writeFileSync(join(root, 'secret.tmp'), 'ignored bytes\n');
  const project = { path: root, settings: { worktree: { canonicalBranch: 'master' } } };
  return { root, previous, target, project };
}

function cat(root, spec) {
  return git(root, ['cat-file', 'blob', spec], null);
}

test('#8427 dirty-behind names each class, parks only on request, and the tag holds the pre-park bytes', async t => {
  const f = fixture(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const release = setCanonicalDirtyBehindReporter({
    raise: alarm => recordImmediateAutonomyAlarm(db, alarm),
    clear: identity => clearImmediateAutonomyAlarm(db, identity),
  });
  t.after(release);

  const reconcile = () => reconcileCanonicalWorkspace({
    projectRoot: f.root,
    project: 'orbit',
    projectConfig: { gitPublish: { branch: 'master' } },
    previousTip: f.previous,
    newTip: f.target,
    runGit: runGitInWorker,
  });
  const first = await reconcile();
  const second = await reconcile();
  assert.equal(first.preservationReason, 'dirty-behind');
  assert.equal(second.preservationReason, 'dirty-behind');
  assert.equal(git(f.root, ['rev-parse', 'HEAD']).trim(), f.previous);
  const byPath = Object.fromEntries(first.blockingPaths.map(entry => [entry.path, entry.classification]));
  assert.equal(byPath['tracked.txt'], 'already-upstream');
  assert.equal(byPath['stale.txt'], 'stale');
  assert.equal(byPath['notes.md'], 'unique');
  assert.equal(byPath['sub/new.txt'], 'unique');
  assert.equal(first.hasUniqueWork, true);

  const open = db.prepare("SELECT * FROM autonomy_stall_incidents WHERE condition_id = 'canonical-checkout-behind' AND cleared_at IS NULL").all();
  assert.equal(open.length, 1);
  assert.equal(open[0].instance_key, canonicalCheckoutInstanceKey('orbit', f.root));
  assert.match(open[0].diagnosis, /tracked\.txt \(already-upstream\)/);
  assert.match(open[0].diagnosis, /stale\.txt \(stale\)/);
  assert.match(open[0].diagnosis, /notes\.md \(unique\)/);
  assert.match(open[0].diagnosis, /sub\/new\.txt \(unique\)/);
  assert.match(open[0].diagnosis, /unique unshipped work and will be parked, not discarded/i);
  const inventory = buildNeedsYouInventory({ incidents: open });
  const action = inventory.needsYou[0].actions[0];
  assert.equal(action.type, 'sync-checkout');
  assert.equal(action.label, 'Save changes and catch up');
  assert.equal(action.parkDirtyBehind, true);

  await assert.rejects(
    () => syncProjectCanonicalCheckout({ projectSlug: 'orbit', project: f.project, runGit: runGitInWorker }),
    error => error.code === 'DIRTY_CHECKOUT',
  );
  assert.equal(git(f.root, ['tag', '--list', 'salvage/canonical-dirty-*']).trim(), '');
  assert.ok(readFileSync(join(f.root, 'notes.md')).equals(UNIQUE));
  assert.equal(git(f.root, ['rev-parse', 'HEAD']).trim(), f.previous);

  const now = new Date('2026-10-31T15:04:05.006Z');
  const occupied = 'salvage/canonical-dirty-2026-10-31T15-04-05-006Z';
  git(f.root, ['tag', occupied, 'HEAD']);
  const occupiedTip = git(f.root, ['rev-parse', occupied]).trim();
  const calls = [];
  const spy = (cwd, args, options) => {
    calls.push(args.map(String));
    return runGitInWorker(cwd, args, options);
  };
  const parked = await syncProjectCanonicalCheckout({
    projectSlug: 'orbit',
    project: f.project,
    runGit: spy,
    parkDirtyBehind: true,
    now,
  });

  assert.equal(parked.tag, `${occupied}-1`);
  assert.equal(git(f.root, ['rev-parse', occupied]).trim(), occupiedTip);
  assert.equal(git(f.root, ['rev-parse', 'HEAD']).trim(), f.target);
  assert.ok(cat(f.root, `${parked.tag}:tracked.txt`).equals(PUBLISHED));
  assert.ok(cat(f.root, `${parked.tag}:stale.txt`).equals(ANCIENT));
  assert.ok(cat(f.root, `${parked.tag}:notes.md`).equals(UNIQUE));
  assert.ok(cat(f.root, `${parked.tag}^3:sub/new.txt`).equals(UNTRACKED));
  assert.equal(readFileSync(join(f.root, 'tracked.txt'), 'utf8'), 'published\n');
  assert.ok(readFileSync(join(f.root, 'stale.txt')).equals(HEAD_STALE));
  assert.equal(readFileSync(join(f.root, 'notes.md'), 'utf8'), 'base notes\n');
  assert.equal(existsSync(join(f.root, 'sub', 'new.txt')), false);
  assert.equal(readFileSync(join(f.root, 'secret.tmp'), 'utf8'), 'ignored bytes\n');
  for (const args of calls) {
    assert.equal(args.includes('rebase'), false, args.join(' '));
    assert.equal(args.includes('reset'), false, args.join(' '));
    if (args.includes('checkout')) assert.equal(args.includes('-B'), false, args.join(' '));
  }
  assert.ok(calls.some(args => args.includes('stash') && args.includes('create')));
  assert.ok(calls.some(args => args.includes('tag') && args.includes(parked.tag)));
  assert.ok(calls.some(args => args.includes('stash') && args.includes('push') && args.includes('--include-untracked')));
  assert.ok(calls.some(args => args.includes('merge') && args.includes('--ff-only')));
  const stillOpen = db.prepare("SELECT COUNT(*) AS count FROM autonomy_stall_incidents WHERE cleared_at IS NULL").get();
  assert.equal(stillOpen.count, 0);
});

test('#8427 the manual checkout action remains available for unique work', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /'sync-checkout': 'Sync checkout'/);
  assert.match(dashboard, /SAVE AND CATCH UP/);
  assert.match(dashboard, /Save changes and catch up/);
});

test('canonical sync auto-parks recoverable dirt, regenerates rules, and clears the incident', async t => {
  const f = fixture(t, { unique: false });
  const generated = buildExecutionRuleContent(f.project, f.root, 'fixture');
  // A staged generated file blocks Git even though the incoming commit does
  // not touch it. An unrelated untracked file must stay on disk.
  writeFileSync(join(f.root, 'ORBIT.md'), generated);
  const managed = '.orbit/claude-code-mcp-managed.json';
  mkdirSync(join(f.root, '.orbit'));
  writeFileSync(join(f.root, managed), '["managed-server"]\n');
  git(f.root, ['add', 'ORBIT.md', managed]);
  writeFileSync(join(f.root, 'local.txt'), 'untracked local bytes\n');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const identity = { conditionId: 'canonical-checkout-behind', instanceKey: canonicalCheckoutInstanceKey('fixture', f.root) };
  recordImmediateAutonomyAlarm(db, { ...identity, project: 'fixture', entity: 'fixture canonical checkout', diagnosis: 'previous blockage' });
  const raised = [];
  t.after(setCanonicalDirtyBehindReporter({
    raise: alarm => raised.push(alarm),
    clear: key => clearImmediateAutonomyAlarm(db, key),
  }));
  const lines = [];
  let result;
  const detector = createAutonomyStallDetector({
    db,
    projects: { fixture: f.project },
    conditions: STALL_DETECTOR_CONDITIONS.filter(condition => condition.id === 'canonical-checkout-behind'),
    log: line => lines.push(line),
    syncCanonicalCheckout: async options => {
      result = await syncProjectCanonicalCheckout(options);
      return result;
    },
  });
  const cycle = await detector.cycle();
  assert.deepEqual(cycle.errors, []);
  assert.deepEqual(cycle.alarms, []);
  assert.equal(result.lastReconciliationAction, 'fast-forwarded');
  assert.equal(git(f.root, ['rev-parse', 'HEAD']).trim(), f.target);
  assert.match(result.tag, /^salvage\/canonical-dirty-/);
  assert.deepEqual(result.parkedPaths, [managed, 'ORBIT.md', 'stale.txt', 'tracked.txt']);
  assert.deepEqual(cat(f.root, `${result.tag}:${managed}`), Buffer.from('["managed-server"]\n'));
  assert.deepEqual(cat(f.root, `${result.tag}:ORBIT.md`), Buffer.from(generated));
  assert.deepEqual(cat(f.root, `${result.tag}:tracked.txt`), PUBLISHED);
  assert.deepEqual(cat(f.root, `${result.tag}:stale.txt`), ANCIENT);
  assert.deepEqual(readFileSync(join(f.root, 'stale.txt')), HEAD_STALE);
  assert.equal(readFileSync(join(f.root, 'local.txt'), 'utf8'), 'untracked local bytes\n');
  assert.equal(readFileSync(join(f.root, 'ORBIT.md'), 'utf8'), generated);
  assert.ok(existsSync(join(f.root, 'GEMINI.md')));
  assert.deepEqual(raised, []);
  const row = db.prepare('SELECT cleared_at FROM autonomy_stall_incidents WHERE instance_key = ?').get(identity.instanceKey);
  assert.ok(row.cleared_at);
  assert.ok(lines.includes(`[canonical-checkout-sync] project=fixture ref=refs/heads/master action=fast-forwarded reason=none salvage=${result.tag}`));
});

test('canonical sync repairs a target index with the previous worktree still on disk', async t => {
  const f = fixture(t, { unique: false, localEdits: false, incomingAddsAndDeletes: true });
  git(f.root, ['read-tree', f.target]);
  assert.equal(git(f.root, ['write-tree']).trim(), git(f.root, ['rev-parse', `${f.target}^{tree}`]).trim());
  assert.equal(git(f.root, ['rev-parse', 'HEAD']).trim(), f.previous);
  assert.equal(readFileSync(join(f.root, 'tracked.txt'), 'utf8'), 'base\n');

  const result = await syncProjectCanonicalCheckout({ projectSlug: 'fixture', project: f.project });

  assert.equal(result.lastReconciliationAction, 'fast-forwarded');
  assert.equal(git(f.root, ['rev-parse', 'HEAD']).trim(), f.target);
  assert.deepEqual(cat(f.root, `${result.tag}^1:tracked.txt`), Buffer.from('base\n'));
  assert.deepEqual(cat(f.root, `${result.tag}^2:tracked.txt`), PUBLISHED);
  assert.deepEqual(readFileSync(join(f.root, 'tracked.txt')), PUBLISHED);
  assert.equal(readFileSync(join(f.root, 'added.txt'), 'utf8'), 'new upstream bytes\n');
  assert.equal(existsSync(join(f.root, 'removed.txt')), false);
  assert.deepEqual(cat(f.root, `${result.tag}^3:removed.txt`), Buffer.from('old upstream bytes\n'));
});

test('a target index never makes a real unstaged edit safe to auto-park', async t => {
  const f = fixture(t, { unique: false, localEdits: false });
  git(f.root, ['read-tree', f.target]);
  writeFileSync(join(f.root, 'tracked.txt'), UNIQUE);
  await assert.rejects(
    () => syncProjectCanonicalCheckout({ projectSlug: 'fixture', project: f.project }),
    error => error.code === 'DIRTY_CHECKOUT' && error.sync.hasUniqueWork,
  );
  assert.equal(git(f.root, ['rev-parse', 'HEAD']).trim(), f.previous);
  assert.equal(git(f.root, ['tag', '--list', 'salvage/canonical-dirty-*']).trim(), '');
  assert.deepEqual(readFileSync(join(f.root, 'tracked.txt')), UNIQUE);
});

test('an upstream-identical untracked collision can be parked on its own', async t => {
  const f = fixture(t, { unique: false, localEdits: false, incomingAddsAndDeletes: true });
  writeFileSync(join(f.root, 'added.txt'), 'new upstream bytes\n');
  writeFileSync(join(f.root, 'independent.txt'), UNIQUE);
  const result = await syncProjectCanonicalCheckout({ projectSlug: 'fixture', project: f.project });
  assert.equal(result.lastReconciliationAction, 'fast-forwarded');
  assert.deepEqual(result.parkedPaths, ['added.txt']);
  assert.deepEqual(cat(f.root, `${result.tag}^3:added.txt`), Buffer.from('new upstream bytes\n'));
  assert.deepEqual(readFileSync(join(f.root, 'independent.txt')), UNIQUE);
});
