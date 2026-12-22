import test from 'node:test';
import assert from 'node:assert/strict';

import { fetchCorpusDrift } from '../src/benchmark-corpus-drift.js';

const RESPONSE = {
  periods: { current: '2026-08', previous: '2026-07', timezone: 'UTC' },
  models: [],
};

test('corpus drift uses the sivants-api-key for one authenticated aggregate read', async () => {
  const calls = [];
  const result = await fetchCorpusDrift({
    getSecretFn(name) {
      assert.equal(name, 'sivants-api-key');
      return 'sk_fixture';
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 200, json: async () => RESPONSE };
    },
    apiBaseUrl: 'https://fixture.invalid',
  });

  assert.deepEqual(result, { statusCode: 200, body: RESPONSE });
  assert.equal(calls.length, 1);
  // include=review opts in to the schema v2 Completeness/Quality axes.
  assert.equal(calls[0].url, 'https://fixture.invalid/api/benchmark/corpus/drift?include=review');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer sk_fixture');
  assert.equal(calls[0].options.method, undefined);
});

test('corpus drift fails closed without a credential and does not use a Sivants JWT fallback', async () => {
  let fetches = 0;
  const result = await fetchCorpusDrift({
    getSecretFn(name) {
      assert.equal(name, 'sivants-api-key');
      return null;
    },
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('must not fetch');
    },
  });

  assert.equal(fetches, 0);
  assert.deepEqual(result, { statusCode: 503, body: { error: 'community_trends_unavailable' } });
});

test('corpus drift turns transport and protocol failures into a quiet unavailable response', async () => {
  const transport = await fetchCorpusDrift({
    getSecretFn: () => 'sk_fixture',
    fetchImpl: async () => { throw new Error('fixture transport failure'); },
  });
  assert.deepEqual(transport, { statusCode: 502, body: { error: 'community_trends_unavailable' } });

  const protocol = await fetchCorpusDrift({
    getSecretFn: () => 'sk_fixture',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => null }),
  });
  assert.deepEqual(protocol, { statusCode: 502, body: { error: 'community_trends_unavailable' } });
});
