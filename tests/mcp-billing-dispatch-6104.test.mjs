import assert from 'node:assert/strict';
import test from 'node:test';

import { createBillingToolCategory } from '../src/mcp-tools/billing.js';
import { createMcpToolRegistry } from '../src/mcp-tools/registry.js';

function parseResult(result) {
  assert.equal(typeof result?.content?.[0]?.text, 'string');
  return JSON.parse(result.content[0].text);
}

test('billing dispatch records one successful spend and refuses the next call without double-charging', async () => {
  let providerCalls = 0;
  const billing = createBillingToolCategory({
    config: { projects: {} },
    getSecretFn: () => 'test-api-key',
    getProviderApiKeyFn: (lookup) => lookup('anthropic'),
    logFn: () => {},
    chatOnceFn: async () => {
      providerCalls += 1;
      return {
        text: 'paid response',
        usage: { input: 400_000, output: 0 },
      };
    },
  });
  const registry = createMcpToolRegistry([billing]);
  const context = { mcpSessionId: 'billing-scenario-6104' };

  const happyResult = await registry.execute('orbit_chat_send', {
    message: 'Run the metered happy path.',
    provider: 'anthropic',
  }, context);
  assert.deepEqual(parseResult(happyResult), {
    response: 'paid response',
    usage: { input: 400_000, output: 0 },
    provider: 'anthropic',
    model: '(default)',
    session_spend: 1.2,
  });
  assert.equal(happyResult.isError, undefined);
  assert.equal(providerCalls, 1);

  const refusedResult = await registry.execute('orbit_chat_send', {
    message: 'This call must be refused at the spend cap.',
    provider: 'anthropic',
  }, context);
  assert.equal(refusedResult.isError, true);
  assert.deepEqual(parseResult(refusedResult), {
    error: 'Session spend cap reached ($1.2000 accumulated). Pass confirm_spend: true to ask the operator to allow another $1.00.',
    session_total: 1.2,
    cap: 1,
  });
  assert.equal(providerCalls, 1, 'refusal must not invoke or bill the provider a second time');

  const repeatedRefusal = await registry.execute('orbit_chat_send', {
    message: 'A retry must remain free.',
    provider: 'anthropic',
  }, context);
  assert.deepEqual(parseResult(repeatedRefusal), parseResult(refusedResult));
  assert.equal(providerCalls, 1, 'repeated refusal must not double-charge');
});

test('billing category includes balance, transaction, top-up, and spend-metered tools', () => {
  const billing = createBillingToolCategory({ config: { projects: {} } });
  for (const name of [
    'is_get_balance',
    'is_get_transactions',
    'is_topup_credits',
    'orbit_chat_send',
    'orbit_image_generate',
    'orbit_stripe_summary',
  ]) {
    assert.equal(billing.toolNames.includes(name), true, `${name} must route through billing`);
  }
});
