// Phase 0 contract tests — worktree isolation (design v2).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RUN_LIFECYCLE_STATES as S,
  RUN_LIFECYCLE_TRANSITIONS,
  isValidLifecycleTransition,
  SWEEP_CANDIDATE_STATES,
  ACTIVE_QUEUE_STATUSES,
  reservationOccupiesCapacity,
  runBranchNameForRow,
  buildRunOwnershipRecord,
  validateRunOwnershipRecord,
  buildIntegrationResult,
  buildConflictArtifact,
  normalizeWorktreeConfig,
  validateDeclaredNativeModulesInstalled,
  normalizeResolvedNativeRuntimeIdentity,
  normalizeNativeDependencyFingerprint,
  attachNativeVerificationResult,
  NATIVE_VERIFIER_SPEC_VERSION,
  NATIVE_VERIFIED_AVAILABLE_TRANSITION,
  ISOLATION_MODES,
  canonicalRefForBranch,
  resolveBaselineCommit,
  buildCasRefUpdateArgs,
} from '../src/worktree-isolation-contracts.js';

// ── identity ──
test('run branches key on the stable row id, never the prompt number', () => {
  assert.equal(runBranchNameForRow(9599), 'run/q9599');
  assert.equal(runBranchNameForRow('9599'), 'run/q9599'); // SQLite row ids arrive as strings
  assert.throws(() => runBranchNameForRow(0));
  assert.throws(() => runBranchNameForRow('abc'));
});

test('ownership record builds frozen, complete, and validates round-trip', () => {
  const rec = buildRunOwnershipRecord({
    queueRowId: 9599,
    canonicalRef: 'refs/heads/master',
    baselineCommit: '718472f2aaaa',
    worktreePath: '.worktrees/run-q9599',
  });
  assert.equal(rec.runBranch, 'run/q9599');
  assert.match(rec.runToken, /^run-[0-9a-f-]{36}$/);
  assert.ok(Object.isFrozen(rec));
  assert.deepEqual(validateRunOwnershipRecord(rec), { ok: true });
});

test('ownership record refuses partial identity (the MISSING_CANONICAL_IDENTITY class)', () => {
  assert.throws(() => buildRunOwnershipRecord({ queueRowId: 9599, canonicalRef: 'master', baselineCommit: 'x', worktreePath: 'p' }));
  assert.throws(() => buildRunOwnershipRecord({ queueRowId: 9599, canonicalRef: 'refs/heads/master', baselineCommit: 'nothex', worktreePath: 'p' }));
  assert.throws(() => buildRunOwnershipRecord({ queueRowId: 9599, canonicalRef: 'refs/heads/master', baselineCommit: 'abc1234', worktreePath: '' }));
});

// ── lifecycle ──
test('every declared state has a transition entry and terminal states are closed', () => {
  for (const st of Object.values(S)) assert.ok(Array.isArray(RUN_LIFECYCLE_TRANSITIONS[st]), `missing transitions for ${st}`);
  assert.deepEqual(RUN_LIFECYCLE_TRANSITIONS[S.CLEANED], []);
});

test('happy path transitions are legal; skips are not', () => {
  assert.ok(isValidLifecycleTransition(S.PROVISIONING, S.READY));
  assert.ok(isValidLifecycleTransition(S.READY, S.RUNNING));
  assert.ok(isValidLifecycleTransition(S.RUNNING, S.FINALIZING));
  assert.ok(isValidLifecycleTransition(S.FINALIZING, S.INTEGRATED));
  assert.ok(isValidLifecycleTransition(S.INTEGRATED, S.CLEANED));
  assert.ok(!isValidLifecycleTransition(S.PROVISIONING, S.INTEGRATED));
  assert.ok(!isValidLifecycleTransition(S.CLEANED, S.RUNNING));
  assert.ok(!isValidLifecycleTransition(S.RUNNING, S.INTEGRATED)); // must pass finalizing
});

test('crash-reachability: cleanup-pending reachable from every active state; sweep collects it', () => {
  for (const st of [S.PROVISIONING, S.READY, S.RUNNING, S.FINALIZING, S.CONFLICT]) {
    assert.ok(isValidLifecycleTransition(st, S.CLEANUP_PENDING), `${st} → cleanup-pending`);
  }
  // Residue is a CLEANUP obligation, so the sweep collects it. It is not a
  // capacity fact, and there is no longer any state list capacity can consult.
  assert.ok(SWEEP_CANDIDATE_STATES.includes(S.CLEANUP_PENDING));
  assert.ok(!SWEEP_CANDIDATE_STATES.includes(S.CLEANED));
});

// ── derived occupancy ──
test('occupancy is derived from the queue row and owner liveness, never a stored state', () => {
  const dead = () => false;
  const alive = () => true;
  // Live run: non-terminal row, live owner.
  assert.equal(reservationOccupiesCapacity({ queueStatus: 'running', ownerPid: 4242 }, { isAlive: alive }), true);
  // Terminal row — inert no matter how alive the pid looks.
  for (const status of ['failed', 'cancelled', 'completed', 'partial', 'superseded', '']) {
    assert.equal(reservationOccupiesCapacity({ queueStatus: status, ownerPid: 4242 }, { isAlive: alive }), false, status || '(missing row)');
  }
  // Non-terminal row whose owner is provably gone — also inert.
  assert.equal(reservationOccupiesCapacity({ queueStatus: 'running', ownerPid: 43304 }, { isAlive: dead }), false);
  // An UNKNOWN owner is not a dead owner: liveness may only evict, never admit.
  assert.equal(reservationOccupiesCapacity({ queueStatus: 'launching', ownerPid: null }, { isAlive: dead }), true);
  assert.equal(reservationOccupiesCapacity({ queueStatus: 'launching', ownerPid: 0 }, { isAlive: dead }), true);
  assert.equal(reservationOccupiesCapacity({ queueStatus: 'launching', ownerPid: 4242 }), true, 'no probe = cannot evict');
  assert.equal(
    reservationOccupiesCapacity({ queueStatus: 'running', ownerPid: 4242 }, { isAlive: () => { throw new Error('probe exploded'); } }),
    true,
    'a failed probe must never free a live slot',
  );
  assert.deepEqual([...ACTIVE_QUEUE_STATUSES].sort(),
    ['awaiting_input', 'cancel_requested', 'launching', 'needs_input', 'running'].sort());
});

// ── integration result / conflict ──
test('integration result carries the dual commit identity', () => {
  const r = buildIntegrationResult({
    implementationCommit: 'F4F9DC18',
    integrationCommit: 'abc123400',
    canonicalRef: 'refs/heads/master',
  });
  assert.equal(r.implementationCommit, 'f4f9dc18');
  assert.notEqual(r.implementationCommit, r.integrationCommit);
});

test('conflict artifact enforces stable branch identity and non-empty paths', () => {
  assert.throws(() => buildConflictArtifact({
    queueRowId: 9598, baselineCommit: 'abc1234', currentCanonicalTip: 'def5678',
    runBranch: 'run/q9999', conflictingPaths: ['a.js'],
  }), /must match the row id/);
  assert.throws(() => buildConflictArtifact({
    queueRowId: 9598, baselineCommit: 'abc1234', currentCanonicalTip: 'def5678',
    runBranch: 'run/q9598', conflictingPaths: [],
  }), /non-empty/);
});

// ── config ──
test('null config = always-on isolation with zero dependency provisioning', () => {
  assert.deepEqual(normalizeWorktreeConfig(null), {
    isolation: 'required', dependencyMode: 'none', provision: null, prepare: null, verify: null,
    nativeRuntime: null, nativeModules: [],
  });
});

test('invalid enum values THROW instead of silently defaulting (the #5447 stringification lesson)', () => {
  assert.throws(() => normalizeWorktreeConfig({ isolation: 'yes', nativeRuntime: 'node', nativeModules: [] }));
  assert.throws(() => normalizeWorktreeConfig({ isolation: 'required', dependencyMode: 'shared-junction', nativeRuntime: 'node', nativeModules: [] }));
});

test('free-form shell strings are rejected; typed commands freeze', () => {
  assert.throws(() => normalizeWorktreeConfig({ isolation: 'required', provision: 'npm ci', nativeRuntime: 'node', nativeModules: [] }), /free-form/);
  const cfg = normalizeWorktreeConfig({
    isolation: 'required', dependencyMode: 'pool', nativeRuntime: 'node', nativeModules: [],
    provision: { command: 'npm', args: ['ci', '--ignore-scripts'] },
  });
  assert.equal(cfg.provision.command, 'npm');
  assert.ok(Object.isFrozen(cfg.provision.args));
  assert.ok(ISOLATION_MODES.includes(cfg.isolation));
});

test('one-slot worktree canaries are explicit and bounded without changing the default pool size', () => {
  const cfg = normalizeWorktreeConfig({
    isolation: 'preferred',
    dependencyMode: 'pool',
    nativeRuntime: 'node',
    nativeModules: [],
    canarySlots: 1,
    provision: { command: 'npm', args: ['ci'] },
  });
  assert.equal(cfg.canarySlots, 1);
  assert.throws(() => normalizeWorktreeConfig({
    isolation: 'preferred',
    dependencyMode: 'pool',
    nativeRuntime: 'node',
    nativeModules: [],
    canarySlots: 0,
  }), /1 through 3/);
  assert.throws(() => normalizeWorktreeConfig({
    isolation: 'preferred',
    dependencyMode: 'pool',
    nativeRuntime: 'node',
    nativeModules: [],
    canarySlots: 4,
  }), /1 through 3/);
});

test('link-mode worktree caps use maxWorktrees and reject pool-era configuration', () => {
  const cfg = normalizeWorktreeConfig({
    isolation: 'required',
    dependencyMode: 'link',
    maxWorktrees: 99,
  });
  assert.equal(cfg.maxWorktrees, 99);
  assert.throws(() => normalizeWorktreeConfig({
    isolation: 'required',
    dependencyMode: 'link',
    canarySlots: 4,
  }), /use worktree\.maxWorktrees for link mode/);
  assert.throws(() => normalizeWorktreeConfig({
    isolation: 'required',
    dependencyMode: 'pool',
    maxWorktrees: 99,
  }), /use worktree\.canarySlots for pool mode/);
  assert.throws(() => normalizeWorktreeConfig({
    isolation: 'required',
    dependencyMode: 'link',
    maxWorktrees: 0,
  }), /positive integer/);
});

test('native declarations are explicit, verifier-typed, and validated against the installed graph', () => {
  // A runtime declaration is only demanded when native modules are declared.
  assert.equal(normalizeWorktreeConfig({ isolation: 'required', nativeModules: [] }).nativeRuntime, null);
  assert.throws(() => normalizeWorktreeConfig({
    isolation: 'required',
    nativeModules: [{ name: 'node-pty', verifier: 'node-pty' }],
  }), /nativeRuntime is required/);
  assert.throws(() => normalizeWorktreeConfig({
    isolation: 'required', nativeRuntime: 'electron', nativeModules: [], inferNativeModules: true,
  }), /inference is forbidden|declaration-only/);
  assert.throws(() => normalizeWorktreeConfig({
    isolation: 'required', nativeRuntime: 'electron',
    nativeModules: [{ name: 'node-pty', verifier: 'better-sqlite3' }],
  }), /mis-declares/);

  const orbit = normalizeWorktreeConfig({
    isolation: 'preferred', dependencyMode: 'pool', nativeRuntime: 'electron',
    nativeModules: [
      { name: 'better-sqlite3', verifier: 'better-sqlite3' },
      { name: 'node-pty', verifier: 'node-pty' },
      { name: 'keytar', verifier: 'keytar' },
    ],
    provision: { command: 'npm', args: ['ci'] }, prepare: null,
  }, { installedDependencyGraph: { 'better-sqlite3': '12.8.0', 'node-pty': '1.1.0', keytar: '7.9.0' } });
  assert.equal(orbit.nativeRuntime, 'electron');
  assert.equal(orbit.nativeModules.length, 3);
  assert.throws(() => normalizeWorktreeConfig({
    isolation: 'preferred', dependencyMode: 'pool', nativeRuntime: 'electron',
    nativeModules: orbit.nativeModules,
  }, { installedDependencyGraph: { 'better-sqlite3': '12.8.0', keytar: '7.9.0' } }), /node-pty.*absent/);
  assert.throws(() => validateDeclaredNativeModulesInstalled(orbit.nativeModules, {
    'better-sqlite3': '12.8.0', keytar: '7.9.0',
  }), /node-pty.*absent/);
});

test('runtime identity is slot-local data and fingerprint remains an identity tuple, not a result flag', () => {
  const runtime = normalizeResolvedNativeRuntimeIdentity({
    type: 'electron', executable: 'C:\\slot\\node_modules\\electron\\electron.exe',
    version: '33.4.11', abi: '130', platform: 'win32', arch: 'x64',
  });
  const fingerprint = normalizeNativeDependencyFingerprint({
    lockfileHash: 'a'.repeat(64), runtime, observedAbi: '130', platform: 'win32', arch: 'x64',
    nativeModules: [
      { name: 'better-sqlite3', verifier: 'better-sqlite3', lockedVersion: '12.8.0' },
      { name: 'node-pty', verifier: 'node-pty', lockedVersion: '1.1.0' },
      { name: 'keytar', verifier: 'keytar', lockedVersion: '7.9.0' },
    ],
    prepare: { command: 'npm', args: ['run', 'rebuild'] },
    verifierSpecVersion: NATIVE_VERIFIER_SPEC_VERSION,
    verifiedNativeBinaryChecksums: [
      { name: 'better-sqlite3', path: 'node_modules/better-sqlite3/build/Release/better_sqlite3.node', sha256: 'b'.repeat(64) },
      { name: 'node-pty', path: 'node_modules/node-pty/build/Release/pty.node', sha256: 'c'.repeat(64) },
      { name: 'keytar', path: 'node_modules/keytar/build/Release/keytar.node', sha256: 'd'.repeat(64) },
    ],
  });
  assert.equal(fingerprint.runtime.executable, runtime.executable);
  assert.equal(fingerprint.nativeModules[0].lockedVersion, '12.8.0');
  assert.throws(() => normalizeNativeDependencyFingerprint({ ...fingerprint, passed: true }), /identity only/);
  const gated = attachNativeVerificationResult(fingerprint, { passed: true, checks: 3 });
  assert.equal(gated.result.passed, true);
  assert.equal(gated.fingerprint.lockfileHash, 'a'.repeat(64));
  assert.deepEqual(NATIVE_VERIFIED_AVAILABLE_TRANSITION, {
    from: 'native_verified', to: 'available', releasesIsolationHold: true,
  });
});

// ── baseline + CAS ──
test('baseline resolves once via injected git and normalizes', async () => {
  const hash = await resolveBaselineCommit({
    canonicalRef: 'master',
    cwd: 'X',
    runGit: async ({ args }) => {
      assert.deepEqual(args, ['rev-parse', 'refs/heads/master^{commit}']);
      return { status: 0, stdout: '718472F2AB12\n' };
    },
  });
  assert.equal(hash, '718472f2ab12');
});

test('baseline resolution failure throws — a run may never start with unpinned identity', async () => {
  await assert.rejects(resolveBaselineCommit({
    canonicalRef: 'master', cwd: 'X', runGit: async () => ({ status: 128, stdout: '' }),
  }));
});

test('CAS ref update REQUIRES the expected-old-value arm', () => {
  assert.deepEqual(
    buildCasRefUpdateArgs({ canonicalRef: 'master', newCommit: 'AA11BB22', expectedOldCommit: 'cc33dd44' }),
    ['update-ref', 'refs/heads/master', 'aa11bb22', 'cc33dd44'],
  );
  assert.throws(() => buildCasRefUpdateArgs({ canonicalRef: 'master', newCommit: 'aa11bb22' }), /MANDATORY/);
});

test('canonicalRefForBranch normalizes but never invents', () => {
  assert.equal(canonicalRefForBranch('master'), 'refs/heads/master');
  assert.equal(canonicalRefForBranch('refs/heads/main'), 'refs/heads/main');
  assert.throws(() => canonicalRefForBranch(''));
});

// ── isolation=disabled must never be an invalid config ───────────────────────
// Regression: Phase 1 (#5541) required nativeRuntime/nativeModules from EVERY
// config object, so the very setting used to turn isolation OFF became invalid.
// prepareRunClaimContext runs before every queue claim, so a disabled project
// threw on resume. Verified against the live config: orbit, swingbase and
// solarmonitor all threw.

test('a legacy disable-only config stays valid but no longer disables (always-on)', () => {
  // This is the exact live shape from ~/.orbit/config.json for orbit + swingbase.
  const cfg = normalizeWorktreeConfig({ isolation: 'disabled', dependencyMode: 'none' });
  assert.equal(cfg.isolation, 'required');
  assert.equal(cfg.dependencyMode, 'none');
  assert.equal(cfg.nativeRuntime, null);
  assert.deepEqual(cfg.nativeModules, []);
});

test('disabled still VALIDATES native declarations when they are present', () => {
  // Absence is tolerated; garbage is not.
  assert.throws(() => normalizeWorktreeConfig({ isolation: 'disabled', nativeRuntime: 'deno' }), /electron\|node/);
  assert.throws(() => normalizeWorktreeConfig({ isolation: 'disabled', nativeModules: 'better-sqlite3' }), /explicit array/);
  assert.throws(() => normalizeWorktreeConfig({ isolation: 'disabled', provision: 'npm ci' }), /free-form/);
  const cfg = normalizeWorktreeConfig({ isolation: 'disabled', nativeRuntime: 'electron', nativeModules: [] });
  assert.equal(cfg.nativeRuntime, 'electron');
});

test('zero-dependency configs no longer require a native runtime declaration', () => {
  // Always-on isolation must work for unconfigured/static projects: with no
  // native modules declared there is nothing a runtime declaration protects.
  assert.equal(normalizeWorktreeConfig({ isolation: 'required' }).nativeRuntime, null);
  assert.equal(normalizeWorktreeConfig({
    isolation: 'required', dependencyMode: 'none', canonicalBranch: 'master',
  }).nativeRuntime, null);
});

test('configured flow test preserves exact argv and its timeout', () => {
  const verify = { command: 'npm', args: ['run', 'test:e2e'], timeoutMs: 12345 };
  const config = normalizeWorktreeConfig({ verify });
  assert.deepEqual(config.verify, verify);
  assert.ok(Object.isFrozen(config.verify.args));
  assert.equal(normalizeWorktreeConfig({ verify: { command: 'npm' } }).verify.timeoutMs, 300_000);
  assert.throws(() => normalizeWorktreeConfig({ verify: 'npm run test:e2e' }), /worktree.verify.*free-form/);
});
