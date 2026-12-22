import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { isMachineSpecificVaultService } from '../src/vault-transfer-policy.js';

const repoRoot = resolve(import.meta.dirname, '..');

function extractFunction(source, name) {
  const match = new RegExp(`function\\s+${name}\\s*\\(`).exec(source);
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

function loadResponder(secrets) {
  const source = readFileSync(resolve(repoRoot, 'src/relay-client.js'), 'utf8');
  const sends = [];
  const logs = [];
  const code = [
    'let _vaultPullHooks = { send: sendVault };',
    extractFunction(source, '_vaultSend'),
    extractFunction(source, '_relayReplyTarget'),
    extractFunction(source, '_respondVaultList'),
    '({ _respondVaultList });',
  ].join('\n');
  const context = {
    isMachineSpecificVaultService,
    listSecrets: () => secrets,
    log: message => logs.push(message),
    sendVault: obj => sends.push(JSON.parse(JSON.stringify(obj))),
    sends,
  };
  const { _respondVaultList } = vm.runInNewContext(code, context);
  return { _respondVaultList, sends, logs };
}

function loadSystemClassifier() {
  const source = readFileSync(resolve(repoRoot, 'src/vault.js'), 'utf8');
  const code = [
    extractFunction(source, 'normalizeVaultServiceName'),
    extractFunction(source, 'isSystemVaultService'),
    'isSystemVaultService;',
  ].join('\n');
  return vm.runInNewContext(code);
}

test('vault:list:incoming responds with exportable metadata only', () => {
  const { _respondVaultList, sends } = loadResponder([
    {
      service: 'openai',
      label: 'OpenAI',
      project_id: 'orbit',
      key: 'secret-value',
      value: 'secret-value',
      token: 'secret-value',
      disabled: false,
      system: false,
    },
    { service: 'sivants-jwt', label: 'JWT', project_id: null, disabled: false, system: true },
    { service: 'anthropic', label: 'Anthropic', project_id: null, disabled: true, system: false },
    { service: 'github', label: 'GitHub', project_id: null, disabled: false, system: false },
  ]);

  _respondVaultList({ from: 'node-b', correlationId: 'cid-1' });

  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0], {
    type: 'vault:list:result',
    target: 'node-b',
    correlationId: 'cid-1',
    services: [
      { service: 'openai', label: 'OpenAI', scope: 'orbit' },
      { service: 'github', label: 'GitHub', scope: null },
    ],
  });
  for (const entry of sends[0].services) {
    assert.deepEqual(Object.keys(entry), ['service', 'label', 'scope']);
    assert.equal('key' in entry, false);
    assert.equal('value' in entry, false);
    assert.equal('token' in entry, false);
    assert.equal('iv' in entry, false);
    assert.equal('tag' in entry, false);
  }
});

test('vault:list:incoming excludes every machine-bound vault service', () => {
  const isSystemVaultService = loadSystemClassifier();
  const machineBoundServices = [
    'sivants-node-id',
    'sivants-node-label',
    'sivants-api-key',
    'sivants-node-key-provisioned-for',
    'sivants-node-provisioning-error',
    'TUNNEL_SECRET',
    'sivants-tunnel-secret',
    'ORBIT_MOBILE_UPLOAD_TOKEN',
    'oauth-jwt-secret',
    'web-push-vapid',
  ];
  const secrets = [
    ...machineBoundServices.map(service => ({
      service,
      label: service,
      project_id: null,
      disabled: false,
      system: isSystemVaultService(service),
    })),
    {
      service: 'openai',
      label: 'OpenAI',
      project_id: null,
      disabled: false,
      system: isSystemVaultService('openai'),
    },
  ];
  const { _respondVaultList, sends } = loadResponder(secrets);

  _respondVaultList({ from: 'node-b', correlationId: 'cid-machine-bound' });

  assert.deepEqual(sends[0].services, [
    { service: 'openai', label: 'OpenAI', scope: null },
  ]);
  for (const service of machineBoundServices) {
    assert.equal(isSystemVaultService(service), true, `${service} must be system-only`);
  }
});

test('vault classifier hides Orbit-managed Bridge and project webhook secrets only', () => {
  const isSystemVaultService = loadSystemClassifier();
  assert.equal(isSystemVaultService('bridge_token_channel-123'), true);
  assert.equal(isSystemVaultService('github_webhook_secret_orbit'), true);
  assert.equal(isSystemVaultService('github_webhook_secret'), false);
  assert.equal(isSystemVaultService('github_token'), false);
  assert.equal(isSystemVaultService('openai'), false);
});

test('vault:list:incoming sends no reply when from or correlationId is missing', () => {
  const missingFrom = loadResponder([{ service: 'openai', label: 'OpenAI' }]);
  missingFrom._respondVaultList({ correlationId: 'cid-1' });
  assert.deepEqual(missingFrom.sends, []);
  assert.match(missingFrom.logs[0], /missing sender identity/);

  const missingCorrelation = loadResponder([{ service: 'openai', label: 'OpenAI' }]);
  missingCorrelation._respondVaultList({ from: 'node-b' });
  assert.deepEqual(missingCorrelation.sends, []);
  assert.match(missingCorrelation.logs[0], /missing correlationId/);
});
