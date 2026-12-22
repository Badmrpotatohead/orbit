import { managedWorktreeRoot } from '../src/managed-worktree-locations.js';
import { runWorktreePathForRow } from '../src/worktree-run-isolation.js';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import {
  endSessionWorktree,
  inspectSessionWorktree,
  provisionSessionWorktree,
  SESSION_OWNER_MARKER,
  sessionWorktreePath,
  SESSION_WORKTREE_ORPHAN_GRACE_MS,
  sweepOrphanedSessionWorktrees,
} from '../src/session-worktree-isolation.js';
import { createMcpSessionEvictionFence } from '../src/mcp-session-reaper.js';
import { _buildProjectRuleContent } from '../src/project-rule-files.js';

const externalFixtureRoots = new Set();
afterEach(() => {
  for (const path of externalFixtureRoots) {
    assert.match(path, /[\\/]\.orbit-worktrees[\\/][a-f0-9-]+[\\/][a-f0-9]+$/);
    rmSync(path, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
  externalFixtureRoots.clear();
});

// Git embeds the absolute common-dir path in each worktree's .git file. The
// queued checkout path can exceed Windows Git's limit even for tiny fixtures.
const scratchRoot = join(tmpdir(), 'orbit-session-worktree-fixtures');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function gitResult(cwd, args, options = {}) {
  try {
    return {
      ok: true,
      status: 0,
      stdout: execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1', ...(options.env || {}) },
        input: options.input,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
      stderr: '',
    };
  } catch (error) {
    return {
      ok: false,
      status: Number(error?.status) || 1,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || error?.message || error),
    };
  }
}

function deferred() {
  let resolvePromise;
  const promise = new Promise(resolve => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}

function fixture() {
  const root = mkdtempSync(join(scratchRoot, 'session-worktree-'));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(root, 'seed.txt'), 'seed\n');
  git(root, ['add', '--', 'seed.txt']);
  git(root, ['commit', '-m', 'seed']);
  externalFixtureRoots.add(managedWorktreeRoot(root));
  return root;
}

function sessionBranch(kind, sessionId) {
  const normalizedKind = String(kind).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'external';
  const rawId = String(sessionId).trim();
  const shortId = (rawId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'session').slice(0, 18);
  const hash = createHash('sha256').update(`${normalizedKind}\0${rawId}`).digest('hex').slice(0, 10);
  return `session/${normalizedKind}/${shortId}-${hash}`;
}

test('interactive session provisioning awaits off-thread dependency work and does not publish failure as ready', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  let release;
  const started = deferred();
  const linking = new Promise(resolve => { release = resolve; });
  const options = {
    projectRoot: root, sessionId: 'async-dependency-fixture', kind: 'desktop',
    linkDependencies: async () => { calls++; started.resolve(); return linking; },
  };
  let ready = false;
  const first = provisionSessionWorktree(options).then(value => { ready = true; return value; });
  await started.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ready, false);
  const second = provisionSessionWorktree(options);
  release({ status: 'linked', linked: true });
  assert.equal((await first).dependenciesLinked, true);
  assert.equal((await second).reused, true);
  assert.equal(calls, 1);
  await assert.rejects(provisionSessionWorktree({
    projectRoot: root, sessionId: 'failed-dependency-fixture', kind: 'desktop',
    linkDependencies: async () => ({ status: 'link_failed', error: 'fixture link refused' }),
  }), /fixture link refused/);
});

function orphanSessionWorktree(root, { kind = 'desktop', sessionId, ownerPid = 999999, createdAt = '1970-01-01T00:00:00.000Z' }) {
  const worktreePath = sessionWorktreePath(root, kind, sessionId);
  const branch = sessionBranch(kind, sessionId);
  mkdirSync(join(root, '.worktrees', 'sessions'), { recursive: true });
  git(root, ['worktree', 'add', '-b', branch, worktreePath, 'HEAD']);
  writeFileSync(join(worktreePath, SESSION_OWNER_MARKER), `${JSON.stringify({
    schemaVersion: 1,
    kind,
    sessionId,
    branch,
    projectRoot: root,
    worktreePath,
    createdAt,
    ownerPid,
  }, null, 2)}\n`);
  return { worktreePath, branch };
}

test('desktop session edits stay isolated, reuse within the session, and park on end', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const canonicalHead = git(root, ['rev-parse', 'HEAD']);

  const [first, concurrentReuse] = await Promise.all([
    provisionSessionWorktree({ projectRoot: root, sessionId: 'desktop-one', kind: 'desktop' }),
    provisionSessionWorktree({ projectRoot: root, sessionId: 'desktop-one', kind: 'desktop' }),
  ]);
  assert.equal(concurrentReuse.worktreePath, first.worktreePath);
  assert.equal(concurrentReuse.reused, true);
  writeFileSync(join(first.worktreePath, 'desktop-edit.txt'), 'session-only\n');
  assert.equal(existsSync(join(root, 'desktop-edit.txt')), false);
  assert.equal(git(root, ['status', '--porcelain']), '');

  const reused = await provisionSessionWorktree({ projectRoot: root, sessionId: 'desktop-one', kind: 'desktop' });
  assert.equal(reused.worktreePath, first.worktreePath);
  assert.equal(reused.reused, true);

  const ended = await endSessionWorktree({ projectRoot: root, sessionId: 'desktop-one', kind: 'desktop' });
  assert.equal(ended.ok, true);
  assert.equal(ended.removed, true);
  assert.equal(ended.branchDeleted, true);
  assert.equal(existsSync(first.worktreePath), false);
  assert.match(ended.parked.refName, /^refs\/salvage\/session-desktop-/);
  assert.equal(git(root, ['show', `${ended.parked.refName}:desktop-edit.txt`]), 'session-only');
  assert.equal(git(root, ['rev-parse', 'HEAD']), canonicalHead);
  assert.equal(git(root, ['status', '--porcelain']), '');
});

test('orphan sweep parks dirty session worktrees before removal and deletes a merged session branch', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const orphan = orphanSessionWorktree(root, { sessionId: 'dead-owner', ownerPid: 999999 });
  writeFileSync(join(orphan.worktreePath, 'orphan-edit.txt'), 'recover me\n');
  const logs = [];

  const sweep = await sweepOrphanedSessionWorktrees({
    projectRoot: root,
    now: () => SESSION_WORKTREE_ORPHAN_GRACE_MS + 1,
    isOwnerPidAlive: () => false,
    log: line => logs.push(line),
  });

  assert.equal(sweep.reclaimed.length, 1);
  assert.equal(existsSync(orphan.worktreePath), false);
  assert.equal(git(root, ['show', `${sweep.reclaimed[0].parked.refName}:orphan-edit.txt`]), 'recover me');
  assert.throws(() => git(root, ['rev-parse', '--verify', orphan.branch]));
  assert.match(logs[0], /owner=\{"ownerPid":999999,"kind":"desktop","sessionId":"dead-owner"\}/);
  assert.match(logs[0], /parked_ref=refs\/salvage\/session-desktop-/);
});

test('orphan sweep preserves young, live-owner, and live-claimed worktrees', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const young = orphanSessionWorktree(root, {
    sessionId: 'young-owner',
    ownerPid: 999998,
    createdAt: new Date(SESSION_WORKTREE_ORPHAN_GRACE_MS).toISOString(),
  });
  const live = orphanSessionWorktree(root, { sessionId: 'live-owner', ownerPid: 777777 });
  const claimed = orphanSessionWorktree(root, { sessionId: 'mcp-claimed', ownerPid: 999996 });

  const sweep = await sweepOrphanedSessionWorktrees({
    projectRoot: root,
    now: () => SESSION_WORKTREE_ORPHAN_GRACE_MS + 1,
    isOwnerPidAlive: pid => pid === 777777,
    isSessionClaimed: (kind, sessionId) => kind === 'desktop' && sessionId === 'mcp-claimed',
  });

  assert.equal(sweep.reclaimed.length, 0);
  assert.equal(existsSync(young.worktreePath), true);
  assert.equal(existsSync(live.worktreePath), true);
  assert.equal(existsSync(claimed.worktreePath), true);
});

test('orphan sweep retains a worktree when parking fails', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const orphan = orphanSessionWorktree(root, { sessionId: 'parking-failure', ownerPid: 999997 });
  writeFileSync(join(orphan.worktreePath, 'unparked.txt'), 'must stay\n');

  const sweep = await sweepOrphanedSessionWorktrees({
    projectRoot: root,
    now: () => SESSION_WORKTREE_ORPHAN_GRACE_MS + 1,
    isOwnerPidAlive: () => false,
    runGit: async (cwd, args, options) => {
      if (args[0] === 'write-tree') {
        return { ok: false, status: 1, stdout: '', stderr: 'simulated parking failure' };
      }
      return gitResult(cwd, args, options);
    },
  });

  assert.equal(sweep.reclaimed.length, 0);
  assert.equal(existsSync(orphan.worktreePath), true);
  assert.match(git(orphan.worktreePath, ['status', '--porcelain']), /\?\? unparked\.txt/);
  assert.match(git(root, ['rev-parse', '--verify', orphan.branch]), /^[0-9a-f]{40}$/);
  assert.equal(sweep.skipped.find(item => item.worktreePath === orphan.worktreePath)?.reason, 'parking-failed');
});

test('two sessions and a queue worktree commit independently without consuming pool paths', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const baseline = git(root, ['rev-parse', 'HEAD']);

  const [left, right] = await Promise.all([
    provisionSessionWorktree({ projectRoot: root, sessionId: 'left', kind: 'external-agent' }),
    provisionSessionWorktree({ projectRoot: root, sessionId: 'right', kind: 'external-agent' }),
  ]);
  const queuePath = runWorktreePathForRow(root, 99);
  git(root, ['worktree', 'add', '-b', 'run/q99', queuePath, baseline]);

  writeFileSync(join(left.worktreePath, 'left.txt'), 'left\n');
  git(left.worktreePath, ['add', '--', 'left.txt']);
  git(left.worktreePath, ['commit', '-m', 'left session']);
  writeFileSync(join(right.worktreePath, 'right.txt'), 'right\n');
  git(right.worktreePath, ['add', '--', 'right.txt']);
  git(right.worktreePath, ['commit', '-m', 'right session']);
  writeFileSync(join(queuePath, 'queue.txt'), 'queue\n');
  git(queuePath, ['add', '--', 'queue.txt']);
  git(queuePath, ['commit', '-m', 'queue run']);

  assert.notEqual(left.worktreePath, right.worktreePath);
  assert.match(left.worktreePath, /[\\/]sessions[\\/]/);
  assert.ok(relative(root, left.worktreePath).startsWith('..'));
  assert.doesNotMatch(relative(root, left.worktreePath), /dependency-pool/);
  assert.doesNotMatch(relative(root, right.worktreePath), /dependency-pool/);
  assert.equal(git(root, ['rev-parse', 'HEAD']), baseline);
  assert.equal(git(root, ['status', '--porcelain']), '');
  assert.equal(git(root, ['show', `${left.branch}:left.txt`]), 'left');
  assert.equal(git(root, ['show', `${right.branch}:right.txt`]), 'right');
  assert.equal(git(root, ['show', 'run/q99:queue.txt']), 'queue');

  const endedLeft = await endSessionWorktree({ projectRoot: root, sessionId: 'left', kind: 'external-agent' });
  const endedRight = await endSessionWorktree({ projectRoot: root, sessionId: 'right', kind: 'external-agent' });
  assert.equal(endedLeft.ok, true);
  assert.equal(endedRight.ok, true);
  assert.equal(endedLeft.branchDeleted, false, 'unmerged session work must remain addressable');
  assert.equal(endedRight.branchDeleted, false, 'unmerged session work must remain addressable');
  assert.match(git(root, ['rev-parse', '--verify', left.branch]), /^[0-9a-f]{40}$/);
  assert.match(git(root, ['rev-parse', '--verify', right.branch]), /^[0-9a-f]{40}$/);
  git(root, ['worktree', 'remove', queuePath, '--force']);
});

test('canonical dirty detection warns without blocking isolated work', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'outside-integration.txt'), 'operator edit\n');

  const session = await provisionSessionWorktree({ projectRoot: root, sessionId: 'warn', kind: 'desktop' });
  assert.equal(session.canonicalWarning.code, 'CANONICAL_DIRTY_OUTSIDE_INTEGRATION');
  assert.deepEqual(session.canonicalWarning.paths, ['outside-integration.txt']);
  assert.equal(existsSync(session.worktreePath), true);

  const ended = await endSessionWorktree({ projectRoot: root, sessionId: 'warn', kind: 'desktop' });
  assert.equal(ended.ok, true);
  assert.equal(ended.canonicalWarning.code, 'CANONICAL_DIRTY_OUTSIDE_INTEGRATION');
  assert.equal(existsSync(join(root, 'outside-integration.txt')), true);
});

test('MCP re-admission at the destructive boundary retains the session worktree', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionId = 'boundary-race';
  const session = await provisionSessionWorktree({ projectRoot: root, sessionId, kind: 'external-agent' });
  const fence = createMcpSessionEvictionFence();
  fence.markLive(sessionId);
  const lease = fence.beginCleanup(fence.captureEviction(sessionId));
  let admission = null;

  const ended = await endSessionWorktree({
    projectRoot: root,
    sessionId,
    kind: 'external-agent',
    shouldContinue: () => lease.isCurrent(),
    enterDestructive: () => {
      // Deterministically place re-admission after inventory but immediately
      // before the sanctioned worktree-removal authority is entered.
      admission = fence.markLive(sessionId);
      return lease.enterDestructive();
    },
  });

  assert.equal(ended.ok, false);
  assert.equal(ended.reason, 'session-reactivated');
  assert.equal(ended.phase, 'before-removal');
  assert.equal(existsSync(session.worktreePath), true);
  let admissionSettled = false;
  admission.waitForCleanup.then(() => { admissionSettled = true; });
  await Promise.resolve();
  assert.equal(admissionSettled, false, 're-admission waits until cleanup releases its fence');
  lease.finish();
  await admission.waitForCleanup;
  assert.equal(admissionSettled, true);

  const finalCleanup = await endSessionWorktree({ projectRoot: root, sessionId, kind: 'external-agent' });
  assert.equal(finalCleanup.ok, true);
  assert.equal(finalCleanup.removed, true);
});

test('explicit MCP DELETE serializes stale-id provisioning after committed removal', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionId = 'delete-reprovision-race';
  const original = await provisionSessionWorktree({ projectRoot: root, sessionId, kind: 'external-agent' });
  const fence = createMcpSessionEvictionFence();
  fence.markLive(sessionId);
  const lease = fence.beginCleanup(fence.captureEviction(sessionId));
  let destructiveEntered = false;
  let admission = null;
  let reprovisionStarted = false;
  let reprovision = null;

  const ended = await endSessionWorktree({
    projectRoot: root,
    sessionId,
    kind: 'external-agent',
    shouldContinue: () => lease.isCurrent(),
    enterDestructive: () => {
      destructiveEntered = lease.enterDestructive();
      return destructiveEntered;
    },
    runGit: async (cwd, args) => {
      if (destructiveEntered && !admission) {
        // This is the first awaited Git boundary after DELETE committed to
        // removal. Model a stale-id POST arriving and trying to provision.
        admission = fence.markLive(sessionId);
        reprovision = admission.waitForCleanup.then(async () => {
          reprovisionStarted = true;
          return provisionSessionWorktree({ projectRoot: root, sessionId, kind: 'external-agent' });
        });
      }
      return gitResult(cwd, args);
    },
  });

  assert.equal(ended.ok, true);
  assert.equal(ended.removed, true);
  assert.ok(admission, 'the stale-id POST race was injected after removal committed');
  assert.equal(existsSync(original.worktreePath), false);
  await Promise.resolve();
  assert.equal(reprovisionStarted, false, 'POST cannot provision while DELETE owns the removal lease');

  lease.finish();
  const reactivated = await reprovision;
  assert.equal(reprovisionStarted, true);
  assert.equal(reactivated.worktreePath, original.worktreePath);
  assert.equal(existsSync(reactivated.worktreePath), true);

  const finalCleanup = await endSessionWorktree({ projectRoot: root, sessionId, kind: 'external-agent' });
  assert.equal(finalCleanup.ok, true);
  assert.equal(finalCleanup.removed, true);
});

test('same-session provisioning waits for concurrent cleanup and returns a surviving worktree', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionId = 'start-end-serialization';
  const original = await provisionSessionWorktree({ projectRoot: root, sessionId, kind: 'external-agent' });
  const inventoryEntered = deferred();
  const releaseInventory = deferred();
  let paused = false;

  const ending = endSessionWorktree({
    projectRoot: root,
    sessionId,
    kind: 'external-agent',
    runGit: async (cwd, args) => {
      if (!paused && cwd === original.worktreePath && args[0] === 'status') {
        paused = true;
        inventoryEntered.resolve();
        await releaseInventory.promise;
      }
      return gitResult(cwd, args);
    },
  });
  await inventoryEntered.promise;

  let provisioningSettled = false;
  const provisioning = provisionSessionWorktree({
    projectRoot: root,
    sessionId,
    kind: 'external-agent',
  }).then(result => {
    provisioningSettled = true;
    return result;
  });
  await Promise.resolve();
  const settledBeforeCleanup = provisioningSettled;
  releaseInventory.resolve();

  const [ended, restarted] = await Promise.all([ending, provisioning]);
  assert.equal(settledBeforeCleanup, false, 'provisioning must not reuse a path while its cleanup owns the session');
  assert.equal(ended.ok, true);
  assert.equal(ended.removed, true);
  assert.equal(restarted.worktreePath, original.worktreePath);
  assert.equal(existsSync(restarted.worktreePath), true, 'the path returned to the new caller must survive cleanup');
  assert.equal(existsSync(join(restarted.worktreePath, SESSION_OWNER_MARKER)), true);
  assert.equal(git(restarted.worktreePath, ['rev-parse', '--is-inside-work-tree']), 'true');

  const finalCleanup = await endSessionWorktree({ projectRoot: root, sessionId, kind: 'external-agent' });
  assert.equal(finalCleanup.ok, true);
  assert.equal(finalCleanup.removed, true);
});

test('Windows-style disowned empty remainder is reclaimed and never reused as a session worktree', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionId = 'windows-empty-orphan';
  const original = await provisionSessionWorktree({ projectRoot: root, sessionId, kind: 'external-agent' });
  let simulatedPartialRemoval = false;

  const ended = await endSessionWorktree({
    projectRoot: root,
    sessionId,
    kind: 'external-agent',
    runGit: async (cwd, args) => {
      if (!simulatedPartialRemoval && args[0] === 'worktree' && args[1] === 'remove') {
        simulatedPartialRemoval = true;
        const removed = await gitResult(cwd, args);
        assert.equal(removed.ok, true, removed.stderr || removed.stdout);
        // Model Windows Git deleting the registration and every file, then
        // failing only its final directory removal because another handle is open.
        rmSync(original.worktreePath, { recursive: true, force: true });
        mkdirSync(original.worktreePath, { recursive: true });
        return {
          ok: false,
          status: 1,
          stdout: '',
          stderr: 'simulated Windows final-directory removal failure',
        };
      }
      return gitResult(cwd, args);
    },
  });

  assert.equal(simulatedPartialRemoval, true);
  assert.equal(ended.ok, true, ended.error || ended.reason);
  assert.equal(ended.removed, true);
  assert.equal(existsSync(original.worktreePath), false, 'the empty disowned remainder must be reclaimed in the same cleanup');

  const restarted = await provisionSessionWorktree({ projectRoot: root, sessionId, kind: 'external-agent' });
  assert.equal(restarted.reused, false, 'a cached empty directory must never be returned as a reusable worktree');
  assert.equal(existsSync(join(restarted.worktreePath, '.git')), true);
  assert.equal(existsSync(join(restarted.worktreePath, SESSION_OWNER_MARKER)), true);
  assert.equal(git(restarted.worktreePath, ['rev-parse', '--is-inside-work-tree']), 'true');

  const finalCleanup = await endSessionWorktree({ projectRoot: root, sessionId, kind: 'external-agent' });
  assert.equal(finalCleanup.ok, true);
  assert.equal(finalCleanup.removed, true);
});

test('session path identity is stable and separate from dependency-pool capacity', () => {
  const root = fixture();
  try {
    const path = sessionWorktreePath(root, 'desktop', 'stable-id');
    assert.match(path, /[\\/]sessions[\\/]desktop-/);
    assert.doesNotMatch(relative(root, path), /(?:^|[\\/])dependency-pool(?:[\\/]|$)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('generated agent rules distinguish direct work from automatic MCP sessions', () => {
  const content = _buildProjectRuleContent({
    name: 'Fixture',
    path: '/fixture/project',
    context_dir: 'context',
  }, '/fixture/project', 'fixture');
  assert.match(content, /Direct desktop or CLI work may use a feature branch in the current checkout/);
  assert.match(content, /MCP repository writes automatically reuse one task worktree/);
  assert.match(content, /do not call `orbit_start_worktree_session`/);
  assert.match(content, /orbit_start_worktree_session/);
});

test('#8351 recovery uses the existing cleanup lock, retains live/dirty/failed cleanup and never deletes the branch', async t => {
  const root = fixture();
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const sessionId='operator-recovery-fixture';
  const provisioned=await provisionSessionWorktree({projectRoot:root,sessionId,kind:'external-agent'});
  const record={...provisioned,workspaceId:sessionId};
  const inspected=await inspectSessionWorktree({record});
  assert.equal(inspected.ok,true,JSON.stringify(inspected));
  let ended=0;
  const options={projectRoot:root,sessionId,kind:'external-agent',operatorRecovery:true,expectedWorktreePath:record.worktreePath,
    runGit:async (cwd,args,options)=>{
      assert.notDeepEqual(args,['worktree','prune'],'selected recovery must not globally prune registrations');
      return gitResult(cwd,args,options);
    },
    validateBeforeCleanup:async()=>({ok:true}),onCleanupSuccess:()=>{ended++;}};
  const live=await endSessionWorktree({...options,detectProcesses:async()=>({processes:[{pid:123,source:'fixture'}],diagnostics:[]})});
  assert.equal(live.reason,'session-processes-live'); assert.equal(ended,0);
  const unavailable=await endSessionWorktree({...options,detectProcesses:async()=>({processes:[],diagnostics:['process scan unavailable']})});
  assert.equal(unavailable.reason,'session-processes-unverifiable'); assert.equal(ended,0);
  const marker=join(record.worktreePath,SESSION_OWNER_MARKER);
  writeFileSync(join(record.worktreePath,'dirty.txt'),'preserve this byte');
  const dirty=await endSessionWorktree({...options,detectProcesses:async()=>({processes:[],diagnostics:[]})});
  assert.equal(dirty.reason,'session-has-uncommitted-changes'); assert.equal(ended,0);
  git(record.worktreePath,['add','dirty.txt']); git(record.worktreePath,['commit','-m','preserved fixture work']);
  git(root,['worktree','lock',record.worktreePath]);
  const failed=await endSessionWorktree({...options,detectProcesses:async()=>({processes:[],diagnostics:[]})});
  assert.equal(failed.ok,false); assert.equal(failed.retained,true); assert.equal(ended,0);
  assert.equal(existsSync(marker),true);
  git(root,['worktree','unlock',record.worktreePath]);
  const head=git(root,['rev-parse',record.branch]);
  const cleaned=await endSessionWorktree({...options,detectProcesses:async()=>({processes:[],diagnostics:[]})});
  assert.equal(cleaned.ok,true,JSON.stringify(cleaned)); assert.equal(ended,1);
  assert.equal(cleaned.branchDeleted,false); assert.equal(existsSync(record.worktreePath),false);
  assert.equal(git(root,['rev-parse',record.branch]),head);
});

test('#8351 recovery revalidates after process inspection while the lifecycle lease excludes provisioning', async t => {
  const root=fixture(); t.after(()=>rmSync(root,{recursive:true,force:true}));
  const sessionId='operator-recovery-race';
  const record=await provisionSessionWorktree({projectRoot:root,sessionId,kind:'external-agent'});
  const scanning=deferred(),release=deferred(); let valid=true; let provisionSettled=false;
  const ending=endSessionWorktree({projectRoot:root,sessionId,kind:'external-agent',operatorRecovery:true,expectedWorktreePath:record.worktreePath,
    validateBeforeCleanup:async()=>valid ? {ok:true} : {ok:false,retained:true,reason:'preview-changed-under-lock'},
    detectProcesses:async()=>{scanning.resolve();await release.promise;return {processes:[],diagnostics:[]};}});
  await scanning.promise;
  const provisioning=provisionSessionWorktree({projectRoot:root,sessionId,kind:'external-agent'}).then(result=>{provisionSettled=true;return result;});
  await Promise.resolve(); assert.equal(provisionSettled,false);
  valid=false;release.resolve();
  const result=await ending;
  assert.equal(result.reason,'preview-changed-under-lock'); assert.equal(existsSync(record.worktreePath),true);
  await provisioning;
  const cleaned=await endSessionWorktree({projectRoot:root,sessionId,kind:'external-agent',operatorRecovery:true,expectedWorktreePath:record.worktreePath,
    validateBeforeCleanup:async()=>({ok:true}),detectProcesses:async()=>({processes:[],diagnostics:[]})});
  assert.equal(cleaned.ok,true,JSON.stringify(cleaned));
});
