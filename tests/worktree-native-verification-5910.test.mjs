import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { verifyWorktreeNativeRuntime } from '../src/worktree-native-verification.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-native-verify-'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'fixture-native'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'verify-worktree-native-runtime.cjs'), '// fixture\n');
  writeFileSync(join(root, 'package.json'), '{"name":"native-fixture","version":"1.0.0"}\n');
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'native-fixture', version: '1.0.0' },
      'node_modules/fixture-native': { version: '2.3.4' },
    },
  }));
  return root;
}

test('native verifier freezes runtime, lockfile, locked version, and binary identity into the gate', () => {
  const root = fixture();
  try {
    const executable = process.execPath;
    const spawnImpl = (command, args, options) => {
      assert.equal(command, executable);
      assert.equal(options.cwd, root);
      assert.equal(options.env.NODE_PATH, '');
      assert.equal(options.env.ORBIT_NATIVE_RUNTIME, 'node');
      assert.deepEqual(JSON.parse(options.env.ORBIT_NATIVE_DECLARATIONS), [
        { name: 'fixture-native', verifier: 'require' },
      ]);
      return {
        status: 0,
        stdout: `ORBIT_WORKTREE_NATIVE_VERIFY=${JSON.stringify({
          passed: true,
          runtime: {
            type: 'node',
            executable,
            version: process.versions.node,
            abi: process.versions.modules,
            platform: process.platform,
            arch: process.arch,
          },
          modules: [{ name: 'fixture-native', functionalSmoke: { passed: true } }],
          verifiedNativeBinaryChecksums: [{
            name: 'fixture-native',
            path: 'node_modules/fixture-native/native.node',
            sha256: 'a'.repeat(64),
          }],
        })}\n`,
        stderr: '',
      };
    };
    const evidence = verifyWorktreeNativeRuntime({
      worktreePath: root,
      worktreeConfig: {
        nativeRuntime: 'node',
        nativeModules: [{ name: 'fixture-native', verifier: 'require' }],
        prepare: { command: 'npm', args: ['run', 'rebuild'] },
      },
      spawnImpl,
    });
    assert.equal(evidence.result.passed, true);
    assert.equal(evidence.fingerprint.runtime.abi, process.versions.modules);
    assert.equal(evidence.fingerprint.nativeModules[0].lockedVersion, '2.3.4');
    assert.equal(evidence.fingerprint.verifiedNativeBinaryChecksums[0].sha256, 'a'.repeat(64));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a verifier failure is terminal evidence, never an available slot result', () => {
  const root = fixture();
  try {
    assert.throws(() => verifyWorktreeNativeRuntime({
      worktreePath: root,
      worktreeConfig: {
        nativeRuntime: 'node',
        nativeModules: [{ name: 'fixture-native', verifier: 'require' }],
      },
      spawnImpl: () => ({
        status: 1,
        stdout: 'ORBIT_WORKTREE_NATIVE_VERIFY={"passed":false,"error":"wrong ABI"}\n',
        stderr: '',
      }),
    }), /wrong ABI/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
