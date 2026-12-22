import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  __getVaultSyncCountsForTests,
  __handleVaultMsgForTests,
  __setVaultSyncTestHooks,
  syncVaultEntryToNode,
} from '../src/relay-client.js';
import {
  generateEphemeralKeypair,
  importPublicSpkiB64,
  open,
  seal,
} from '../src/vault-transfer-crypto.js';

function makeHarness(overrides = {}) {
  const sends = [];
  const logs = [];
  const hook = {
    accountId: 'account-id',
    senderIdentity: { sourceNode: 'Source PC', sourceNodeId: 'source-id' },
    generateEphemeralKeypair: () => ({
      publicKeySpkiB64: 'sender-public-key',
      privateKey: { type: 'sender-private-key' },
    }),
    importPublicSpkiB64: value => ({ imported: value }),
    seal: () => ({ ciphertext: 'encrypted-payload' }),
    open: () => [],
    setSecret: () => ({ ok: true }),
    getSecretStatus: () => ({ status: 'not_found' }),
    send: message => sends.push(JSON.parse(JSON.stringify(message))),
    log: message => logs.push(message),
    ...overrides,
  };
  __setVaultSyncTestHooks(hook);
  return { hook, sends, logs };
}

afterEach(() => {
  __setVaultSyncTestHooks(null);
  assert.deepEqual(__getVaultSyncCountsForTests(), { outgoing: 0, incoming: 0 });
});

test('outbound vault sync seals one service and resolves only after destination persistence acknowledgement', async () => {
  let sealedBundle = null;
  const h = makeHarness({
    seal: (bundle) => {
      sealedBundle = bundle;
      return { ciphertext: 'encrypted-payload' };
    },
  });
  const promise = syncVaultEntryToNode('target-id', {
    service: 'openai',
    value: 'super-secret-value',
    label: 'OpenAI',
    scope: 'orbit',
  }, { timeoutMs: 100 });
  const prepare = h.sends[0];

  assert.equal(prepare.type, 'vault:sync:prepare');
  assert.equal(JSON.stringify(prepare).includes('super-secret-value'), false);
  (await __handleVaultMsgForTests({
    type: 'vault:sync:ready',
    sourceNode: 'Target PC',
    sourceNodeId: 'target-id',
    correlationId: prepare.correlationId,
    targetPubKey: 'target-public-key',
  }));

  assert.deepEqual(sealedBundle, [{
    service: 'openai',
    value: 'super-secret-value',
    label: 'OpenAI',
    scope: 'orbit',
  }]);
  assert.equal(h.sends[1].type, 'vault:sync:write');
  assert.equal(JSON.stringify(h.sends).includes('super-secret-value'), false);

  let settled = false;
  promise.then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  (await __handleVaultMsgForTests({
    type: 'vault:sync:result',
    sourceNode: 'Target PC',
    sourceNodeId: 'target-id',
    correlationId: prepare.correlationId,
    status: 'updated',
  }));
  assert.deepEqual(await promise, { status: 'updated', code: null });
});

test('receiving vault sync overwrites only the requested service and acknowledges after readback', async () => {
  const values = new Map([
    ['openai::orbit', 'old-openai-value'],
    ['github::orbit', 'untouched-github-value'],
  ]);
  const writes = [];
  const h = makeHarness({
    senderIdentity: { sourceNode: 'Target PC', sourceNodeId: 'target-id' },
    generateEphemeralKeypair: () => ({
      publicKeySpkiB64: 'target-public-key',
      privateKey: { type: 'target-private-key' },
    }),
    open: () => [{ service: 'openai', value: 'new-openai-value', label: 'OpenAI', scope: 'orbit' }],
    setSecret: (service, value, label, scope) => {
      writes.push({ service, label, scope });
      values.set(`${service}::${scope}`, value);
    },
    getSecretStatus: (service, scope) => ({ status: 'ok', value: values.get(`${service}::${scope}`) }),
  });

  (await __handleVaultMsgForTests({
    type: 'vault:sync:prepare',
    sourceNode: 'Source PC',
    sourceNodeId: 'source-id',
    correlationId: 'sync-correlation',
    senderPubKey: 'sender-public-key',
    service: 'openai',
    label: 'OpenAI',
    scope: 'orbit',
  }));
  (await __handleVaultMsgForTests({
    type: 'vault:sync:write',
    sourceNode: 'Source PC',
    sourceNodeId: 'source-id',
    correlationId: 'sync-correlation',
    sealed: { ciphertext: 'encrypted-payload' },
  }));

  assert.deepEqual(writes, [{ service: 'openai', label: 'OpenAI', scope: 'orbit' }]);
  assert.equal(values.get('openai::orbit'), 'new-openai-value');
  assert.equal(values.get('github::orbit'), 'untouched-github-value');
  assert.equal(h.sends.at(-1).type, 'vault:sync:result');
  assert.equal(h.sends.at(-1).status, 'updated');
  assert.equal(JSON.stringify({ sends: h.sends, logs: h.logs }).includes('new-openai-value'), false);
});

test('receiver reports failure when persistence readback does not match', async () => {
  const h = makeHarness({
    senderIdentity: { sourceNode: 'Target PC', sourceNodeId: 'target-id' },
    generateEphemeralKeypair: () => ({ publicKeySpkiB64: 'target-public-key', privateKey: {} }),
    open: () => [{ service: 'openai', value: 'new-value', label: 'OpenAI', scope: null }],
    getSecretStatus: () => ({ status: 'ok', value: 'different-value' }),
  });

  (await __handleVaultMsgForTests({
    type: 'vault:sync:prepare',
    sourceNodeId: 'source-id',
    correlationId: 'sync-correlation',
    senderPubKey: 'sender-public-key',
    service: 'openai',
    scope: null,
  }));
  (await __handleVaultMsgForTests({
    type: 'vault:sync:write',
    sourceNodeId: 'source-id',
    correlationId: 'sync-correlation',
    sealed: { ciphertext: 'encrypted-payload' },
  }));

  assert.equal(h.sends.at(-1).status, 'failed');
  assert.equal(h.sends.at(-1).code, 'PERSISTENCE_NOT_CONFIRMED');
});

test('missing destination acknowledgement fails instead of claiming durable queueing', async () => {
  const h = makeHarness();
  const result = await syncVaultEntryToNode('offline-id', {
    service: 'openai',
    value: 'super-secret-value',
    label: 'OpenAI',
    scope: null,
  }, { timeoutMs: 10 });

  assert.deepEqual(result, { status: 'failed', code: 'NO_PERSISTENCE_ACK' });
  assert.equal(JSON.stringify({ result, sends: h.sends }).toLowerCase().includes('queued'), false);
  assert.equal(JSON.stringify(h.sends).includes('super-secret-value'), false);
});

test('two node identities complete the real encrypted prepare-write-persistence-result protocol', async () => {
  const wire = [];
  const stored = new Map([['github::orbit', 'unrelated-value']]);
  const useNode = (sourceNode, sourceNodeId, overrides = {}) => {
    __setVaultSyncTestHooks({
      accountId: 'account-id',
      senderIdentity: { sourceNode, sourceNodeId },
      generateEphemeralKeypair,
      importPublicSpkiB64,
      seal,
      open,
      setSecret: (service, value, _label, scope) => stored.set(`${service}::${scope}`, value),
      getSecretStatus: (service, scope) => ({ status: 'ok', value: stored.get(`${service}::${scope}`) }),
      send: message => wire.push(JSON.parse(JSON.stringify(message))),
      log: () => {},
      ...overrides,
    });
  };

  useNode('Source PC', 'source-id');
  const promise = syncVaultEntryToNode('target-id', {
    service: 'openai',
    value: 'real-round-trip-secret',
    label: 'OpenAI',
    scope: 'orbit',
  }, { timeoutMs: 500 });
  const prepare = wire.shift();

  useNode('Target PC', 'target-id');
  (await __handleVaultMsgForTests(prepare));
  const ready = wire.shift();

  useNode('Source PC', 'source-id');
  (await __handleVaultMsgForTests(ready));
  const write = wire.shift();
  assert.equal(JSON.stringify(write).includes('real-round-trip-secret'), false);

  useNode('Target PC', 'target-id');
  (await __handleVaultMsgForTests(write));
  const result = wire.shift();

  useNode('Source PC', 'source-id');
  (await __handleVaultMsgForTests(result));

  assert.deepEqual(await promise, { status: 'updated', code: null });
  assert.equal(stored.get('openai::orbit'), 'real-round-trip-secret');
  assert.equal(stored.get('github::orbit'), 'unrelated-value');
  assert.equal(JSON.stringify({ prepare, ready, write, result }).includes('real-round-trip-secret'), false);
});

// Production timeout timers are unref'd; keep this fixture alive to observe cleanup.
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));
