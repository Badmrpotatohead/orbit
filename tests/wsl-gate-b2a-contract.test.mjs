import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTHENTICATED_FIELDS,
  BACKEND,
  DISPOSABLE_DISTRO,
  LIMITS,
  PROTECTED_DISTRO,
  gateB2aVerdict,
} from '../scripts/wsl-gate-b2a/contract.mjs';
import { parseWslList } from '../scripts/wsl-gate-b2a/run-live.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => readFileSync(join(root, 'scripts/wsl-gate-b2a', name), 'utf8');
const broker = read('broker.py');
const client = read('client.py');
const unit = read('orbit-gate-b2a.service');
const provision = read('provision-linux.sh');
const cleanup = read('cleanup-linux.sh');
const live = read('live-test.py');
const runner = read('run-live.mjs');
const sources = [broker, client, unit, provision, cleanup, live, runner].join('\n');

test('backend pins packaged AES-256-GCM and authenticates record identity', () => {
  assert.equal(BACKEND.aead, 'AES-256-GCM');
  assert.equal(BACKEND.libraryVersion, '3.4.8-1ubuntu2.4');
  assert.equal(BACKEND.nonceBytes, 12);
  assert.equal(BACKEND.keyBytes, 32);
  assert.deepEqual(AUTHENTICATED_FIELDS, [
    'format', 'version', 'namespace', 'accountId', 'revision',
  ]);
  assert.match(broker, /AESGCM\(key\)/);
  assert.match(broker, /os\.urandom\(NONCE_BYTES\)/);
  assert.match(broker, /aad_for\(namespace, account_id, revision\)/);
});

test('master key is root-owned outside Orbit state and never silently regenerated', () => {
  assert.match(provision, /\/etc\/orbit-gate-b2a\/master\.key/);
  assert.match(provision, /chmod 0400/);
  assert.match(provision, /refusing to generate a missing key while ciphertext exists/);
  assert.match(unit, /LoadCredential=master\.key:\/etc\/orbit-gate-b2a\/master\.key/);
  assert.doesNotMatch(sources, /\.orbit\/.*master\.key|~\/\.orbit.*master\.key/);
});

test('peer credentials, fixed namespaces, identifier validation, and bounds are enforced', () => {
  assert.match(broker, /SO_PEERCRED/);
  assert.match(broker, /peer_uid != self\.server\.allowed_uid/);
  assert.match(broker, /ALLOWED_NAMESPACES = frozenset\(\{"test"\}\)/);
  assert.match(broker, /if "\.\." in value/);
  assert.equal(LIMITS.maxRequestBytes, 8192);
  assert.equal(LIMITS.maxSecretBytes, 4096);
  assert.equal(LIMITS.maxRecords, 32);
  assert.equal(LIMITS.socketTimeoutSeconds, 2);
});

test('storage uses no-follow checks, single-link checks, fsync, and atomic replace', () => {
  assert.match(broker, /O_NOFOLLOW/);
  assert.match(broker, /st_nlink != 1/);
  assert.match(broker, /os\.fsync\(fd\)/);
  assert.match(broker, /os\.replace\(temp, target\)/);
  assert.match(broker, /os\.fsync\(directory_fd\)/);
  assert.match(live, /ORBIT_GATE_B2A_TEST_CRASH_POINT/);
});

test('service has an explicit user and supported least-privilege restrictions', () => {
  for (const expected of [
    'User=orbit-gate-b2a-broker',
    'PrivateTmp=yes',
    'NoNewPrivileges=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    'RestrictAddressFamilies=AF_UNIX',
    'CapabilityBoundingSet=',
    'MemoryMax=64M',
    'TasksMax=16',
  ]) {
    assert.match(unit, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('live suite covers required lifecycle and negative cases without secret arguments', () => {
  for (const expected of [
    'unauthorized UID',
    'spoofed',
    'malformed',
    'oversized',
    'tampered',
    'truncated',
    'record_binding_mismatch',
    'wrong key',
    'missing key',
    'rollback_detected',
    'symlink',
    'hardlink',
    'concurrent',
    'crash',
    'plaintextHits',
  ]) {
    assert.match(live, new RegExp(expected, 'i'));
  }
  assert.doesNotMatch(sources, /--(?:password|secret|credential)(?:=|\s)/i);
  assert.match(client, /sys\.stdin\.buffer\.read/);
});

test('restart target is literal and protected distro is never a mutation target', () => {
  assert.equal(DISPOSABLE_DISTRO, 'Ubuntu-22.04');
  assert.equal(PROTECTED_DISTRO, 'Ubuntu-24.04');
  assert.match(runner, /\['--terminate', DISPOSABLE_DISTRO\]/);
  assert.doesNotMatch(runner, /\['--terminate', PROTECTED_DISTRO\]/);
  assert.doesNotMatch(runner, /--shutdown|--unregister/);
  const rows = parseWslList(
    '* Ubuntu-24.04        Running         2\n  Ubuntu-22.04        Stopped         2\n',
  );
  assert.equal(rows.find((row) => row.name === PROTECTED_DISTRO).default, true);
});

test('cleanup is exact-path allowlisted and removes only Gate B2a resources', () => {
  assert.match(cleanup, /case "\$target" in/);
  assert.match(cleanup, /orbit-gate-b2a/);
  assert.doesNotMatch(cleanup, /pkill|killall|wsl\.exe|Ubuntu-24\.04|\/home\//);
});

test('Gate B2a verdict requires every lifecycle, negative, and isolation proof', () => {
  const complete = {
    lifecycle: Object.fromEntries([
      'provisioned', 'freshProcessGet', 'serviceRestartGet', 'wslRestartGet',
      'deleted', 'freshProcessAbsent', 'nonInteractiveSystemdStart',
    ].map((key) => [key, true])),
    negative: Object.fromEntries([
      'unauthorizedUid', 'spoofedUid', 'malformed', 'oversized', 'traversal',
      'tamper', 'truncation', 'recordSwap', 'wrongKey', 'missingKey',
      'rollbackDefined', 'symlink', 'hardlink', 'concurrentWrites',
      'crashAtomicity', 'secretAbsence',
    ].map((key) => [key, true])),
    isolation: {
      protectedDistroUnchanged: true,
      cleanupScoped: true,
      noResidualProcess: true,
      keyOutsideOrbit: true,
    },
  };
  assert.equal(gateB2aVerdict(complete), 'PASS');
  assert.equal(gateB2aVerdict({
    ...complete,
    lifecycle: { ...complete.lifecycle, wslRestartGet: false },
  }), 'PARTIAL');
});
