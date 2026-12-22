import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, parse } from 'node:path';

import { buildResetTargetPlan, runResetTransaction } from '../electron/reset-transaction.js';
import {
  __setKeytarForTests,
  deleteVaultMasterPasswordFromKeychain,
} from '../src/vault-key.js';

const fakeRoot = join(process.cwd(), '.orbit-reset-5267-fixture');

function target(label, suffix) {
  return { label, path: join(fakeRoot, suffix) };
}

function createHarness(overrides = {}) {
  const events = [];
  const targets = overrides.targets || [
    target('Orbit queue database', 'queue.db'),
    target('Orbit updater data', 'orbit-updater'),
  ];
  const dependencies = {
    stopServer: async () => {
      events.push('server-stop');
      return { stopped: true, pid: 42 };
    },
    restartServer: async () => {
      events.push('server-restart');
      return { ok: true, state: 'online' };
    },
    canRestartServer: async () => false,
    removePath: async (path) => { events.push(`delete:${path}`); },
    lstat: async (path) => {
      events.push(`verify:${path}`);
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    },
    deleteKeychainCredential: async () => {
      events.push('keychain-delete');
      return { ok: true, status: 'deleted', verifiedAbsent: true, error: null };
    },
    clearVaultProcessState: async () => { events.push('vault-state-clear'); },
    relaunch: async () => { events.push('relaunch'); },
    log: () => {},
    ...overrides.dependencies,
  };
  return {
    events,
    targets,
    run: () => runResetTransaction({
      targets,
      allowlist: overrides.allowlist || targets.map((entry) => entry.path),
      protectedPaths: overrides.protectedPaths || [],
      dependencies,
    }),
  };
}

test('full reset passes every phase in order and deletes the keychain last', async () => {
  const harness = createHarness();
  const result = await harness.run();

  assert.equal(result.ok, true);
  assert.equal(result.phases.serverStop.ok, true);
  assert.equal(result.phases.filesystemDelete.ok, true);
  assert.equal(result.phases.filesystemVerify.ok, true);
  assert.equal(result.phases.keychainDelete.status, 'deleted');
  assert.equal(result.phases.vaultStateClear.ok, true);
  assert.equal(result.phases.relaunch.ok, true);

  const keychainIndex = harness.events.indexOf('keychain-delete');
  const lastVerificationIndex = Math.max(...harness.events.map((event, index) => event.startsWith('verify:') ? index : -1));
  assert.ok(keychainIndex > lastVerificationIndex, 'keychain deletion must begin only after every target is verified absent');
  assert.ok(harness.events.indexOf('vault-state-clear') > keychainIndex);
  assert.ok(harness.events.indexOf('relaunch') > harness.events.indexOf('vault-state-clear'));
});

test('unconfirmed server stop aborts before any destructive operation', async () => {
  const harness = createHarness({
    dependencies: {
      stopServer: async () => ({ stopped: false, pid: 99 }),
      canRestartServer: async () => false,
    },
  });
  const result = await harness.run();

  assert.equal(result.ok, false);
  assert.equal(result.failedPhase, 'server-stop');
  assert.equal(result.phaseReason, 'server-still-running');
  assert.deepEqual(result.failure, { ok: false, phase: 'server-stop', reason: 'server-still-running' });
  assert.equal(result.phases.serverStop.ok, false);
  assert.equal(harness.events.some((event) => event.startsWith('delete:')), false);
  assert.equal(harness.events.includes('keychain-delete'), false);
  assert.equal(harness.events.includes('relaunch'), false);
});

test('filesystem delete and verification failures skip keychain and attempt safe server recovery', async () => {
  const failedTarget = target('Orbit updater data', 'orbit-updater');
  const harness = createHarness({
    targets: [failedTarget],
    dependencies: {
      removePath: async (path) => {
        harness.events.push(`delete:${path}`);
        throw Object.assign(new Error('raw native detail must stay internal'), { code: 'EPERM' });
      },
      lstat: async (path) => {
        harness.events.push(`verify:${path}`);
        throw Object.assign(new Error('raw access detail must stay internal'), { code: 'EACCES' });
      },
      canRestartServer: async () => true,
      restartServer: async () => {
        harness.events.push('server-restart');
        return { ok: true, state: 'online' };
      },
    },
  });
  const result = await harness.run();

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'reset-incomplete');
  assert.equal(result.failedPhase, 'filesystem-delete');
  assert.equal(result.phases.filesystemDelete.ok, false);
  assert.equal(result.phases.filesystemVerify.ok, false);
  assert.equal(result.phases.keychainDelete.skipped, true);
  assert.equal(harness.events.includes('keychain-delete'), false);
  assert.equal(harness.events.includes('relaunch'), false);
  assert.equal(harness.events.includes('server-restart'), true);
  assert.equal(result.recovery.serverRestored, true);
  assert.deepEqual(result.recovery.remainingPaths, [failedTarget.path]);
  assert.doesNotMatch(JSON.stringify(result), /raw native detail|raw access detail/);
});

test('keychain failure after filesystem success preserves caches and reports the actual vault-key state', async () => {
  const harness = createHarness({
    dependencies: {
      deleteKeychainCredential: async () => {
        harness.events.push('keychain-delete');
        return {
          ok: false,
          status: 'verification-failed',
          verifiedAbsent: false,
          error: 'Orbit could not verify that the vault key was removed from the OS keychain.',
        };
      },
      canRestartServer: async () => false,
    },
  });
  const result = await harness.run();

  assert.equal(result.failedPhase, 'keychain-delete');
  assert.equal(result.phases.filesystemDelete.ok, true);
  assert.equal(result.phases.filesystemVerify.ok, true);
  assert.equal(result.phases.keychainDelete.ok, false);
  assert.equal(harness.events.includes('vault-state-clear'), false);
  assert.equal(harness.events.includes('relaunch'), false);
  assert.equal(result.recovery.keychainDeletionAttempted, true);
  assert.equal(result.recovery.vaultKeyMessage, 'Your vault key was not deleted.');
});

test('drive roots are rejected by plan validation before deletion begins', async () => {
  const driveRoot = parse(fakeRoot).root;
  const dangerous = { label: 'Dangerous root', path: driveRoot };
  const harness = createHarness({ targets: [dangerous], allowlist: [driveRoot] });
  const result = await harness.run();

  assert.equal(result.failedPhase, 'target-plan');
  assert.equal(result.failures[0].code, 'DRIVE_ROOT');
  assert.equal(harness.events.some((event) => event.startsWith('delete:')), false);
  assert.equal(harness.events.includes('keychain-delete'), false);
});

test('Windows long-path and case aliases deduplicate to one validated target', () => {
  const plan = buildResetTargetPlan({
    platform: 'win32',
    targets: [
      { label: 'Orbit data', path: '\\\\?\\C:\\Users\\Example\\.orbit' },
      { label: 'Orbit data alias', path: 'c:\\users\\example\\.ORBIT' },
    ],
    allowlist: ['C:\\Users\\Example\\.orbit'],
    protectedPaths: ['C:\\Users\\Example'],
  });
  assert.equal(plan.targets.length, 1);
  assert.equal(plan.targets[0].canonicalPath, 'c:\\users\\example\\.orbit');
});

test('typed keychain deletion verifies false deletePassword returns and distinguishes unavailable', async () => {
  let credential = 'secret';
  __setKeytarForTests({
    getPassword: async () => credential,
    deletePassword: async () => {
      credential = null;
      return false;
    },
  });
  assert.deepEqual(await deleteVaultMasterPasswordFromKeychain(), {
    ok: true,
    status: 'deleted',
    verifiedAbsent: true,
    error: null,
  });

  credential = 'still-present';
  __setKeytarForTests({
    getPassword: async () => credential,
    deletePassword: async () => false,
  });
  assert.deepEqual(await deleteVaultMasterPasswordFromKeychain(), {
    ok: false,
    status: 'delete-failed',
    verifiedAbsent: false,
    error: 'Orbit could not remove the vault key from the OS keychain.',
  });

  __setKeytarForTests(null);
  assert.deepEqual(await deleteVaultMasterPasswordFromKeychain(), {
    ok: true,
    status: 'unavailable',
    verifiedAbsent: false,
    error: null,
  });
});

test('static recovery UI exposes persistent phase, keychain, server, path, and next-step details', () => {
  const settingsSource = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
  const preloadSource = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
  assert.match(settingsSource, /orbit-reset-recovery-overlay/);
  assert.match(settingsSource, /Keychain attempted/);
  assert.match(settingsSource, /Vault key/);
  assert.match(settingsSource, /Server restored/);
  assert.match(settingsSource, /Copy remaining paths/);
  assert.match(settingsSource, /Close Orbit, remove the listed paths/);
  assert.doesNotMatch(settingsSource, /orbit-reset-recovery-overlay[\s\S]{0,5000}onclick\s*=\s*[^;]*remove/);
  assert.match(preloadSource, /getResetRecovery/);
  assert.match(preloadSource, /onResetRecovery/);
});
