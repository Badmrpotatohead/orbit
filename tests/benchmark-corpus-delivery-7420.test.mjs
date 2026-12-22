import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createCorpusConsentService } from '../src/benchmark-corpus-consent.js';
import {
  CORPUS_SENT_RETENTION_LIMIT,
  createCorpusContributionOutbox,
} from '../src/benchmark-corpus-outbox.js';
import {
  createCorpusContributionDelivery,
  resolveCorpusSivantsApiKey,
} from '../src/benchmark-corpus-delivery.js';

const fixtureUrl = new URL('./fixtures/benchmark-corpus-v1.json', import.meta.url);

function clone(value) {
  return structuredClone(value);
}

async function fixtureContribution() {
  const fixture = JSON.parse(await readFile(fixtureUrl, 'utf8'));
  return fixture.entries[0];
}

function memoryOutbox(initial) {
  let persisted = clone(initial);
  const saves = [];
  const outbox = createCorpusContributionOutbox({
    load: () => clone(persisted),
    save: next => {
      persisted = clone(next);
      saves.push(clone(next));
    },
  });
  return { outbox, saves, persisted: () => clone(persisted) };
}

function response(status, body = {}, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: name => headers[String(name).toLowerCase()] ?? null },
    json: async () => clone(body),
  };
}

function noTimer() {
  return { unref() {} };
}

async function pendingV2(count = 1) {
  const contribution = await fixtureContribution();
  return {
    version: 3,
    contributionDefault: true,
    pendingRemoteRevoke: null,
    remoteRevokeCompleted: false,
    pendingConsent: [],
    entries: Array.from({ length: count }, (_unused, index) => ({
      contribution: {
        ...clone(contribution),
        id: `${String(index + 1).padStart(8, '0')}-e89b-42d3-a456-426614174000`,
      },
      delivery: {
        state: 'pending', attempts: 0, nextAttemptAt: null, lastError: null, attemptId: null,
      },
    })),
  };
}

test('v1 fixture migrates losslessly into v3 delivery envelopes', async () => {
  const fixture = JSON.parse(await readFile(fixtureUrl, 'utf8'));
  const { outbox, saves } = memoryOutbox(fixture);
  const state = outbox.getState();

  assert.equal(state.version, 3);
  assert.equal(state.contributionDefault, fixture.contributionDefault);
  assert.deepEqual(state.entries.map(entry => entry.contribution), fixture.entries);
  assert.deepEqual(outbox.listPendingCorpusContributions(), fixture.entries);
  assert.equal(state.entries.every(entry => entry.delivery.state === 'pending'), true);
  assert.equal(saves.length, 1);
});

test('two concurrent flush triggers share one claimed network submission', async () => {
  const { outbox } = memoryOutbox(await pendingV2());
  let calls = 0;
  let finishRequest;
  const fetchImpl = () => {
    calls += 1;
    return new Promise(resolve => { finishRequest = resolve; });
  };
  const delivery = createCorpusContributionDelivery({
    outbox,
    fetchImpl,
    getApiKey: async () => 'sk_realistic-test-key',
    idFactory: () => 'attempt-one',
    setTimer: noTimer,
  });

  const first = delivery.flush();
  const second = delivery.flush();
  assert.equal(first, second);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  finishRequest(response(201, { accepted: 1 }));
  await first;
  assert.equal(outbox.getStatus().sentCount, 1);
});

test('restart recovery returns a sending claim to pending without assuming success', async () => {
  const state = await pendingV2();
  state.entries[0].delivery = {
    state: 'sending', attempts: 1, nextAttemptAt: null, lastError: null, attemptId: 'crashed-attempt',
  };
  const { outbox, persisted } = memoryOutbox(state);
  assert.equal(outbox.getState().entries[0].delivery.state, 'pending');
  assert.equal(outbox.getState().entries[0].delivery.attemptId, null);
  assert.equal(persisted().entries[0].delivery.lastError.code, 'crash_recovery');
});

test('only an exact transactional accepted count marks the claimed contribution sent', async () => {
  const { outbox } = memoryOutbox(await pendingV2());
  const delivery = createCorpusContributionDelivery({
    outbox,
    fetchImpl: async () => response(201, { accepted: 0 }),
    getApiKey: async () => 'sk_realistic-test-key',
    setTimer: noTimer,
  });
  await delivery.flush();
  const entry = outbox.getState().entries[0];
  assert.equal(entry.delivery.state, 'pending');
  assert.equal(entry.delivery.lastError.code, 'protocol_mismatch');
});

test('401 and 403 restore valid data to pending without consuming an attempt', async () => {
  for (const status of [401, 403]) {
    const { outbox } = memoryOutbox(await pendingV2());
    const delivery = createCorpusContributionDelivery({
      outbox,
      fetchImpl: async () => response(status, { error: 'Invalid API key' }),
      getApiKey: async () => 'sk_realistic-test-key',
      setTimer: noTimer,
    });
    await delivery.flush();
    const entry = outbox.getState().entries[0];
    assert.equal(entry.delivery.state, 'pending');
    assert.equal(entry.delivery.attempts, 0);
    assert.equal(entry.delivery.lastError.code, 'auth');
  }
});

test('400 and 422 schema rejections fail only their entry and log no response payload content', async () => {
  for (const status of [400, 422]) {
    const { outbox } = memoryOutbox(await pendingV2());
    const logs = [];
    const delivery = createCorpusContributionDelivery({
      outbox,
      fetchImpl: async () => response(status, {
        error: 'invalid_corpus_contribution',
        message: 'Invalid corpus contribution at contribution.tokens.input: expected a number; PRIVATE_PAYLOAD',
      }),
      getApiKey: async () => 'sk_realistic-test-key',
      logFn: message => logs.push(message),
      setTimer: noTimer,
    });
    await delivery.flush();
    assert.equal(outbox.getState().entries[0].delivery.state, 'failed');
    assert.match(logs[0], /contribution\.tokens\.input: expected a number/);
    assert.equal(logs.join('\n').includes('PRIVATE_PAYLOAD'), false);
  }
});

test('429 Retry-After backoff remains durable across a restart', async () => {
  let currentNow = Date.parse('2026-08-27T12:00:00.000Z');
  const firstStore = memoryOutbox(await pendingV2());
  const firstDelivery = createCorpusContributionDelivery({
    outbox: firstStore.outbox,
    fetchImpl: async () => response(429, {}, { 'retry-after': '120' }),
    getApiKey: async () => 'sk_realistic-test-key',
    now: () => currentNow,
    setTimer: noTimer,
  });
  await firstDelivery.flush();
  const saved = firstStore.persisted();
  assert.equal(saved.entries[0].delivery.nextAttemptAt, '2026-08-27T12:02:00.000Z');

  const restarted = memoryOutbox(saved);
  let calls = 0;
  const restartedDelivery = createCorpusContributionDelivery({
    outbox: restarted.outbox,
    fetchImpl: async () => { calls += 1; return response(201, { accepted: 1 }); },
    getApiKey: async () => 'sk_realistic-test-key',
    now: () => currentNow,
    setTimer: noTimer,
  });
  await restartedDelivery.flush();
  assert.equal(calls, 0);
  assert.equal(restarted.outbox.getState().entries[0].delivery.state, 'pending');
});

test('404 remains pending and surfaces as a deployment mismatch', async () => {
  const { outbox } = memoryOutbox(await pendingV2());
  const delivery = createCorpusContributionDelivery({
    outbox,
    fetchImpl: async () => response(404, { error: 'Not found' }),
    getApiKey: async () => 'sk_realistic-test-key',
    setTimer: noTimer,
  });
  await delivery.flush();
  assert.equal(outbox.getState().entries[0].delivery.state, 'pending');
  assert.equal(outbox.getStatus().lastDeliveryError.code, 'deployment_mismatch');
});

test('failed revoke tombstone survives restart, fences new sends, and clears only after DELETE success', async () => {
  let currentNow = Date.parse('2026-08-27T12:00:00.000Z');
  const firstStore = memoryOutbox(await pendingV2());
  firstStore.outbox.beginRemoteRevoke(new Date(currentNow).toISOString());
  const failedDelivery = createCorpusContributionDelivery({
    outbox: firstStore.outbox,
    fetchImpl: async () => { throw new Error('offline'); },
    getApiKey: async () => 'sk_realistic-test-key',
    now: () => currentNow,
    setTimer: noTimer,
  });
  await failedDelivery.flush();
  assert.equal(firstStore.persisted().pendingRemoteRevoke.required, true);

  const future = await fixtureContribution();
  firstStore.outbox.writeCorpusContribution({ ...future, id: '223e4567-e89b-42d3-a456-426614174001' });
  let prematureCalls = 0;
  const fencedDelivery = createCorpusContributionDelivery({
    outbox: firstStore.outbox,
    fetchImpl: async () => { prematureCalls += 1; return response(201, { accepted: 1 }); },
    getApiKey: async () => 'sk_realistic-test-key',
    now: () => currentNow,
    setTimer: noTimer,
  });
  await fencedDelivery.flush();
  assert.equal(prematureCalls, 0);

  currentNow += 61_000;
  const restarted = memoryOutbox(firstStore.persisted());
  const methods = [];
  const recoveredDelivery = createCorpusContributionDelivery({
    outbox: restarted.outbox,
    fetchImpl: async (_url, options) => {
      methods.push(options.method);
      return options.method === 'DELETE' ? response(200, { revoked: 1 }) : response(201, { accepted: 1 });
    },
    getApiKey: async () => 'sk_realistic-test-key',
    now: () => currentNow,
    setTimer: noTimer,
  });
  await recoveredDelivery.flush();
  assert.deepEqual(methods, ['DELETE', 'POST']);
  assert.equal(restarted.outbox.getPendingRemoteRevoke(), null);
  assert.equal(restarted.outbox.getStatus().sentCount, 1);
});

test('a revoke requested during POST prevents a sent transition and orders DELETE after the flight', async () => {
  const store = memoryOutbox(await pendingV2());
  const methods = [];
  let finishPost;
  const delivery = createCorpusContributionDelivery({
    outbox: store.outbox,
    fetchImpl: async (_url, options) => {
      methods.push(options.method);
      if (options.method === 'POST') {
        return new Promise(resolve => { finishPost = resolve; });
      }
      return response(200, { revoked: 1 });
    },
    getApiKey: async () => 'sk_realistic-test-key',
    setTimer: noTimer,
  });

  const flight = delivery.flush();
  await new Promise(resolve => setImmediate(resolve));
  store.outbox.beginRemoteRevoke();
  finishPost(response(201, { accepted: 1 }));
  await flight;

  assert.deepEqual(methods, ['POST', 'DELETE']);
  assert.equal(store.outbox.getPendingRemoteRevoke(), null);
  assert.equal(store.outbox.getStatus().sentCount, 0);
  assert.equal(store.outbox.getState().entries.length, 0);
});

test('missing API key follows the existing JWT provisioning flow and uses the new sk_ key', async () => {
  const reads = [];
  const writes = [];
  const calls = [];
  const key = await resolveCorpusSivantsApiKey({
    vaultReady: () => true,
    getSecretFn: service => {
      reads.push(service);
      return service === 'sivants-jwt' ? 'session.jwt.value' : null;
    },
    setSecretFn: (...args) => writes.push(args),
    provisionLabel: () => 'Orbit-Test-PC',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(201, { key: 'sk_provisioned-test-key', id: 'key-1' });
    },
  });
  assert.equal(key, 'sk_provisioned-test-key');
  assert.deepEqual(reads, ['sivants-api-key', 'sivants-jwt']);
  assert.deepEqual(writes, [['sivants-api-key', 'sk_provisioned-test-key', 'sivants-api-key']]);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer session.jwt.value');
});

test('getSecret API key is sent as the Bearer credential expected by apiKeyAuth', async () => {
  const state = memoryOutbox(await pendingV2());
  const reads = [];
  let authorization = null;
  const getApiKey = options => resolveCorpusSivantsApiKey({
    ...options,
    vaultReady: () => true,
    getSecretFn: service => {
      reads.push(service);
      return service === 'sivants-api-key' ? 'sk_middleware-compatible' : null;
    },
  });
  const delivery = createCorpusContributionDelivery({
    outbox: state.outbox,
    getApiKey,
    fetchImpl: async (_url, options) => {
      authorization = options.headers.Authorization;
      return authorization.startsWith('Bearer sk_')
        ? response(201, { accepted: 1 })
        : response(401, { error: 'Missing or invalid API key' });
    },
    setTimer: noTimer,
  });
  await delivery.flush();
  assert.deepEqual(reads, ['sivants-api-key']);
  assert.equal(authorization, 'Bearer sk_middleware-compatible');
  assert.equal(state.outbox.getStatus().sentCount, 1);
});

test('opportunistic flush rejection cannot fail the consent decision', async () => {
  const store = memoryOutbox(await pendingV2(0));
  store.outbox.setContributionDefault(false);
  const contribution = await fixtureContribution();
  const service = createCorpusConsentService({
    extractor: () => clone(contribution),
    outbox: {
      getContributionDefault: () => store.outbox.getContributionDefault(),
      getStatus: () => store.outbox.getStatus(),
      listPending: () => store.outbox.listPendingCorpusContributions(),
      writeMany: entries => store.outbox.writeCorpusContributions(entries),
      setContributionDefault: enabled => store.outbox.setContributionDefault(enabled),
      revoke: () => store.outbox.beginRemoteRevoke(),
    },
    onQueued: () => Promise.reject(new Error('forced network failure')),
  });
  service.stageCompletedRun({}, { consentKey: 'job-1' });
  assert.deepEqual(service.resolveConsent('job-1', 'contribute'), {
    contributed: true,
    count: 1,
    contributions: [{
      id: '123e4567-e89b-42d3-a456-426614174000',
      models: ['gpt-5.6-sol'],
      mode: 'api',
      language: 'typescript',
      category: 'bug-fix',
    }],
    decision: 'contribute',
  });
  assert.equal(store.outbox.listPendingCorpusContributions().length, 1);
});

test('sent-entry history is bounded to the most recent retention limit', async () => {
  const store = memoryOutbox(await pendingV2(CORPUS_SENT_RETENTION_LIMIT + 1));
  for (let index = 0; index < CORPUS_SENT_RETENTION_LIMIT + 1; index += 1) {
    const attemptId = `attempt-${index}`;
    const claim = store.outbox.claimPending({ attemptId });
    assert.ok(claim);
    assert.equal(store.outbox.completeClaim({ contributionId: claim.contribution.id, attemptId }), true);
  }
  assert.equal(store.outbox.getState().entries.length, CORPUS_SENT_RETENTION_LIMIT);
  assert.equal(store.outbox.getStatus().sentCount, CORPUS_SENT_RETENTION_LIMIT);
});

test('Data screen status copy matches saved, failed, pending-revoke, and completed-revoke language', async () => {
  const source = await readFile(new URL('../src/modules/benchmark-mode.js', import.meta.url), 'utf8');
  const match = source.match(/(function corpusQueueStatusCopy\(state = \{\}\) \{[\s\S]*?\n  \})\n  const CORPUS_REVOKE_COPY/);
  assert.ok(match, 'status copy helper must remain independently testable');
  const copy = Function(`return (${match[1]})`)();

  assert.equal(copy({ savedCount: 3, sentCount: 2, pendingCount: 1, failedCount: 0 }),
    '3 contributions saved on this computer. 2 have been sent. 1 is still waiting to send.');
  assert.equal(copy({ failedCount: 1 }),
    "1 contribution couldn't be sent — Orbit found a data-format problem. Your benchmark results are unaffected.");
  assert.equal(copy({ lastDeliveryError: { code: 'deployment_mismatch' } }),
    "Orbit can't send contributions because this version and the contribution service don't match. Your benchmark results are unaffected.");
  assert.equal(copy({ pendingRemoteRevoke: { required: true } }),
    'Sharing is turned off. Your saved contributions were removed from this computer. Orbit will finish removing previously sent contributions when it can reconnect.');
  assert.equal(copy({ remoteRevokeCompleted: true }),
    'Sharing is off. Previously sent contributions have been removed.');
});
