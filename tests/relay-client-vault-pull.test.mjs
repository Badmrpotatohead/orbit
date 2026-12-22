import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  __getActiveVaultPullCountForTests,
  __handleVaultPullForTests,
  __setVaultPullTestHooks,
} from '../src/relay-client.js';

const baseMessage = {
  from: 'node-target',
  correlationId: 'corr-vault-pull',
  ephPubKey: 'requester-public-key',
  services: ['openai'],
};

const exportableSecrets = [
  { service: 'openai', label: 'OpenAI Local', project_id: 'orbit', disabled: false, system: false },
  { service: 'github', label: 'GitHub Local', project_id: null, disabled: false, system: false },
  { service: 'anthropic', label: 'Anthropic Disabled', project_id: null, disabled: true, system: false },
  { service: 'sivants-jwt', label: 'JWT System', project_id: null, disabled: false, system: true },
];

function makeHarness(overrides = {}) {
  const calls = {
    listSecrets: 0,
    getSecret: 0,
    requestUserApproval: 0,
    seal: 0,
    verificationCode: 0,
    importPublicSpkiB64: 0,
    generateEphemeralKeypair: 0,
  };
  const sends = [];
  const logs = [];
  const events = [];
  const hook = {
    listSecrets: () => {
      calls.listSecrets += 1;
      return exportableSecrets;
    },
    getSecret: (service) => {
      calls.getSecret += 1;
      return `${service}-secret-value`;
    },
    requestUserApproval: () => {
      calls.requestUserApproval += 1;
      events.push('approval');
      return true;
    },
    seal: () => {
      calls.seal += 1;
      return { data: 'sealed-data' };
    },
    verificationCode: () => {
      calls.verificationCode += 1;
      return '123-456';
    },
    importPublicSpkiB64: () => {
      calls.importPublicSpkiB64 += 1;
      return { type: 'requester-key' };
    },
    generateEphemeralKeypair: () => {
      calls.generateEphemeralKeypair += 1;
      return { publicKeySpkiB64: 'source-public-key', privateKey: { type: 'source-private-key' } };
    },
    send: (obj) => {
      sends.push(obj);
      events.push(obj.type);
    },
    log: (message) => logs.push(message),
    ...overrides,
  };
  __setVaultPullTestHooks(hook);
  return { calls, sends, logs, events, hook };
}

function assertNoSecretReadSealOrPush({ calls, sends }) {
  assert.equal(calls.getSecret, 0);
  assert.equal(calls.seal, 0);
  assert.equal(sends.some(s => s.type === 'vault:push'), false);
}

async function assertActivePullsEmpty() {
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(__getActiveVaultPullCountForTests(), 0);
}

afterEach(async () => {
  await assertActivePullsEmpty();
  __setVaultPullTestHooks(null);
});

test('vault pull rejects malformed requests before secret read, seal, or push', async () => {
  const malformed = [
    { ...baseMessage, ephPubKey: undefined },
    { ...baseMessage, correlationId: 'corr-non-array', services: 'openai' },
    { ...baseMessage, correlationId: 'corr-non-string', services: ['openai', 42] },
  ];

  for (const msg of malformed) {
    const h = makeHarness();

    await __handleVaultPullForTests(msg);

    assert.deepEqual(h.sends, [{
      type: 'vault:error',
      target: 'node-target',
      correlationId: msg.correlationId,
      code: 'BAD_REQUEST',
    }]);
    assertNoSecretReadSealOrPush(h);
    assert.equal(h.calls.importPublicSpkiB64, 0);
    assert.equal(h.calls.requestUserApproval, 0);
    await assertActivePullsEmpty();
  }
});

test('vault pull rejects invalid requester key before ack or approval', async () => {
  const h = makeHarness({
    importPublicSpkiB64: () => {
      h.calls.importPublicSpkiB64 += 1;
      throw new Error('bad key');
    },
  });

  await __handleVaultPullForTests(baseMessage);

  assert.deepEqual(h.sends, [{
    type: 'vault:error',
    target: 'node-target',
    correlationId: 'corr-vault-pull',
    code: 'BAD_REQUEST',
  }]);
  assert.equal(h.sends.some(s => s.type === 'vault:pull:ack'), false);
  assert.equal(h.calls.requestUserApproval, 0);
  assertNoSecretReadSealOrPush(h);
});

test('vault pull rejects non-exportable, system, and disabled services before reading secrets', async () => {
  for (const service of ['missing-service', 'sivants-jwt', 'anthropic']) {
    const h = makeHarness();

    await __handleVaultPullForTests({ ...baseMessage, correlationId: `corr-${service}`, services: [service] });

    assert.deepEqual(h.sends, [{
      type: 'vault:error',
      target: 'node-target',
      correlationId: `corr-${service}`,
      code: 'NOT_ALLOWED',
    }]);
    assert.equal(h.calls.listSecrets, 1);
    assertNoSecretReadSealOrPush(h);
  }
});

test('vault pull rejects duplicate in-flight correlation without a second approval', async () => {
  let resolveApproval;
  const h = makeHarness({
    requestUserApproval: () => {
      h.calls.requestUserApproval += 1;
      h.events.push('approval');
      return new Promise(resolve => { resolveApproval = resolve; });
    },
  });

  const first = __handleVaultPullForTests(baseMessage);
  assert.equal(h.calls.requestUserApproval, 1);
  assert.equal(__getActiveVaultPullCountForTests(), 1);

  await __handleVaultPullForTests({ ...baseMessage });

  assert.equal(h.calls.requestUserApproval, 1);
  assert.deepEqual(h.sends.at(-1), {
    type: 'vault:error',
    target: 'node-target',
    correlationId: 'corr-vault-pull',
    code: 'DUPLICATE_CORRELATION',
  });
  resolveApproval(false);
  await first;
});

test('vault pull sends ack before invoking user approval', async () => {
  const h = makeHarness({
    requestUserApproval: () => {
      h.calls.requestUserApproval += 1;
      h.events.push('approval');
      return false;
    },
  });

  await __handleVaultPullForTests(baseMessage);

  assert.deepEqual(h.events.slice(0, 2), ['vault:pull:ack', 'approval']);
  assert.equal(h.sends[0].type, 'vault:pull:ack');
  assert.equal(h.calls.getSecret, 0);
  assert.equal(h.calls.seal, 0);
});

test('vault pull denial cancels without reading, sealing, or pushing', async () => {
  const h = makeHarness({
    requestUserApproval: ({ services }) => {
      h.calls.requestUserApproval += 1;
      assert.deepEqual(services, [{ service: 'openai', label: 'OpenAI Local', scope: 'orbit' }]);
      return false;
    },
  });

  await __handleVaultPullForTests(baseMessage);

  assert.deepEqual(h.sends.at(-1), {
    type: 'vault:cancel',
    target: 'node-target',
    correlationId: 'corr-vault-pull',
    reason: 'DENIED',
  });
  assertNoSecretReadSealOrPush(h);
});

test('vault pull aborts on mid-gather read failure without sealing or pushing a partial bundle', async () => {
  const readServices = [];
  const h = makeHarness({
    getSecret: (service) => {
      h.calls.getSecret += 1;
      readServices.push(service);
      return service === 'github' ? null : 'openai-secret-value';
    },
  });

  await __handleVaultPullForTests({ ...baseMessage, services: ['openai', 'github'] });

  assert.deepEqual(readServices, ['openai', 'github']);
  assert.deepEqual(h.sends.at(-1), {
    type: 'vault:error',
    target: 'node-target',
    correlationId: 'corr-vault-pull',
    code: 'READ_FAILED',
  });
  assert.equal(h.calls.seal, 0);
  assert.equal(h.sends.some(s => s.type === 'vault:push'), false);
});

test('approved vault pull seals with the same transcript ref used for verification and pushes no plaintext', async () => {
  let verificationTranscript = null;
  let sealTranscript = null;
  let sealPayload = null;
  let approvalPayload = null;
  const h = makeHarness({
    requestUserApproval: (payload) => {
      h.calls.requestUserApproval += 1;
      approvalPayload = payload;
      return true;
    },
    verificationCode: (transcript) => {
      h.calls.verificationCode += 1;
      verificationTranscript = transcript;
      return '654-321';
    },
    seal: (payload, keypair, requesterPubKey, transcript) => {
      h.calls.seal += 1;
      sealPayload = payload;
      sealTranscript = transcript;
      assert.equal(keypair.publicKeySpkiB64, 'source-public-key');
      assert.deepEqual(requesterPubKey, { type: 'requester-key' });
      return { data: 'sealed-data' };
    },
  });

  await __handleVaultPullForTests({ ...baseMessage, services: ['openai', 'github'] });

  assert.equal(sealTranscript, verificationTranscript);
  assert.deepEqual(approvalPayload, {
    correlationId: 'corr-vault-pull',
    requesterNode: 'node-target',
    services: [
      { service: 'openai', label: 'OpenAI Local', scope: 'orbit' },
      { service: 'github', label: 'GitHub Local', scope: null },
    ],
    code: '654-321',
  });
  assert.deepEqual(sealPayload, [
    { service: 'openai', label: 'OpenAI Local', value: 'openai-secret-value', scope: 'orbit' },
    { service: 'github', label: 'GitHub Local', value: 'github-secret-value', scope: null },
  ]);
  assert.deepEqual(h.sends.at(-1), {
    type: 'vault:push',
    target: 'node-target',
    correlationId: 'corr-vault-pull',
    sealed: { data: 'sealed-data' },
  });

  const outbound = JSON.stringify(h.sends);
  const logText = h.logs.join('\n');
  assert.equal(outbound.includes('openai-secret-value'), false);
  assert.equal(outbound.includes('github-secret-value'), false);
  assert.equal(logText.includes('openai-secret-value'), false);
  assert.equal(logText.includes('github-secret-value'), false);
});
