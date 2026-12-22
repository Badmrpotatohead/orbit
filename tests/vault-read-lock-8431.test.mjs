// #8431 — missing vault keys are null, cache-hit reads skip the create lock,
// and a Windows EPERM/EACCES on the lock open retries inside the 5s deadline.
import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = join(repoRoot, '.orbit', 'tmp', 'vault-read-lock-8431');
process.env.ORBIT_CONFIG_DIR = join(tempRoot, 'orbit-config');

const { encryptVault } = await import('../src/vault-cipher.js');
const { locksDir, vaultKeyPath, vaultPath } = await import('../src/paths.js');
const vault = await import('../src/vault.js');

const password = 'fixture-vault-read-lock-8431';
const lockPath = join(locksDir, 'vault-secret-create.lock');
const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const modalsSource = readFileSync(new URL('../src/modules/modals.js', import.meta.url), 'utf8');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0, `missing ${startMarker}`);
  assert.ok(end > start, `missing ${endMarker}`);
  return source.slice(start, end);
}

function eperm() {
  const err = new Error("EPERM: operation not permitted, open 'vault-secret-create.lock'");
  err.code = 'EPERM';
  return err;
}

function installOpen(t, decide) {
  const original = vault.vaultSecretCreateLockIo.openSync;
  const realOpen = fs.openSync;
  vault.vaultSecretCreateLockIo.openSync = (path, flags) => {
    const outcome = decide(path, flags);
    if (outcome) throw outcome;
    return realOpen(path, flags);
  };
  t.after(() => {
    vault.vaultSecretCreateLockIo.openSync = original;
  });
}

function writeFixture() {
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
  writeFileSync(vaultKeyPath, password, 'utf8');
  const data = {
    schemaVersion: 2,
    secretIndex: { fields: ['service', 'project_id'] },
    secrets: {
      openai: {
        service: 'openai',
        key: 'sk-cache-hit',
        label: 'OpenAI',
        project_id: null,
        projects: [],
        disabled: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        lastAccessed: null,
      },
    },
  };
  writeFileSync(vaultPath, JSON.stringify(encryptVault(data, password), null, 2), 'utf8');
  vault.clearVaultRuntimeCache();
}

function releaseHeldLock(fd) {
  if (fd == null) return;
  try { closeSync(fd); } catch { /* already closed */ }
  try { fs.unlinkSync(lockPath); } catch { /* absent */ }
}

test('404 from /vault is null and does not log a failed read', async () => {
  const logs = [];
  const fetches = [];
  const context = vm.createContext({
    getServerPort: () => 4853,
    resolveOrbitPort: () => 4853,
    serverPort: 4853,
    fetch: async (url) => {
      fetches.push(String(url));
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: true, code: 'VAULT_NOT_FOUND', message: 'Key not found.' }),
      };
    },
    _sivantsVaultHttpReady: false,
    awaitVaultReady: async () => ({ ok: true }),
    orbitStartupLog: (line) => logs.push(String(line)),
    getServerState: () => 'online',
    isTransientSivantsVaultHttpFailure: () => false,
    _getSivantsVaultKeyLocal: async () => { throw new Error('local read must not run for a missing key'); },
    console,
  });
  const helpers = sliceBetween(
    mainSource,
    'function _vaultServerFailureText',
    '// deleteSecret via the server child.',
  );
  const attempt = sliceBetween(
    mainSource,
    'async function _getSivantsVaultKeyAttempt',
    'async function _getSivantsVaultKey',
  );
  vm.runInContext(`${helpers}\n${attempt}\nglobalThis.attempt = _getSivantsVaultKeyAttempt;\nglobalThis.request = _vaultServerRequest;`, context);
  const result = await context.attempt('SIVANTS_NODE_PROVISIONING_ERROR');
  assert.equal(result.value, null);
  assert.equal(result.deferred, false);
  assert.equal(result.missing, true);
  assert.equal(logs.length, 0);
  assert.equal(fetches.length, 1);
  assert.match(fetches[0], /\/vault\/SIVANTS_NODE_PROVISIONING_ERROR$/);

  context.fetch = async () => ({
    ok: false,
    status: 503,
    json: async () => ({ error: true }),
  });
  await assert.rejects(
    () => context.request('GET', '/vault/sivants-jwt'),
    (err) => {
      assert.doesNotMatch(err.message, /→ true/);
      assert.match(err.message, /HTTP 503/);
      return true;
    },
  );

  context.fetch = async () => ({
    ok: false,
    status: 500,
    json: async () => ({ error: true, code: 'VAULT_LOCKED', message: 'Vault is locked.' }),
  });
  await assert.rejects(
    () => context.request('GET', '/vault/sivants-jwt'),
    (err) => {
      assert.doesNotMatch(err.message, /→ true/);
      assert.match(err.message, /Vault is locked\./);
      return true;
    },
  );
});

test('cache-hit reads and Windows lock opens', async (t) => {
  writeFixture();
  t.after(() => {
    vault.clearVaultRuntimeCache();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  await t.test('cache-hit read with the lock file held by another fd succeeds', async () => {
    const warmed = await vault.loadVaultAsync();
    assert.equal(warmed.secrets.openai.key, 'sk-cache-hit');
    mkdirSync(locksDir, { recursive: true });
    const fd = fs.openSync(lockPath, 'wx');
    writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
    try {
      const started = Date.now();
      const again = await vault.loadVaultAsync();
      assert.ok(Date.now() - started < 1000, 'a cache hit must not wait on the create lock');
      assert.equal(again.secrets.openai.key, 'sk-cache-hit');
      assert.equal(existsSync(lockPath), true, 'the cache hit must leave the other holder\'s lock in place');
    } finally {
      releaseHeldLock(fd);
    }
  });

  await t.test('win32 EPERM then success acquires the lock', async (st) => {
    vault.clearVaultRuntimeCache();
    let denied = 0;
    installOpen(st, (path, flags) => {
      if (String(path).endsWith('vault-secret-create.lock') && flags === 'wx' && denied < 2) {
        denied += 1;
        return eperm();
      }
      return null;
    });
    const started = Date.now();
    const loaded = await vault.loadVaultAsync();
    assert.equal(denied, 2);
    assert.equal(loaded.secrets.openai.key, 'sk-cache-hit');
    assert.ok(Date.now() - started < 4000, 'two denied opens must succeed inside the deadline');
    assert.equal(existsSync(lockPath), false, 'a finished read releases the create lock');
  });

  await t.test('EPERM until the deadline names EPERM', async (st) => {
    vault.clearVaultRuntimeCache();
    installOpen(st, (path, flags) => (
      String(path).endsWith('vault-secret-create.lock') && flags === 'wx' ? eperm() : null
    ));
    const started = Date.now();
    await assert.rejects(
      () => vault.loadVaultAsync(),
      (err) => {
        assert.match(err.message, /EPERM/);
        assert.match(err.message, /timed out/);
        assert.doesNotMatch(err.message, /→ true/);
        return true;
      },
    );
    assert.ok(Date.now() - started >= 5000, 'EPERM retries inside the existing 5s deadline');
    assert.ok(Date.now() - started < 8000, 'the deadline does not grow a new wait');
  });

  await t.test('a non-Windows EPERM is not retried', async (st) => {
    vault.clearVaultRuntimeCache();
    const originalPlatform = vault.vaultSecretCreateLockIo.platform;
    vault.vaultSecretCreateLockIo.platform = () => 'linux';
    st.after(() => {
      vault.vaultSecretCreateLockIo.platform = originalPlatform;
    });
    installOpen(st, (path, flags) => (
      String(path).endsWith('vault-secret-create.lock') && flags === 'wx' ? eperm() : null
    ));
    const started = Date.now();
    await assert.rejects(
      () => vault.loadVaultAsync(),
      (err) => {
        assert.equal(err.code, 'EPERM');
        assert.doesNotMatch(String(err.message), /timed out/);
        return true;
      },
    );
    assert.ok(Date.now() - started < 1000);
  });
});

test('the login auto-check stops after a missing secret and resumes on vault-changed', async () => {
  const start = modalsSource.indexOf('var _localAutoAuthInterval = null;');
  const end = modalsSource.indexOf('// ── New prompt modal', start);
  assert.ok(start >= 0 && end > start);
  const slice = modalsSource.slice(start, end);
  assert.match(slice, /_sseRouter\.on\('vault-changed'/);
  assert.match(slice, /onAuthComplete/);

  const fetches = [];
  let interval = null;
  const handlers = {};
  let authHandler = null;
  const login = { style: { display: 'flex' } };
  const context = {
    window: {
      location: { hostname: '127.0.0.1' },
      orbit: {
        isElectron: true,
        disk: { getVaultSecret: async () => null },
        sivants: { onAuthComplete: (fn) => { authHandler = fn; } },
      },
      fetch: async (url) => {
        fetches.push(String(url));
        if (String(url).includes('/api/auth/validate-token')) {
          return { ok: true, json: async () => ({ ok: true }) };
        }
        return {
          ok: false,
          status: 404,
          json: async () => ({ error: true, code: 'VAULT_NOT_FOUND', message: 'Key not found.' }),
        };
      },
    },
    document: {
      body: { classList: { contains: () => false } },
      getElementById: (id) => (id === 'login-screen' ? login : null),
      querySelector: () => null,
    },
    setInterval: (fn) => {
      interval = fn;
      return fn;
    },
    clearInterval: () => { interval = null; },
    _sseRouter: { on: (type, fn) => { (handlers[type] ||= []).push(fn); } },
    storeToken() {},
    init: async () => {},
    hideLoginScreen() { login.style.display = 'none'; },
  };
  vm.createContext(context);
  vm.runInContext(`${slice}\nglobalThis.startLocalAutoAuthCheck = startLocalAutoAuthCheck;`, context);
  context.startLocalAutoAuthCheck();
  assert.equal(typeof interval, 'function');
  await interval();
  assert.equal(interval, null, 'a confirmed missing secret stops the poll');
  assert.deepEqual(fetches.filter(url => url.startsWith('/vault/')), ['/vault/sivants-jwt', '/vault/sivants-api-key']);

  const beforeResume = fetches.length;
  context.startLocalAutoAuthCheck();
  assert.equal(interval, null, 'a later start does not poll again while the secret is still missing');
  assert.equal(fetches.length, beforeResume);

  assert.equal(typeof handlers['vault-changed']?.[0], 'function');
  handlers['vault-changed'][0]();
  assert.equal(typeof interval, 'function', 'vault-changed resumes the existing check');
  context.window.orbit.disk.getVaultSecret = async (service) => (service === 'sivants-jwt' ? 'jwt-token' : null);
  await interval();
  assert.equal(interval, null);
  assert.equal(login.style.display, 'none');
  assert.equal(authHandler === null, false);
});
