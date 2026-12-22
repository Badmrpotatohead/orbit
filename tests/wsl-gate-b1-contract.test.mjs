import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ELECTRON_MODULE_ABI,
  ELECTRON_VERSION,
  NODE_SHA256,
  NODE_VERSION,
  assertContainedArtifact,
  assertElectronRuntime,
  assertNativeLinuxPath,
  credentialLifecyclePass,
  gateB1Verdict,
} from '../scripts/wsl-gate-b1/contract.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bootstrap = readFileSync(join(root, 'scripts/wsl-gate-b1/bootstrap-linux.sh'), 'utf8');
const smoke = readFileSync(join(root, 'scripts/wsl-gate-b1/native-smoke.cjs'), 'utf8');
const sources = `${bootstrap}\n${smoke}`;

test('Windows and interop executable/module paths are rejected', () => {
  for (const value of ['/mnt/c/Program Files/nodejs/node.exe', '//wsl.localhost/Ubuntu/source', '/opt/Windows/tool']) {
    assert.throws(() => assertNativeLinuxPath(value), /Windows|interop/i);
  }
  assert.equal(assertNativeLinuxPath('/home/orbit/runtime/node'), '/home/orbit/runtime/node');
});

test('runtime version and authoritative Node checksum are exact pins', () => {
  assert.equal(NODE_VERSION, '20.18.3');
  assert.equal(NODE_SHA256, '595bcc9a28e6d1ee5fc7277b5c3cb029275b98ec0524e162a0c566c992a7ee5c');
  assert.match(bootstrap, /SHASUMS256\.txt/);
  assert.match(bootstrap, /sha256sum --check/);
  assert.doesNotMatch(bootstrap, /curl[^|\n]*\|/);
});

test('Electron ABI mismatch is a hard failure', () => {
  assert.equal(ELECTRON_VERSION, '33.4.11');
  assert.equal(ELECTRON_MODULE_ABI, '130');
  assert.throws(() => assertElectronRuntime({ electron: '33.4.11', modules: '127' }), /130/);
  assert.equal(assertElectronRuntime({ electron: '33.4.11', modules: '130' }), true);
});

test('native artifacts must remain in the isolated Linux installation', () => {
  assert.equal(
    assertContainedArtifact('/home/user/gate/work', '/home/user/gate/work/node_modules/x/addon.node'),
    '/home/user/gate/work/node_modules/x/addon.node',
  );
  assert.throws(() => assertContainedArtifact('/home/user/gate/work', '/usr/lib/addon.node'), /escapes/i);
});

test('all four functional smoke contracts and exact-process cleanup are present', () => {
  assert.match(smoke, /sqlite-reopen/);
  assert.match(smoke, /CREATE TABLE proof/);
  assert.match(smoke, /terminal\.resize/);
  assert.match(smoke, /exact process/);
  assert.match(smoke, /sharp\(\{ create:/);
  assert.match(smoke, /resize\(6, 4\)/);
  assert.match(smoke, /keytar\.setPassword/);
  assert.match(smoke, /keytar\.deletePassword/);
});

test('keytar import-only evidence is rejected and restart persistence is mandatory', () => {
  assert.equal(credentialLifecyclePass({ imported: true }), false);
  const complete = {
    imported: true, set: true, sameProcessGet: true, freshProcessGet: true,
    exactServiceRestarted: true, postRestartFreshProcessGet: true, deleted: true,
    freshProcessAbsent: true, nonInteractiveSystemdStartup: true,
    secureUnlockModel: true, backend: 'gnome-keyring',
  };
  assert.equal(credentialLifecyclePass(complete), true);
  assert.equal(credentialLifecyclePass({ ...complete, postRestartFreshProcessGet: false }), false);
});

test('plaintext fallback is absent and prohibited', () => {
  assert.doesNotMatch(sources, /plaintext\s+fallback/i);
  assert.doesNotMatch(smoke, /writeFile.*secret|appendFile.*secret|--password|--credential/i);
  assert.match(smoke, /randomBytes\(32\)/);
});

test('protected distro lifecycle mutation is absent', () => {
  assert.doesNotMatch(sources, /Ubuntu-24\.04/);
  assert.doesNotMatch(sources, /--(?:terminate|unregister|shutdown)/i);
  assert.match(bootstrap, /Ubuntu-22\.04|ORBIT_GATE_B1_ROOT|orbit-gate-b1/);
});

test('Gate B1 cannot pass without secure restart lifecycle evidence', () => {
  const evidence = {
    isolation: { status: 'passed' },
    dependencies: {
      'better-sqlite3': { status: 'passed' },
      'node-pty': { status: 'passed' },
      sharp: { status: 'passed' },
      keytar: { status: 'passed' },
    },
    secureStore: { imported: true },
  };
  assert.equal(gateB1Verdict(evidence), 'PARTIAL');
});

