import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  __getPendingVaultRequesterCountForTests,
  __handleVaultMsgForTests,
  __setVaultRequesterTestHooks,
  importVaultKeys,
  requestVaultList,
} from '../src/relay-client.js';
import { verificationCode } from '../src/vault-transfer-crypto.js';

function makeHarness(overrides = {}) {
  const sends = [];
  const setCalls = [];
  const logs = [];
  const hook = {
    nodeName: 'requester-node',
    generateEphemeralKeypair: () => ({
      publicKeySpkiB64: 'requester-public-key',
      privateKey: { type: 'requester-private-key' },
    }),
    verificationCode,
    open: () => [],
    setSecret: (service, value, label, scope) => {
      assert.equal(typeof value, 'string');
      setCalls.push({ service, label, scope });
    },
    listSecrets: () => [],
    getSecretStatus: () => ({ status: 'not_found' }),
    send: obj => sends.push(JSON.parse(JSON.stringify(obj))),
    log: message => logs.push(message),
    ...overrides,
  };
  __setVaultRequesterTestHooks(hook);
  return { hook, sends, setCalls, logs };
}

async function assertPendingEmpty() {
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(__getPendingVaultRequesterCountForTests(), 0);
}

afterEach(async () => {
  __setVaultRequesterTestHooks(null);
  await assertPendingEmpty();
});

test('requestVaultList resolves sanitized metadata only', async () => {
  const h = makeHarness();
  const promise = requestVaultList('source-node', 100);
  const correlationId = h.sends[0].correlationId;

  (await __handleVaultMsgForTests({
    type: 'vault:list:result',
    correlationId,
    services: [
      {
        service: 'openai',
        label: 'OpenAI',
        scope: 'orbit',
        value: 'secret-value',
        secret: 'secret-value',
        token: 'secret-value',
        data: 'secret-value',
        sealed: {},
        iv: 'iv',
        tag: 'tag',
        srcEphPubKey: 'source-public-key',
      },
    ],
  }));

  const services = await promise;
  assert.deepEqual(services, [{ service: 'openai', label: 'OpenAI', scope: 'orbit' }]);
  assert.deepEqual(Object.keys(services[0]), ['service', 'label', 'scope']);
});

test('requestVaultList rejects bad args and times out with cleanup', async () => {
  const h = makeHarness();
  await assert.rejects(requestVaultList('', 100), /bad_args/);

  const timeoutPromise = requestVaultList('source-node', 10);
  const correlationId = h.sends.at(-1).correlationId;
  await assert.rejects(timeoutPromise, /list_timeout/);
  (await __handleVaultMsgForTests({
    type: 'vault:list:result',
    correlationId,
    services: [{ service: 'openai', label: 'OpenAI', value: 'late-secret' }],
  }));
  await assertPendingEmpty();
});

test('importVaultKeys rejects bad args before sending', async () => {
  const h = makeHarness();
  await assert.rejects(importVaultKeys('', ['openai']), /bad_args/);
  await assert.rejects(importVaultKeys('source-node', []), /bad_args/);
  await assert.rejects(importVaultKeys('source-node', ['openai', '']), /bad_args/);
  assert.deepEqual(h.sends, []);
});

test('requester transcript deep-equals source transcript before verificationCode', async () => {
  let comparedBeforeCode = false;
  let requesterTranscript = null;
  let comparisonError = null;
  const h = makeHarness({
    verificationCode: (transcript) => {
      requesterTranscript = transcript;
      const sourceStyleTranscript = {
        protocol: 'orbit-vault-transfer-v1',
        accountId: transcript.accountId,
        correlationId: h.sends[0].correlationId,
        sourceNode: 'source-node',
        targetNode: h.sends[0].sourceNodeId || h.sends[0].sourceNode,
        requesterPubKey: 'requester-public-key',
        sourcePubKey: 'source-public-key',
        serviceSlugs: ['openai', 'github'],
      };
      comparedBeforeCode = true;
      try {
        assert.deepEqual(requesterTranscript, sourceStyleTranscript);
      } catch (err) {
        comparisonError = err;
        throw err;
      }
      return verificationCode(transcript);
    },
  });
  let shownCode = null;
  const promise = importVaultKeys('source-node', ['openai', 'github'], {
    timeoutMs: 100,
    onCode: code => { shownCode = code; },
  });
  const correlationId = h.sends[0].correlationId;

  (await __handleVaultMsgForTests({
    type: 'vault:pull:ack',
    from: 'source-node',
    correlationId,
    sourcePubKey: 'source-public-key',
  }));

  assert.equal(comparedBeforeCode, true);
  assert.ifError(comparisonError);
  assert.equal(shownCode, verificationCode(requesterTranscript));
  (await __handleVaultMsgForTests({ type: 'vault:cancel', from: 'source-node', correlationId, reason: 'DENIED' }));
  await assert.rejects(promise, /DENIED/);
});

test('happy path imports only non-existing services and surfaces skipped conflicts', async () => {
  const h = makeHarness({
    listSecrets: () => [{ service: 'openai', label: 'OpenAI Existing' }],
    open: () => [
      { service: 'openai', label: 'OpenAI Incoming', value: 'openai-secret-value', scope: null },
      { service: 'github', label: 'GitHub Incoming', value: 'github-secret-value', scope: 'orbit' },
    ],
  });
  let codeShown = false;
  const promise = importVaultKeys('source-node', ['openai', 'github'], {
    timeoutMs: 100,
    onCode: () => { codeShown = true; },
  });
  const correlationId = h.sends[0].correlationId;

  (await __handleVaultMsgForTests({ type: 'vault:pull:ack', from: 'source-node', correlationId, sourcePubKey: 'source-public-key' }));
  assert.equal(codeShown, true);
  (await __handleVaultMsgForTests({ type: 'vault:push', from: 'source-node', correlationId, sealed: { data: 'sealed' } }));

  assert.deepEqual(await promise, {
    imported: 1,
    skipped: [{ service: 'openai', label: 'OpenAI Incoming', scope: null }],
    total: 2,
    failures: [],
  });
  assert.deepEqual(h.setCalls, [{ service: 'github', label: 'GitHub Incoming', scope: 'orbit' }]);
  const spyText = JSON.stringify({ sends: h.sends, setCalls: h.setCalls, logs: h.logs });
  assert.equal(spyText.includes('openai-secret-value'), false);
  assert.equal(spyText.includes('github-secret-value'), false);
});

test('INVALID_BUNDLE rejects before any write for malformed or unrequested items', async () => {
  for (const opened of [
    [{ service: '', label: 'Bad', value: 'bad-secret' }],
    [{ service: 'anthropic', label: 'Extra', value: 'extra-secret' }],
    [{ service: 'openai', label: 'Missing value' }],
  ]) {
    const h = makeHarness({ open: () => opened });
    const promise = importVaultKeys('source-node', ['openai'], { timeoutMs: 100 });
    const correlationId = h.sends[0].correlationId;

    (await __handleVaultMsgForTests({ type: 'vault:pull:ack', from: 'source-node', correlationId, sourcePubKey: 'source-public-key' }));
    (await __handleVaultMsgForTests({ type: 'vault:push', from: 'source-node', correlationId, sealed: { data: 'sealed' } }));

    await assert.rejects(promise, /INVALID_BUNDLE/);
    assert.deepEqual(h.setCalls, []);
    await assertPendingEmpty();
  }
});

test('vault:push before ack rejects PUSH_BEFORE_ACK without writing', async () => {
  const h = makeHarness({ open: () => [{ service: 'openai', label: 'OpenAI', value: 'secret' }] });
  const promise = importVaultKeys('source-node', ['openai'], { timeoutMs: 100 });
  const correlationId = h.sends[0].correlationId;

  (await __handleVaultMsgForTests({ type: 'vault:push', from: 'source-node', correlationId, sealed: { data: 'sealed' } }));

  await assert.rejects(promise, /PUSH_BEFORE_ACK/);
  assert.deepEqual(h.setCalls, []);
});

test('open throw and onCode throw reject without writing', async () => {
  {
    const h = makeHarness({ open: () => { throw new Error('bad seal'); } });
    const promise = importVaultKeys('source-node', ['openai'], { timeoutMs: 100 });
    const correlationId = h.sends[0].correlationId;
    (await __handleVaultMsgForTests({ type: 'vault:pull:ack', from: 'source-node', correlationId, sourcePubKey: 'source-public-key' }));
    (await __handleVaultMsgForTests({ type: 'vault:push', from: 'source-node', correlationId, sealed: { data: 'sealed' } }));
    await assert.rejects(promise, /open_failed/);
    assert.deepEqual(h.setCalls, []);
    await assertPendingEmpty();
  }

  {
    const h = makeHarness();
    const promise = importVaultKeys('source-node', ['openai'], {
      timeoutMs: 100,
      onCode: () => { throw new Error('ui failed'); },
    });
    const correlationId = h.sends[0].correlationId;
    (await __handleVaultMsgForTests({ type: 'vault:pull:ack', from: 'source-node', correlationId, sourcePubKey: 'source-public-key' }));
    await assert.rejects(promise, /code_error/);
    (await __handleVaultMsgForTests({ type: 'vault:push', from: 'source-node', correlationId, sealed: { data: 'sealed' } }));
    assert.deepEqual(h.setCalls, []);
  }
});

test('vault cancel and error reject with reason without writing', async () => {
  for (const msg of [
    { type: 'vault:cancel', reason: 'DENIED' },
    { type: 'vault:error', code: 'NOT_ALLOWED' },
  ]) {
    const h = makeHarness();
    const promise = importVaultKeys('source-node', ['openai'], { timeoutMs: 100 });
    const correlationId = h.sends[0].correlationId;

    (await __handleVaultMsgForTests({ ...msg, from: 'source-node', correlationId }));

    await assert.rejects(promise, new RegExp(msg.reason || msg.code));
    assert.deepEqual(h.setCalls, []);
    await assertPendingEmpty();
  }
});

test('timeout rejects and late ack/push cannot write', async () => {
  const h = makeHarness({ open: () => [{ service: 'openai', label: 'OpenAI', value: 'late-secret' }] });
  const promise = importVaultKeys('source-node', ['openai'], { timeoutMs: 10 });
  const correlationId = h.sends[0].correlationId;

  await assert.rejects(promise, /import_timeout/);
  (await __handleVaultMsgForTests({ type: 'vault:pull:ack', from: 'source-node', correlationId, sourcePubKey: 'source-public-key' }));
  (await __handleVaultMsgForTests({ type: 'vault:push', from: 'source-node', correlationId, sealed: { data: 'sealed' } }));

  assert.deepEqual(h.setCalls, []);
  await assertPendingEmpty();
});

// Production timeout timers are unref'd; keep this fixture alive to observe cleanup.
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));
