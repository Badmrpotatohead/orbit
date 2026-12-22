import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const tempRoot = join(repoRoot, '.orbit', 'tmp', 'vault-http-resolution-5860');
const tempOrbitDir = join(tempRoot, 'orbit-config');
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const { encryptVault } = await import('../src/vault-cipher.js');
const { vaultPath, vaultKeyPath } = await import('../src/paths.js');
const {
  getVaultSecretStatusOffThread,
  shutdownVaultWorkerForTest,
} = await import('../src/vault-worker-client.js');
const {
  redactVaultToolResult,
  setVaultRedactionEntries,
} = await import('../src/vault-redaction.js');

const password = 'vault-http-resolution-5860-password';
const fixtures = [
  { query: 'fal.ai', storedService: 'fal.ai', value: 'fal-test-secret-5860-000000000001' },
  { query: 'recraft', storedService: 'recraft', value: 'recraft-test-secret-5860-0000002' },
  { query: 'sivants ideogram', storedService: 'sivants ideogram', value: 'ideogram-test-secret-5860-000003' },
  { query: 'atlascloud', storedService: 'atlascloud', value: 'atlascloud-test-secret-5860-00004' },
  { query: 'openai', storedService: 'openai', value: 'openai-test-secret-5860-000000005' },
  {
    query: 'google',
    storedService: 'sivants-google-api-key',
    value: 'google-test-secret-5860-000000006',
  },
  { query: 'anthropic', storedService: 'anthropic', value: 'anthropic-test-secret-5860-000007' },
  { query: 'worldlabs', storedService: 'worldlabs', value: 'worldlabs-test-secret-5860-000008' },
  { query: 'blockade', storedService: 'blockade', value: 'blockade-test-secret-5860-000009' },
  { query: 'sivants tripo', storedService: 'sivants tripo', value: 'tripo-test-secret-5860-000000010' },
];

function writeTestVault() {
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(vaultKeyPath, password, 'utf8');

  const secrets = {};
  for (const fixture of fixtures) {
    secrets[fixture.storedService] = {
      service: fixture.storedService,
      key: fixture.value,
      label: fixture.storedService,
      project_id: null,
      projects: [],
      disabled: false,
      createdAt: '2026-07-27T00:00:00.000Z',
      lastAccessed: null,
    };
  }

  writeFileSync(vaultPath, JSON.stringify(encryptVault({
    schemaVersion: 2,
    secretIndex: { fields: ['service', 'project_id'] },
    secrets,
  }, password), null, 2), 'utf8');
}

test.before(writeTestVault);

test.after(async () => {
  await shutdownVaultWorkerForTest();
  rmSync(tempRoot, { recursive: true, force: true });
});

test('the worker-backed HTTP lookup path returns real values for the ten-service probe', async () => {
  for (const fixture of fixtures) {
    const operation = await getVaultSecretStatusOffThread(
      fixture.query,
      null,
      { timeoutMs: 15_000 },
    );

    assert.equal(operation.readiness.ok, true, fixture.query);
    assert.equal(operation.result.status, 'ok', fixture.query);
    assert.equal(operation.result.value, fixture.value, fixture.query);
    assert.doesNotMatch(operation.result.value, /^\[VAULT:[^\]]+\]$/, fixture.query);
  }
});

test('google resolves the canonical sivants-google-api-key entry', async () => {
  const operation = await getVaultSecretStatusOffThread('google', null, { timeoutMs: 15_000 });

  assert.equal(operation.result.status, 'ok');
  assert.equal(
    operation.result.value,
    fixtures.find((fixture) => fixture.query === 'google').value,
  );
});

test('MCP output redaction is distinguishable from the raw vault lookup result', () => {
  setVaultRedactionEntries(fixtures.map((fixture) => ({
    service: fixture.storedService,
    value: fixture.value,
  })));

  for (const fixture of fixtures) {
    const rawRoutePayload = JSON.stringify({
      service: fixture.query,
      key: fixture.value,
    });
    const secured = redactVaultToolResult({
      content: [{ type: 'text', text: rawRoutePayload }],
    });
    const observedThroughMcp = JSON.parse(secured.content[0].text);

    assert.equal(
      observedThroughMcp.key,
      `[VAULT:${fixture.storedService}]`,
      fixture.query,
    );
    assert.notEqual(observedThroughMcp.key, fixture.value, fixture.query);
  }
});
