import test from 'node:test';
import assert from 'node:assert/strict';
import { createVaultSearchHandler, createVaultSetHandler } from './vault-mcp.js';

function makeHandler(initialSecrets = []) {
  const secrets = [...initialSecrets];
  const writes = [];
  const logs = [];
  const handler = createVaultSetHandler({
    listSecrets: () => secrets,
    setSecret: (service, value, label, project) => {
      writes.push({ service, value, label, project });
      secrets.push({ service, project_id: project || null });
      return { ok: true };
    },
    log: message => logs.push(message),
  });
  return { handler, writes, logs };
}

function makeSearchHandler(initialSecrets = [], secretValue = 'matched-secret', secretStatus = null) {
  const secrets = [...initialSecrets];
  const reads = [];
  const handler = createVaultSearchHandler({
    listSecrets: () => secrets,
    getSecret: (service, project) => {
      reads.push({ service, project });
      return secretValue;
    },
    ...(secretStatus ? {
      getSecretStatus: (service, project) => {
        reads.push({ service, project });
        return secretStatus;
      },
    } : {}),
  });
  return { handler, reads };
}

test('orbit_vault_set creates a new vault entry without logging the value', async () => {
  const { handler, writes, logs } = makeHandler();
  const result = await handler({
    service: 'orbit-discord',
    key: 'BOT_TOKEN',
    value: 'super-secret-token',
    project: 'orbit',
    label: 'Discord bot token',
  });

  assert.deepEqual(result, {
    success: true,
    service: 'orbit-discord',
    key: 'BOT_TOKEN',
    project: 'orbit',
    label: 'Discord bot token',
  });
  assert.deepEqual(writes, [{
    service: 'orbit-discord:bot_token',
    value: 'super-secret-token',
    label: 'Discord bot token',
    project: 'orbit',
  }]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /service=orbit-discord key=BOT_TOKEN project=orbit label=Discord bot token/);
  assert.equal(logs[0].includes('super-secret-token'), false);
});

test('orbit_vault_set rejects an existing service/key/project tuple', async () => {
  const { handler, writes } = makeHandler([
    { service: 'orbit-discord:bot_token', project_id: 'orbit' },
  ]);

  const result = await handler({
    service: 'orbit-discord',
    key: 'BOT_TOKEN',
    value: 'new-token',
    project: 'orbit',
  });

  assert.deepEqual(result, {
    error: 'entry_exists',
    message: 'Use the Orbit vault UI to edit existing entries.',
  });
  assert.deepEqual(writes, []);
});

test('orbit_vault_set rejects missing required parameters', async () => {
  const { handler, writes } = makeHandler();

  const result = await handler({ service: 'orbit-discord', value: 'secret' });

  assert.deepEqual(result, {
    error: 'missing_required_params',
    message: '"service", "key", and "value" parameters are required.',
  });
  assert.deepEqual(writes, []);
});

test('orbit_vault_search returns all partial matches without values when multiple entries match', () => {
  const { handler, reads } = makeSearchHandler([
    { service: 'sentry token', label: 'Sentry token', project_id: null },
    { service: 'sentry alerts', label: 'Alerts key', project_id: 'orbit' },
  ]);

  const result = handler({ query: 'sentry' });

  assert.deepEqual(result, {
    matches: [
      { service: 'sentry token', label: 'Sentry token', project_id: null },
      { service: 'sentry alerts', label: 'Alerts key', project_id: 'orbit' },
    ],
  });
  assert.deepEqual(reads, []);
});

test('orbit_vault_search returns the value when exactly one match is found', () => {
  const { handler, reads } = makeSearchHandler([
    { service: 'sentry token', label: 'Sentry token', project_id: 'orbit' },
  ], 'secret-token');

  const result = handler({ query: 'token' });

  assert.deepEqual(result, {
    matches: [
      { service: 'sentry token', label: 'Sentry token', project_id: 'orbit' },
    ],
    value: 'secret-token',
  });
  assert.deepEqual(reads, [{ service: 'sentry token', project: 'orbit' }]);
});

test('orbit_vault_search returns disabled reason when exactly one disabled match is found', () => {
  const { handler, reads } = makeSearchHandler([
    { service: 'sentry token', label: 'Sentry token', project_id: 'orbit', disabled: true },
  ], null, { status: 'disabled' });

  const result = handler({ query: 'token' });

  assert.deepEqual(result, {
    matches: [
      { service: 'sentry token', label: 'Sentry token', project_id: 'orbit', disabled: true },
    ],
    value: null,
    reason: 'disabled',
    error: true,
    code: 'VAULT_DISABLED',
    message: 'Key exists but is disabled.',
  });
  assert.deepEqual(reads, [{ service: 'sentry token', project: 'orbit' }]);
});
