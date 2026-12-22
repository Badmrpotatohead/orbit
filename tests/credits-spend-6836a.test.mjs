import assert from 'node:assert/strict';
import test from 'node:test';
import { spendCredits } from '../src/credits.js';

test('spendCredits sends sivants-api raw-cost contract body for billable calls', async () => {
  const requests = [];
  const result = await spendCredits('gemini-3.1-flash-lite', {
    input: 120,
    output: 45,
    callType: 'apollo-chat',
  }, {
    getJwt: async () => 'test-jwt',
    calculateCost: async () => 0.012345,
    fetchFn: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, status: 200 };
    },
    invalidateBalanceCache: () => {},
  });

  assert.deepEqual(result, { ok: true, cost: 0.012345 });
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /\/credits\/spend$/);
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    provider: 'google',
    model: 'gemini-3.1-flash-lite',
    input_tokens: 120,
    output_tokens: 45,
    raw_cost_usd: 0.012345,
    call_type: 'apollo_chat',
  });
});

test('spendCredits never posts subscription-estimate call types', async () => {
  let posted = false;
  const result = await spendCredits('claude-opus-4-8', {
    input: 1_000,
    output: 500,
    call_type: 'claude-subscription',
  }, {
    getJwt: async () => { throw new Error('subscription estimates must skip authentication'); },
    fetchFn: async () => { posted = true; },
  });

  assert.deepEqual(result, { ok: true, skipped: 'subscription_estimate' });
  assert.equal(posted, false);
});
