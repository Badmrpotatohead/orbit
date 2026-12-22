import { ALLOW_SIVANTS_ROUTE_GATE } from './helpers/ai-access-test-gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { SIVANTS_HAIKU_HELPER_CALL_TYPES } from '../src/config.js';

const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const start = source.indexOf('async function callAnthropicSivants(');
const end = source.indexOf('\nfunction resolveOpenAiSivantsMaxTokens', start);

function createTransport(calls) {
  const sandbox = {
    normalizeApiUsageCallType: (callType) => String(callType || 'other').trim().replaceAll('-', '_'),
    getAiAccessGate: () => ALLOW_SIVANTS_ROUTE_GATE, resolveSivantsJwt: () => 'test-session',
    spendGate: { assertSivantsSpendAllowed: async () => ({ settle: async () => {} }) },
    randomUUID: () => 'idempotency-key',
    log: () => {},
    fetch: async (_url, request) => {
      calls.push(JSON.parse(request.body));
      return {
        status: 200,
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          usage: { inputTokens: 4, outputTokens: 2 },
        }),
      };
    },
  };
  vm.createContext(sandbox);
  return vm.runInContext(`${source.slice(start, end)}\ncallAnthropicSivants`, sandbox);
}

test('Anthropic Sivants proxy sends callType on the wire for every Haiku helper', async () => {
  const calls = [];
  const callAnthropicSivants = createTransport(calls);

  for (const callType of SIVANTS_HAIKU_HELPER_CALL_TYPES) {
    await callAnthropicSivants('claude-haiku-5-5', {
      contents: [{ role: 'user', parts: [{ text: 'Help.' }] }],
    }, { callType, thinking: { type: 'disabled' } });
  }

  assert.deepEqual(calls.map((payload) => payload.callType), SIVANTS_HAIKU_HELPER_CALL_TYPES);
  assert.equal(calls.every((payload) => payload.provider === 'anthropic'), true);
});

test('Anthropic Sivants credit failures use feature-neutral copy', async () => {
  const sandbox = {
    normalizeApiUsageCallType: () => 'integrity_triage',
    getAiAccessGate: () => ALLOW_SIVANTS_ROUTE_GATE, resolveSivantsJwt: () => 'test-session',
    spendGate: { assertSivantsSpendAllowed: async () => ({ settle: async () => {} }) },
    randomUUID: () => 'idempotency-key',
    log: () => {},
    fetch: async () => ({ status: 402, ok: false, json: async () => ({}) }),
  };
  vm.createContext(sandbox);
  const callAnthropicSivants = vm.runInContext(`${source.slice(start, end)}\ncallAnthropicSivants`, sandbox);

  await assert.rejects(
    callAnthropicSivants('claude-haiku-5-5', { contents: [] }, { callType: 'integrity_triage' }),
    /this Claude request/,
  );
});
