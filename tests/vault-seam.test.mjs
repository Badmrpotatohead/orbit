import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-vault-seam-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const vaultModule = await import('../src/vault.js');
const { encryptVault } = await import('../src/vault-cipher.js');
const { vaultPath, vaultKeyPath } = await import('../src/paths.js');

const password = 'vault-seam-test-password';

function writeTestVault() {
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(vaultKeyPath, password, 'utf8');
  const vaultData = {
    schemaVersion: 2,
    secretIndex: { fields: ['service', 'project_id'] },
    secrets: {
      found: {
        service: 'found',
        key: 'found-value',
        label: 'found',
        project_id: null,
        projects: [],
        disabled: false,
        createdAt: '2026-06-04T00:00:00.000Z',
        lastAccessed: null,
      },
      disabled: {
        service: 'disabled',
        key: 'disabled-value',
        label: 'disabled',
        project_id: null,
        projects: [],
        disabled: true,
        createdAt: '2026-06-04T00:00:00.000Z',
        lastAccessed: null,
      },
      'scoped::project::other': {
        service: 'scoped',
        key: 'wrong-scope-value',
        label: 'scoped',
        project_id: 'other',
        projects: ['other'],
        disabled: false,
        createdAt: '2026-06-04T00:00:00.000Z',
        lastAccessed: null,
      },
    },
  };
  writeFileSync(vaultPath, JSON.stringify(encryptVault(vaultData, password), null, 2), 'utf8');
}

function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const start = match.index;
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function loadToolsVaultConsumers(getSecretStatus) {
  const source = readFileSync(resolve(repoRoot, 'src/tools.js'), 'utf8');
  const code = [
    extractFunction(source, 'vaultStatusError'),
    extractFunction(source, 'resolveVaultAliasStatus'),
    extractFunction(source, 'integrationVaultError'),
    '({ vaultStatusError, resolveVaultAliasStatus, integrationVaultError });',
  ].join('\n');
  return vm.runInNewContext(code, { getSecretStatus });
}

function loadServerVaultRouteHelpers(awaitVaultReadyOffThread) {
  const source = readFileSync(resolve(repoRoot, 'src/server.js'), 'utf8');
  assert.match(
    source,
    /app\.get\('\/vault\/:service'[\s\S]*getVaultSecretStatusOffThread\(req\.params\.service,\s*projectCheck\.projectId/,
  );
  const code = [
    extractFunction(source, 'ensureVaultRouteReady'),
    extractFunction(source, 'vaultStatusResponse'),
    '({ ensureVaultRouteReady, vaultStatusResponse });',
  ].join('\n');
  return vm.runInNewContext(code, { awaitVaultReadyOffThread });
}

function makeRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
}

test.after(() => {
  rmSync(tempOrbitDir, { recursive: true, force: true });
});

test('getSecretStatus returns distinct vault lookup statuses', () => {
  writeTestVault();

  assert.deepEqual(vaultModule.getSecretStatus('disabled'), { status: 'disabled' });
  assert.deepEqual(vaultModule.getSecretStatus('missing'), { status: 'not_found' });
  assert.deepEqual(vaultModule.getSecretStatus('scoped', 'orbit'), { status: 'wrong_project_scope' });
  assert.deepEqual(vaultModule.getSecretStatus('found'), { status: 'ok', value: 'found-value' });
});

test('tools.js vault display consumer distinguishes disabled, missing, and wrong scope', () => {
  const statuses = new Map([
    ['disabled-service', { status: 'disabled' }],
    ['missing-service', { status: 'not_found' }],
    ['scoped-service', { status: 'wrong_project_scope' }],
  ]);
  const { resolveVaultAliasStatus, integrationVaultError } = loadToolsVaultConsumers((service) => statuses.get(service));

  const disabled = integrationVaultError(
    'Vercel',
    resolveVaultAliasStatus(['disabled-service']),
    'Add vercel key to Orbit Vault',
  );
  assert.match(disabled.error, /disabled/i);
  assert.doesNotMatch(disabled.error, /not configured/i);

  const missing = integrationVaultError(
    'Vercel',
    resolveVaultAliasStatus(['missing-service']),
    'Add vercel key to Orbit Vault',
  );
  assert.match(missing.error, /not configured/i);
  assert.match(missing.hint, /add .*key/i);

  const wrongScope = integrationVaultError(
    'Vercel',
    resolveVaultAliasStatus(['scoped-service']),
    'Add vercel key to Orbit Vault',
  );
  assert.match(wrongScope.error, /different project scope/i);
  assert.notEqual(wrongScope.code, missing.code);
  assert.notEqual(wrongScope.error, missing.error);
});

test('vault data route readiness helper returns 503 with vaultUnavailable when the worker reports failure', async () => {
  const { ensureVaultRouteReady } = loadServerVaultRouteHelpers(async () => ({
    ok: false,
    reason: 'vault_locked',
  }));
  const res = makeRes();

  const ready = await ensureVaultRouteReady(res, 'GET /vault');

  assert.equal(ready, false);
  assert.equal(res.statusCode, 503);
  assert.equal(res.payload.error, 'vault_locked');
  assert.equal(res.payload.vaultUnavailable, true);
  assert.notEqual(res.statusCode, 500);
});

test('GET /vault/:service helper returns distinct REST reason codes for missing vault states', () => {
  const { vaultStatusResponse } = loadServerVaultRouteHelpers(async () => ({ ok: true }));

  const disabled = vaultStatusResponse({ status: 'disabled' });
  const wrongScope = vaultStatusResponse({ status: 'wrong_project_scope' });
  const notFound = vaultStatusResponse({ status: 'not_found' });

  assert.equal(disabled.error, true);
  assert.equal(disabled.code, 'VAULT_DISABLED');
  assert.equal(disabled.message, 'Key exists but is disabled.');
  assert.equal(wrongScope.error, true);
  assert.equal(wrongScope.code, 'VAULT_WRONG_SCOPE');
  assert.equal(wrongScope.message, 'Key exists in a different project scope.');
  assert.equal(notFound.error, true);
  assert.equal(notFound.code, 'VAULT_NOT_FOUND');
  assert.equal(notFound.message, 'Key not found.');
  assert.notEqual(disabled.code, wrongScope.code);
  assert.notEqual(disabled.code, notFound.code);
  assert.notEqual(wrongScope.code, notFound.code);
});

test('vault key normalization and alias resolution resolves all variants', () => {
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(vaultKeyPath, password, 'utf8');
  const vaultData = {
    schemaVersion: 2,
    secretIndex: { fields: ['service', 'project_id'] },
    secrets: {
      deepseek_api_key: {
        service: 'deepseek_api_key',
        key: 'ds-api-key-val',
        label: 'deepseek',
        project_id: null,
        projects: [],
        disabled: false,
        createdAt: '2026-06-04T00:00:00.000Z',
        lastAccessed: null,
      },
      minimax_api_key: {
        service: 'minimax_api_key',
        key: 'minimax-val',
        label: 'minimax',
        project_id: null,
        projects: [],
        disabled: false,
        createdAt: '2026-06-04T00:00:00.000Z',
        lastAccessed: null,
      },
      grok_api_key: {
        service: 'grok_api_key',
        key: 'grok-val',
        label: 'grok',
        project_id: null,
        projects: [],
        disabled: false,
        createdAt: '2026-06-04T00:00:00.000Z',
        lastAccessed: null,
      }
    },
  };
  writeFileSync(vaultPath, JSON.stringify(encryptVault(vaultData, password), null, 2), 'utf8');

  assert.equal(vaultModule.getSecret('deepseek'), 'ds-api-key-val');
  assert.equal(vaultModule.getSecret('deepseek-api'), 'ds-api-key-val');
  assert.equal(vaultModule.getSecret('deepseek-api-key'), 'ds-api-key-val');
  assert.equal(vaultModule.getSecret('deepseek_api_key'), 'ds-api-key-val');
  assert.equal(vaultModule.getSecret('DEEPSEEK_API_KEY'), 'ds-api-key-val');

  assert.equal(vaultModule.getSecret('minimax'), 'minimax-val');
  assert.equal(vaultModule.getSecret('minimax-api-key'), 'minimax-val');
  
  assert.equal(vaultModule.getSecret('xai'), 'grok-val');
  assert.equal(vaultModule.getSecret('grok'), 'grok-val');
  assert.equal(vaultModule.getSecret('grok-api-key'), 'grok-val');
});

