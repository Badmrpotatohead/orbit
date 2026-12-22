import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildProjectWorktreeScaffold,
  reconcileProjectWorktreeScaffold,
} from '../src/project-worktree-scaffolding.js';
import { verifyWorktreeNativeRuntime } from '../src/worktree-native-verification.js';
import { evaluateProvisioningFailureStreak } from '../src/worktree-run-isolation.js';

const root = mkdtempSync(join(tmpdir(), 'orbit-iso-recovery-5957-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

// ── Always-on: every scaffold and reconcile converges to required isolation ──

test('buildProjectWorktreeScaffold always emits required isolation (tri-state retired)', () => {
  const projectPath = join(root, 'override');
  mkdirSync(projectPath, { recursive: true });
  const managed = buildProjectWorktreeScaffold(projectPath);
  assert.equal(managed.isolation, 'required');
  // A legacy operator 'disabled' override no longer survives a rebuild.
  const rebuilt = buildProjectWorktreeScaffold(projectPath, { ...managed, isolation: 'disabled' });
  assert.equal(rebuilt.isolation, 'required');
});

test('a managed project with a legacy disabled value converges to required on reconcile', () => {
  const projectPath = join(root, 'disabled-managed');
  mkdirSync(projectPath, { recursive: true });
  const project = {
    path: projectPath,
    settings: { worktree: { ...buildProjectWorktreeScaffold(projectPath), isolation: 'disabled' } },
  };
  assert.equal(reconcileProjectWorktreeScaffold(project), true);
  assert.equal(project.settings.worktree.isolation, 'required');
  // Subsequent reloads are stable.
  assert.equal(reconcileProjectWorktreeScaffold(project), false);
  assert.equal(project.settings.worktree.managedByOrbit, true);
});

test('a garbage isolation value falls back to required, not preserved', () => {
  const projectPath = join(root, 'garbage');
  mkdirSync(projectPath, { recursive: true });
  const rebuilt = buildProjectWorktreeScaffold(projectPath, { isolation: 'banana' });
  assert.equal(rebuilt.isolation, 'required');
});

test('healing continues (pool upgrade) and converges isolation to required', () => {
  const projectPath = join(root, 'disabled-heal');
  mkdirSync(projectPath, { recursive: true });
  const project = {
    path: projectPath,
    settings: { worktree: { ...buildProjectWorktreeScaffold(projectPath), isolation: 'disabled' } },
  };
  writeFileSync(join(projectPath, 'package.json'), JSON.stringify({ name: 'x' }), 'utf8');
  writeFileSync(join(projectPath, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }), 'utf8');

  assert.equal(reconcileProjectWorktreeScaffold(project), true);
  assert.equal(project.settings.worktree.dependencyMode, 'pool');
  assert.equal(project.settings.worktree.isolation, 'required');
});

test('a managed required project stays required — no regression for the 11 healthy projects', () => {
  const projectPath = join(root, 'required-managed');
  mkdirSync(projectPath, { recursive: true });
  const project = { path: projectPath, settings: { worktree: buildProjectWorktreeScaffold(projectPath) } };
  assert.equal(reconcileProjectWorktreeScaffold(project), false);
  assert.equal(project.settings.worktree.isolation, 'required');
});

// ── Defect 1: native verification failures name the binary and the PATH ──────

function makeWorktreeWithVerifier(name) {
  const worktreePath = join(root, name);
  mkdirSync(join(worktreePath, 'scripts'), { recursive: true });
  writeFileSync(join(worktreePath, 'scripts', 'verify-worktree-native-runtime.cjs'), '// stub\n', 'utf8');
  return worktreePath;
}

test('a spawn failure names the executable and the searched PATH (no bare libc string)', () => {
  const worktreePath = makeWorktreeWithVerifier('spawn-fail');
  const worktreeConfig = { nativeRuntime: 'node', nativeModules: [{ name: 'node-pty', verifier: 'node-pty' }] };
  const spawnImpl = () => ({
    error: Object.assign(new Error('posix_spawnp failed.'), { code: 'EACCES', syscall: 'spawnSync' }),
    status: null, stdout: '', stderr: '',
  });

  assert.throws(
    () => verifyWorktreeNativeRuntime({ worktreePath, worktreeConfig, spawnImpl }),
    (err) => {
      assert.match(err.message, /could not spawn the runtime/);
      assert.match(err.message, /posix_spawnp/);
      assert.ok(err.message.includes(process.execPath), 'names the runtime executable');
      assert.match(err.message, /PATH=/);
      return true;
    },
  );
});

test('a verifier-reported failure still names the executable and PATH', () => {
  const worktreePath = makeWorktreeWithVerifier('verify-fail');
  const worktreeConfig = { nativeRuntime: 'node', nativeModules: [{ name: 'node-pty', verifier: 'node-pty' }] };
  const spawnImpl = () => ({
    error: null, status: 1, stderr: '',
    stdout: 'ORBIT_WORKTREE_NATIVE_VERIFY={"passed":false,"error":"node-pty could not spawn \'/bin/sh\'"}\n',
  });

  assert.throws(
    () => verifyWorktreeNativeRuntime({ worktreePath, worktreeConfig, spawnImpl }),
    (err) => {
      assert.match(err.message, /native verification failed: node-pty could not spawn/);
      assert.ok(err.message.includes(process.execPath), 'names the runtime executable');
      assert.match(err.message, /PATH=/);
      return true;
    },
  );
});

// ── Failure condition: no infinite silent repeat — escalate once, then latch ──

test('provisioning failure streak escalates exactly once, then latches', () => {
  let state; // starts undefined, as the Map would return

  state = evaluateProvisioningFailureStreak(state, { escalateAfter: 3 });
  assert.deepEqual([state.count, state.escalated, state.justEscalated], [1, false, false]);

  state = evaluateProvisioningFailureStreak(state, { escalateAfter: 3 });
  assert.deepEqual([state.count, state.escalated, state.justEscalated], [2, false, false]);

  state = evaluateProvisioningFailureStreak(state, { escalateAfter: 3 });
  assert.deepEqual([state.count, state.escalated, state.justEscalated], [3, true, true], 'crossing tick escalates once');

  state = evaluateProvisioningFailureStreak(state, { escalateAfter: 3 });
  assert.deepEqual([state.count, state.escalated, state.justEscalated], [4, true, false], 'subsequent ticks suppressed');
});
