import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { once } from 'node:events';
import { spawn, execFileSync } from '../src/managed-child-process.js';
import { join, resolve } from 'node:path';

import { getDatabase } from '../src/db-driver.js';
import { ensureSelfBuildSchema } from '../src/self-build-schema.js';
import {
  createProcessIdentity,
  captureSelfBuildProcessIdentity,
  DEFAULT_BUILD_TIMEOUT_MS,
  getReleaseHostIdentity,
  inspectOwnedProcessTree,
} from '../src/modules/release-self-build.js';
import {
  reconcileOrphanedSelfBuilds,
  terminateOrphanedSelfBuild,
} from '../src/modules/orphaned-self-builds.js';
import {
  _activeReleaseBuildsForTests,
  cancelReleaseBuild,
} from '../src/modules/build-runner.js';
import {
  _liveWorktreeProcessInternals,
  terminateLiveProcessesRootedInWorktree,
} from '../src/live-worktree-processes.js';

const testRoot = join(resolve('.'), '.orbit', 'tmp', `self-build-orphan-7810-${process.pid}`);
const hostIdentity = getReleaseHostIdentity();

mkdirSync(testRoot, { recursive: true });

test.afterEach(() => {
  _activeReleaseBuildsForTests.clear();
});

test.after(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

function openFixture(name) {
  const db = getDatabase(join(testRoot, `${name}.db`));
  ensureSelfBuildSchema(db);
  db.exec(`
    CREATE TABLE builds (
      id INTEGER PRIMARY KEY,
      project TEXT,
      status TEXT,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE TABLE release_build_locks (
      lock_key TEXT PRIMARY KEY,
      host_identity TEXT NOT NULL,
      capability TEXT NOT NULL,
      owner_build_id TEXT NOT NULL UNIQUE,
      acquired_at TEXT NOT NULL
    );
  `);
  return db;
}

function insertBuild(db, {
  buildId = 'self-7810',
  legacyBuildId = 7810,
  phase = 'building',
  pid = 78101,
  startedAt = 'owner-start-7810',
  worktreePath = join(testRoot, buildId, 'worktree'),
} = {}) {
  mkdirSync(worktreePath, { recursive: true });
  db.prepare(`
    INSERT INTO builds (id, project, status, started_at, finished_at)
    VALUES (?, 'orbit', 'running', 'started', NULL)
  `).run(legacyBuildId);
  db.prepare(`
    INSERT INTO self_builds (
      build_id, legacy_build_id, project, phase, source_ref, host_platform,
      host_identity, requested_target, worktree_path, process_pid,
      process_started_at, process_identity, process_group_or_job_id, created_at
    ) VALUES (
      @build_id, @legacy_build_id, 'orbit', @phase, 'HEAD', @host_platform,
      @host_identity, 'win', @worktree_path, @process_pid,
      @process_started_at, @process_identity, @process_group_or_job_id, 'created'
    )
  `).run({
    build_id: buildId,
    legacy_build_id: legacyBuildId,
    phase,
    host_platform: process.platform,
    host_identity: hostIdentity,
    worktree_path: worktreePath,
    process_pid: pid,
    process_started_at: startedAt,
    process_identity: createProcessIdentity(pid, startedAt, hostIdentity),
    process_group_or_job_id: `tree-root:${pid}`,
  });
  db.prepare(`
    INSERT INTO release_build_locks (lock_key, host_identity, capability, owner_build_id, acquired_at)
    VALUES (?, ?, 'orbit-release-build', ?, 'acquired')
  `).run(`${hostIdentity}:orbit-release-build`, hostIdentity, buildId);
  return { buildId, legacyBuildId, worktreePath, pid };
}

function cleanupStub() {
  return Promise.resolve({ ok: true, cleaned: true });
}

test('Cancel reaps reparented worktree children after proving the isolated owner is dead', async () => {
  const db = openFixture('dead-owner');
  try {
    const fixture = insertBuild(db);
    const calls = [];
    const result = await cancelReleaseBuild(fixture.legacyBuildId, {
      db,
      platform: process.platform,
      inspectOwnership: async () => ({ verdict: 'unknown', reason: 'recorded_root_not_running' }),
      detectWorktreeProcesses: async ({ worktreePath }) => ({
        processes: [{ pid: 78102, parentPid: 1, cwd: worktreePath, source: 'lsof-cwd' }],
        diagnostics: [],
      }),
      terminateWorktreeProcesses: async request => {
        calls.push(request);
        return { ok: true, terminated: [78102], processes: [] };
      },
      cleanupOrphanWorktree: cleanupStub,
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(calls[0].expectedPids, [78102]);
    const row = db.prepare('SELECT * FROM self_builds WHERE build_id = ?').get(fixture.buildId);
    assert.equal(row.phase, 'cancelled');
    assert.ok(row.cancellation_requested_at);
    assert.ok(row.cancellation_confirmed_at);
    assert.match(row.terminal_failure_reason, /^orphaned_owner:operator_cancel:recorded_root_not_running$/);
    assert.equal(db.prepare('SELECT status FROM builds WHERE id = ?').get(fixture.legacyBuildId).status, 'cancelled');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM release_build_locks').get().count, 0);
  } finally {
    db.close();
  }
});

test('Cancel visibly refuses a build owned by another live Orbit session', async () => {
  const db = openFixture('live-owner');
  try {
    const fixture = insertBuild(db, { buildId: 'self-live-7810', legacyBuildId: 7811 });
    let scanned = false;
    const result = await cancelReleaseBuild(fixture.legacyBuildId, {
      db,
      inspectOwnership: async () => ({ verdict: 'owned', reason: 'enumerated_tree_members_owned' }),
      detectWorktreeProcesses: async () => { scanned = true; return { processes: [], diagnostics: [] }; },
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'owner-still-alive');
    assert.match(result.error, /Another live Orbit session/);
    assert.equal(scanned, false);
    const row = db.prepare('SELECT * FROM self_builds WHERE build_id = ?').get(fixture.buildId);
    assert.equal(row.phase, 'building');
    assert.equal(row.cancellation_requested_at, null);
  } finally {
    db.close();
  }
});

test('Cancel fails closed when owner death cannot be verified', async () => {
  const db = openFixture('unknown-owner');
  try {
    const fixture = insertBuild(db, { buildId: 'self-unknown-7810', legacyBuildId: 7814 });
    let terminated = false;
    const result = await cancelReleaseBuild(fixture.legacyBuildId, {
      db,
      inspectOwnership: async () => ({ verdict: 'unknown', reason: 'process_enumeration_failed:access denied' }),
      terminateWorktreeProcesses: async () => { terminated = true; return { ok: true }; },
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'owner-liveness-unknown');
    assert.match(result.error, /could not prove.*owner is dead/i);
    assert.equal(terminated, false);
    assert.equal(db.prepare('SELECT phase FROM self_builds WHERE build_id = ?').get(fixture.buildId).phase, 'building');
  } finally {
    db.close();
  }
});

test('a reused recorded PID proves the old owner dead and permits orphan cleanup', async () => {
  const db = openFixture('pid-reuse');
  try {
    const fixture = insertBuild(db, { buildId: 'self-reused-7810', legacyBuildId: 7812 });
    const result = await terminateOrphanedSelfBuild({
      db,
      buildId: fixture.buildId,
      hostIdentity,
      inspectOwnership: async () => ({ verdict: 'mismatch', reason: 'recorded_root_identity_mismatch' }),
      detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
      terminateWorktreeProcesses: async () => ({ ok: true, terminated: [], processes: [] }),
      cleanupWorktree: cleanupStub,
    });

    assert.equal(result.status, 'cancelled');
    assert.match(result.terminal.terminal_failure_reason, /recorded_root_identity_mismatch/);
  } finally {
    db.close();
  }
});

test('periodic reconciliation reclaims a dead build with no worktree processes', async () => {
  const db = openFixture('reconcile');
  try {
    const fixture = insertBuild(db, { buildId: 'self-stale-7810', legacyBuildId: 7813 });
    const reaped = [];
    const records = await reconcileOrphanedSelfBuilds({
      db,
      hostIdentity,
      source: 'test_reconciliation',
      inspectOwnership: async () => ({ verdict: 'unknown', reason: 'recorded_root_not_running' }),
      detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
      terminateWorktreeProcesses: async request => {
        reaped.push(...request.expectedPids);
        return { ok: true, terminated: request.expectedPids, processes: [] };
      },
      cleanupWorktree: cleanupStub,
    });

    assert.deepEqual(reaped, []);
    assert.equal(records[0].status, 'interrupted');
    const row = db.prepare('SELECT * FROM self_builds WHERE build_id = ?').get(fixture.buildId);
    assert.equal(row.phase, 'interrupted');
    assert.ok(row.cancellation_requested_at);
    assert.ok(row.cancellation_confirmed_at);
    assert.match(row.terminal_failure_reason, /^orphaned_owner:test_reconciliation:/);
    assert.equal(db.prepare('SELECT status FROM builds WHERE id = ?').get(fixture.legacyBuildId).status, 'failed');
  } finally {
    db.close();
  }
});

for (const reason of ['recorded_root_identity_mismatch', 'recorded_root_not_running']) {
  test(`hourly reconciliation skips live worktree processes after ${reason}`, async () => {
    const db = openFixture(`live-tree-${reason}`);
    try {
      const fixture = insertBuild(db);
      const logs = [];
      const records = await reconcileOrphanedSelfBuilds({
        db, hostIdentity, source: 'hourly_reconciliation', log: line => logs.push(line),
        inspectOwnership: async () => ({ verdict: reason.endsWith('mismatch') ? 'mismatch' : 'unknown', reason }),
        detectWorktreeProcesses: async () => ({ processes: [{ pid: 78104 }], diagnostics: [] }),
        terminateWorktreeProcesses: async () => assert.fail('live build must never be killed'),
        cleanupWorktree: async () => assert.fail('live worktree must never be removed'),
      });
      assert.equal(records[0].code, 'owner-liveness-unknown');
      assert.equal(records[0].ownerEvidence.verdict, 'unknown');
      const row = db.prepare('SELECT * FROM self_builds').get();
      assert.equal(row.phase, 'building');
      assert.equal(row.cancellation_requested_at, null);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM release_build_locks').get().count, 1);
      assert.ok(logs.some(line => line.includes('outcome=owner-liveness-unknown reason=live_worktree_processes action=skip')));
    } finally { db.close(); }
  });
}

test('recent build output protects a mismatched root until the existing runtime budget elapses', async () => {
  const db = openFixture('recent-log');
  try {
    const fixture = insertBuild(db);
    db.exec('ALTER TABLE builds ADD COLUMN log_path TEXT');
    const logPath = join(testRoot, 'active-build.log');
    writeFileSync(logPath, 'signing installer');
    const written = 1_000_000_000_000;
    utimesSync(logPath, written / 1000, written / 1000);
    db.prepare('UPDATE builds SET log_path = ?').run(logPath);
    const options = {
      db, hostIdentity, source: 'hourly_reconciliation',
      inspectOwnership: async () => ({ verdict: 'mismatch', reason: 'recorded_root_identity_mismatch' }),
      detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
      terminateWorktreeProcesses: async () => ({ ok: true, terminated: [], processes: [] }),
      cleanupWorktree: cleanupStub,
    };
    const recent = await reconcileOrphanedSelfBuilds({ ...options, now: () => written + DEFAULT_BUILD_TIMEOUT_MS });
    assert.equal(recent[0].ownerEvidence.reason, 'recent_build_log');
    assert.equal(db.prepare('SELECT phase FROM self_builds').get().phase, 'building');
    const expired = await reconcileOrphanedSelfBuilds({ ...options, now: () => written + DEFAULT_BUILD_TIMEOUT_MS + 1 });
    assert.equal(expired[0].status, 'interrupted');
  } finally { db.close(); }
});

for (const scan of [
  async () => ({ processes: [], diagnostics: [{ error: 'access denied' }] }),
  async () => { throw new Error('scan unavailable'); },
]) {
  test('failed activity inspection refuses cancellation before any phase transition', async () => {
    const db = openFixture(`uncertain-${scan.toString().includes('throw')}`);
    try {
      const fixture = insertBuild(db);
      const result = await terminateOrphanedSelfBuild({
        db, buildId: fixture.buildId, hostIdentity, terminalPhase: 'interrupted',
        inspectOwnership: async () => ({ verdict: 'mismatch', reason: 'recorded_root_identity_mismatch' }),
        detectWorktreeProcesses: scan,
        terminateWorktreeProcesses: async () => assert.fail('uncertain activity must never be killed'),
      });
      assert.equal(result.code, 'owner-liveness-unknown');
      assert.equal(db.prepare('SELECT phase FROM self_builds').get().phase, 'building');
    } finally { db.close(); }
  });
}

test('Windows launch identity uses OS creation evidence and never fabricates a fallback', async () => {
  const creation = 'os-creation-marker';
  const identity = await captureSelfBuildProcessIdentity(4100, {
    platform: 'win32', hostIdentity,
    inspectWindows: async (pid, options) => {
      assert.equal(pid, 4100);
      assert.equal(options.cache, false);
      return { pid, startedAt: creation };
    },
    processStartMarker: () => assert.fail('sync Windows marker must not be used'),
  });
  assert.equal(identity.process_started_at, creation);
  assert.equal(identity.process_identity, createProcessIdentity(4100, creation, hostIdentity));
  for (const inspectWindows of [async () => null, async () => { throw new Error('unavailable'); }]) {
    const unknown = await captureSelfBuildProcessIdentity(4100, { platform: 'win32', inspectWindows });
    assert.equal(unknown.process_started_at, null);
    assert.equal(unknown.process_identity, null);
  }
});

test('a cmd-chained build records the lifetime root and matches its live tree', { skip: process.platform !== 'win32' }, async () => {
  const script = join(testRoot, 'chain-build.cjs');
  writeFileSync(script, 'console.log("BUILD_READY"); setInterval(() => {}, 1000);');
  const gate = join(testRoot, 'chain-gate.cjs');
  writeFileSync(gate, 'console.log("release-tests-passed");');
  writeFileSync(join(testRoot, 'chain-build.cmd'), `@echo off\r\n"${process.execPath}" "${gate}" && "${process.execPath}" "${script}"\r\n`);
  const child = spawn(process.env.ComSpec || 'cmd.exe', [
    '/d', '/c', 'chain-build.cmd',
  ], { cwd: testRoot, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    let output = '';
    await new Promise((resolveReady, rejectReady) => {
      child.stdout.on('data', chunk => {
        output += chunk;
        if (output.includes('BUILD_READY')) resolveReady();
      });
      child.once('error', rejectReady);
      child.once('exit', code => rejectReady(new Error(`chain exited before inspection: ${code}; ${output}; ${stderr}`)));
    });
    assert.match(output, /release-tests-passed/);
    assert.match(output, /BUILD_READY/);
    const identity = await captureSelfBuildProcessIdentity(child.pid);
    assert.equal(identity.process_pid, child.pid);
    assert.ok(identity.process_started_at);
    const evidence = await inspectOwnedProcessTree({ ...identity, host_platform: 'win32', host_identity: hostIdentity });
    assert.equal(evidence.verdict, 'owned', evidence.reason);
    assert.ok(evidence.members.length >= 2, 'cmd root and long-lived build child must both be owned');
  } finally {
    if (child.exitCode === null) {
      execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    }
    await closed;
  }
});

test('Win32 process discovery includes worktree argv and taskkill confirms the tree is gone', async () => {
  const worktreePath = 'C:\\Orbit Builds\\self-7810\\worktree';
  const rows = JSON.stringify([
    {
      ProcessId: 78105,
      Name: 'node.exe',
      ExecutablePath: 'C:\\Program Files\\nodejs\\node.exe',
      CommandLine: `node "${worktreePath}\\scripts\\build.mjs"`,
      CreationDate: 'owner-start',
    },
    {
      ProcessId: 78106,
      Name: 'node.exe',
      ExecutablePath: 'C:\\Program Files\\nodejs\\node.exe',
      CommandLine: 'node C:\\unrelated\\build.mjs',
      CreationDate: 'unrelated-start',
    },
  ]);
  const parsed = _liveWorktreeProcessInternals.parseWindowsProcesses(rows, worktreePath, true);
  assert.deepEqual(parsed.map(row => row.pid), [78105]);
  assert.equal(parsed[0].source, 'windows-process-argv');

  let alive = true;
  const commands = [];
  const result = await terminateLiveProcessesRootedInWorktree({
    worktreePath,
    expectedPids: [78105],
    platform: 'win32',
    includeCommandLine: true,
    execFileImpl(command, args, _options, callback) {
      commands.push([command, ...args]);
      if (command === 'powershell.exe') {
        callback(null, alive ? rows : '[]', '');
        return;
      }
      if (command === 'taskkill.exe') {
        alive = false;
        callback(null, 'SUCCESS', '');
        return;
      }
      callback(new Error(`unexpected command: ${command}`), '', '');
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.terminated, [78105]);
  assert.ok(commands.some(command => command.join(' ') === 'taskkill.exe /PID 78105 /T /F'));
});

test('POSIX argv discovery catches reparented worktree processes', () => {
  const worktreePath = '/tmp/orbit release/self-7810/worktree';
  const parsed = _liveWorktreeProcessInternals.parsePsCommands(`
78107 1 node "/tmp/orbit release/self-7810/worktree/scripts/build.mjs"
78108 1 node /tmp/unrelated/build.mjs
`, worktreePath, 'darwin');
  assert.deepEqual(parsed.map(row => row.pid), [78107]);
  assert.equal(parsed[0].parentPid, 1);
  assert.equal(parsed[0].source, 'ps-argv');
});
