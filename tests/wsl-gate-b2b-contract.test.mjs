import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  RuntimeModeError,
  WSL_BROKER_SOCKET,
  resolveOrbitRuntimeMode,
} from '../src/runtime-mode.js';
import {
  SecureStoreError,
  WslCredentialBrokerStore,
} from '../src/secure-store.js';
import {
  ARCHITECTURE,
  ELECTRON_ABI,
  ELECTRON_VERSION,
  PROTOCOL_RANGE,
  canonicalManifest,
  collectManifestFiles,
  validateManifestMetadata,
  verifyArtifact,
} from '../scripts/wsl-node/package-contract.mjs';

const ROOT = new URL('..', import.meta.url);
const source = (path) => readFileSync(new URL(path, ROOT), 'utf8');

function wslEnv(overrides = {}) {
  return {
    ORBIT_NODE_MODE: 'wsl-node',
    ORBIT_CONFIG_DIR: '/var/lib/orbit-node/.orbit',
    ORBIT_NODE_ID: '123e4567-e89b-42d3-a456-426614174000',
    ...overrides,
  };
}

test('WSL mode is explicit, WSL2-only, native-state-only, and identity scoped', () => {
  assert.deepEqual(resolveOrbitRuntimeMode({ env: {}, platform: 'linux', wsl2: true }), { kind: 'desktop', explicit: false });
  const mode = resolveOrbitRuntimeMode({ env: wslEnv(), platform: 'linux', wsl2: true });
  assert.equal(mode.kind, 'wsl-node');
  assert.equal(mode.brokerSocket, WSL_BROKER_SOCKET);
  assert.match(mode.credentialAccountId, /^[0-9a-f]{64}$/);
  const other = resolveOrbitRuntimeMode({
    env: wslEnv({ ORBIT_NODE_ID: '123e4567-e89b-42d3-a456-426614174001' }),
    platform: 'linux',
    wsl2: true,
  });
  assert.notEqual(mode.credentialAccountId, other.credentialAccountId);
  for (const args of [
    { env: wslEnv(), platform: 'win32', wsl2: false },
    { env: wslEnv({ ORBIT_CONFIG_DIR: '/mnt/c/orbit' }), platform: 'linux', wsl2: true },
    { env: wslEnv({ ORBIT_NODE_ID: '' }), platform: 'linux', wsl2: true },
    { env: wslEnv({ ORBIT_DESKTOP_MODE: '1' }), platform: 'linux', wsl2: true },
  ]) assert.throws(() => resolveOrbitRuntimeMode(args), RuntimeModeError);
});

class FakeSocket extends EventEmitter {
  constructor(handler) {
    super();
    this.handler = handler;
    queueMicrotask(() => this.emit('connect'));
  }
  write(frame) {
    const size = frame.readUInt32BE(0);
    const request = JSON.parse(frame.subarray(4, size + 4));
    const response = this.handler(request);
    if (!response) return;
    const raw = Buffer.from(JSON.stringify(response));
    const output = Buffer.alloc(raw.length + 4);
    output.writeUInt32BE(raw.length);
    raw.copy(output, 4);
    queueMicrotask(() => this.emit('data', output));
  }
  destroy() {}
}

function memoryBroker() {
  let secret = null;
  const requests = [];
  return {
    requests,
    connect: () => new FakeSocket((request) => {
      requests.push(request);
      if (request.operation === 'get') {
        return secret === null
          ? { ok: false, error: 'not_found' }
          : { ok: true, secret: Buffer.from(secret).toString('base64') };
      }
      if (request.operation === 'set') {
        secret = Buffer.from(request.secret, 'base64').toString();
        return { ok: true, revision: 1 };
      }
      if (request.operation === 'delete') {
        secret = null;
        return { ok: true };
      }
      return { ok: false, error: 'unsupported_operation' };
    }),
  };
}

test('broker adapter get/set/delete uses fixed fields and verifies deletion with a fresh read', async () => {
  const broker = memoryBroker();
  const store = new WslCredentialBrokerStore({
    socketPath: WSL_BROKER_SOCKET,
    accountId: 'a'.repeat(64),
    connect: broker.connect,
  });
  assert.equal(await store.get(), null);
  await store.set('secret-value');
  assert.equal(await store.get(), 'secret-value');
  assert.deepEqual(await store.delete(), { ok: true, verifiedAbsent: true, status: 'deleted', error: null });
  assert.equal(await store.get(), null);
  assert.deepEqual(broker.requests.map(({ operation }) => operation), ['get', 'set', 'get', 'delete', 'get', 'get']);
  assert.ok(broker.requests.every(request => request.namespace === 'vault' && request.accountId === 'a'.repeat(64)));
});

test('broker adapter maps corruption to credentials_locked and transport/timeouts to secure_store_unavailable', async () => {
  const locked = new WslCredentialBrokerStore({
    socketPath: WSL_BROKER_SOCKET,
    accountId: 'b'.repeat(64),
    connect: () => new FakeSocket(() => ({ ok: false, error: 'authentication_failed' })),
  });
  await assert.rejects(locked.get(), error => error instanceof SecureStoreError && error.code === 'credentials_locked');
  const timeout = new WslCredentialBrokerStore({
    socketPath: WSL_BROKER_SOCKET,
    accountId: 'c'.repeat(64),
    timeoutMs: 5,
    connect: () => new FakeSocket(() => null),
  });
  await assert.rejects(timeout.get(), error => error instanceof SecureStoreError && error.code === 'secure_store_unavailable');
});

test('WSL vault branch rejects plaintext fallback while desktop behavior remains present', () => {
  const key = source('src/vault-key.js');
  const vault = source('src/vault.js');
  assert.match(key, /assertNoWslPlaintextKey\(\)/);
  assert.match(key, /migrationRequired\s*=\s*true/);
  assert.match(key, /getSecureStore\(\)\.get\(\)/);
  assert.match(vault, /if \(isWslNodeMode\(\)\)[\s\S]{0,140}throw err/);
  assert.match(key, /const fromFile = getVaultMasterPasswordFileLegacy\(\)/, 'desktop legacy compatibility remains');
  assert.doesNotMatch(source('src/secure-store.js'), /keytar|vaultKeyPath|readFile/);
});

test('server blocks WSL project startup until secure-store priming and preserves cache-generation guards', () => {
  const server = source('src/server.js');
  const key = source('src/vault-key.js');
  const prime = server.indexOf("if (_runtimeMode.kind === 'wsl-node')");
  const sqlite = server.indexOf('const _tSqlite0', prime);
  assert.ok(prime > -1 && sqlite > prime);
  assert.match(server.slice(prime, sqlite), /await _vaultKey\.primeMasterPasswordCache\(\)/);
  assert.match(server.slice(prime, sqlite), /await Promise\.race/);
  assert.match(key, /ensurePrimedForCacheGen/);
  assert.match(key, /syncCacheGenGuard/);
  assert.match(key, /_wslPrimeState = 'failed'/);
});

test('production broker retains the B2a cryptographic and filesystem boundary without test names', () => {
  const broker = source('scripts/wsl-node/credential-broker.py');
  assert.doesNotMatch(broker, /gate-b2a|test-user|ALLOWED_NAMESPACES.*test/i);
  for (const contract of [
    'AESGCM', 'SO_PEERCRED', 'O_NOFOLLOW', 'st_nlink != 1', 'os.fsync',
    'os.replace', 'MAX_REQUEST_BYTES', 'MAX_SECRET_BYTES', 'MAX_RECORDS',
    'ALLOWED_NAMESPACES = frozenset({"vault"})',
  ]) assert.match(broker, new RegExp(contract.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(broker, /argparse|subprocess|shell=True|print\(.*secret/i);
});

test('artifact manifest is deterministic and rejects digest, ABI, architecture, and protocol mismatches', async (t) => {
  if (process.platform === 'win32') {
    assert.equal(canonicalManifest({ b: 2, a: 1 }), '{\n  "b": 2,\n  "a": 1\n}\n');
  }
  const root = mkdtempSync(join(tmpdir(), 'orbit-b2b-artifact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'app'), { recursive: true });
  writeFileSync(join(root, 'app', 'entry.js'), 'export default true;\n');
  writeFileSync(join(root, 'app', 'package.json'), '{"version":"1.0.0"}\n');
  const manifest = {
    format: 'orbit-wsl-node-package',
    formatVersion: 1,
    applicationVersion: '1.0.0',
    architecture: ARCHITECTURE,
    electronVersion: ELECTRON_VERSION,
    electronAbi: ELECTRON_ABI,
    protocolRange: PROTOCOL_RANGE,
    files: await collectManifestFiles(root),
  };
  writeFileSync(join(root, 'manifest.json'), canonicalManifest(manifest));
  if (process.platform === 'linux') await verifyArtifact(root);
  assert.throws(() => validateManifestMetadata({ ...manifest, architecture: 'arm64' }), /architecture/);
  assert.throws(() => validateManifestMetadata({ ...manifest, electronAbi: '999' }), /ABI/);
  assert.throws(() => validateManifestMetadata({ ...manifest, protocolRange: { min: 9, max: 10 } }), /protocol/);
  writeFileSync(join(root, 'app', 'entry.js'), 'corrupt\n');
  if (process.platform === 'linux') await assert.rejects(verifyArtifact(root), /digest/);
});

test('scaffold templates under app/defaults/project may use a tests folder; tests elsewhere stay forbidden', async (t) => {
  const make = (files) => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-helper-tests-folder-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const file of files) {
      mkdirSync(join(root, ...file.split('/').slice(0, -1)), { recursive: true });
      writeFileSync(join(root, ...file.split('/')), 'x\n');
    }
    return root;
  };
  const templates = await collectManifestFiles(make([
    'app/defaults/project/tests/e2e/README.md.template',
    'app/defaults/project/tests/e2e/schema/README.md.template',
  ]));
  assert.deepEqual(templates.map(f => f.path), [
    'app/defaults/project/tests/e2e/README.md.template',
    'app/defaults/project/tests/e2e/schema/README.md.template',
  ]);
  for (const bad of [
    'app/tests/leak.js',
    'app/defaults/tests/leak.js',
    'app/node_modules/pkg/tests/leak.js',
    'app/defaults/project/tests/e2e/tool.exe',
    'app/defaults/project/tests/e2e/x.js.map',
  ]) {
    await assert.rejects(collectManifestFiles(make([bad])), /forbidden artifact path/, bad);
  }
});

test('the real defaults/ and startup assets the helper ships pass the artifact path contract', async (t) => {
  // build-artifact.mjs copies these two folders verbatim. A forbidden path in
  // them only surfaced on the release-time GitHub job before (2.163.80).
  const { cp } = await import('node:fs/promises');
  const root = mkdtempSync(join(tmpdir(), 'orbit-helper-real-defaults-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const item of ['defaults', 'assets/images/startup']) {
    await cp(new URL(item, ROOT), join(root, 'app', ...item.split('/')), { recursive: true });
  }
  const files = await collectManifestFiles(root);
  assert.ok(files.length > 0);
});

test('artifact allowlist excludes UI, source maps, platform binaries, tests, and B2a identifiers', () => {
  const contract = source('scripts/wsl-node/package-contract.mjs');
  const builder = source('scripts/wsl-node/build-artifact.mjs');
  for (const token of ['dashboard', 'map', 'win32', 'darwin', 'gate-b2a', 'vault-key']) {
    assert.ok(contract.toLowerCase().includes(token));
  }
  assert.match(builder, /keytar/);
  assert.match(builder, /ELECTRON_VERSION/);
  assert.doesNotMatch(builder, /(?:execFile|spawn|system|exec)\s*\([^)]*(?:npm|node-gyp)|npm\s+(?:install|ci)/i);
});

test('services enforce broker-before-node ordering and lifecycle tooling preserves node state', () => {
  const nodeUnit = source('scripts/wsl-node/orbit-node.service');
  const brokerUnit = source('scripts/wsl-node/orbit-credential-broker.service');
  const admin = source('scripts/wsl-node/orbit-node-admin.sh');
  assert.match(nodeUnit, /Requires=orbit-credential-broker\.service/);
  assert.match(nodeUnit, /After=.*orbit-credential-broker\.service/);
  assert.match(nodeUnit, /Environment=ORBIT_NODE_MODE=wsl-node/);
  assert.match(brokerUnit, /LoadCredential=master\.key:\/etc\/orbit-node\/credential-master\.key/);
  assert.match(brokerUnit, /User=orbit-credential-broker/);
  assert.match(admin, /broker key missing while ciphertext exists; refusing replacement/);
  assert.match(admin, /mv -Tf "\$next" "\$CURRENT"/);
  assert.match(admin, /previous version restored/);
  assert.match(admin, /mv -Tf "\$next" "\$CURRENT"\s+install_units "\$APP_ROOT\/\$old"/);
  const uninstall = admin.slice(admin.indexOf('uninstall_orbit()'));
  // The helper now runs as the person, so what uninstall preserves is named by
  // path rather than by the retired service account.
  assert.match(uninstall, /Keep \/var\/lib\/orbit-node/);
  assert.doesNotMatch(uninstall, /rm -rf -- .*NODE_STATE|rm -rf -- .*NODE_HOME/);
  assert.doesNotMatch(admin, /wsl\.exe --shutdown|Ubuntu-24\.04|\/mnt\/c/);
});

test('installer contains offline prerequisites, exact service restarts, signature hook, and no production source install', () => {
  const admin = source('scripts/wsl-node/orbit-node-admin.sh');
  const verifier = source('scripts/wsl-node/verify-package.py');
  assert.match(admin, /dpkg-query/);
  assert.match(admin, /systemctl restart "\$BROKER_SERVICE"/);
  assert.match(admin, /systemctl restart "\$NODE_SERVICE"/);
  assert.doesNotMatch(admin, /apt-get|npm|node-gyp|make |gcc|g\+\+/);
  assert.match(verifier, /ORBIT_ENFORCE_PACKAGE_SIGNATURE/);
  assert.match(verifier, /production signature trust material unavailable/);
});

test('secret-leak and cleanup contracts are explicit', () => {
  const all = [
    source('src/secure-store.js'),
    source('scripts/wsl-node/credential-broker.py'),
    source('scripts/wsl-node/orbit-node-admin.sh'),
  ].join('\n');
  assert.doesNotMatch(all, /console\.log\(.*secret|print\(.*secret|echo .*MASTER_KEY/i);
  assert.match(source('scripts/wsl-node/orbit-node-admin.sh'), /systemctl disable --now "\$NODE_SERVICE" "\$BROKER_SERVICE"/);
  assert.match(source('scripts/wsl-node/orbit-node-admin.sh'), /rm -rf -- "\$APP_ROOT" "\$ETC_ROOT" "\$BROKER_STATE" \/run\/orbit/);
});
