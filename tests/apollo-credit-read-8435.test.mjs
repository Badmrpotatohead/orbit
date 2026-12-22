import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSystemPrompt } from '../src/apollo/system-prompt.js';
import {
  APOLLO_ALWAYS_LOADED_TOOL_NAMES,
  buildApolloModelToolDefinitions,
  buildApolloTurnToolDefinitions,
} from '../src/apollo/apollo-tool-schema.js';
import { classifyApolloAction, APOLLO_GATE_DECISIONS } from '../src/apollo/action-gate.js';
import { createToolExecutor, ORBIT_TOOL_DEFS } from '../src/tools.js';
import { createApolloHarness, user, modelResponse } from './helpers/apollo-agent-harness.mjs';

const CREDIT_READ_TOOLS = ['is_get_balance', 'is_get_transactions'];
const CREDIT_NAME = /balance|transaction|topup|refund|credit/i;
const CREDIT_LINE = 'For credit questions, call `is_get_balance` and `is_get_transactions` and state the balance and the recent charges plainly, including any failed generation that was charged.';

const PROMPT_CONTEXT = {
  activeProject: null,
  queueState: { pending: [], running: [], waiting: [] },
  recentCompletions: [],
  serverStatus: {},
  sandboxState: {},
  runningSessions: [],
  capturedAt: '2026-11-03T00:00:00.000Z',
};

function creditToolNames(names) {
  return names.filter((name) => CREDIT_NAME.test(name)).sort();
}

function installStudioCreditFetch() {
  const realFetch = globalThis.fetch.bind(globalThis);
  const hits = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    let port = '';
    try { port = new URL(href).port; } catch { /* non-URL fetch stays on the real client */ }
    if (port !== '4854') return realFetch(url, init);
    hits.push(href);
    if (href.includes('/api/credits/transactions')) {
      return new Response(JSON.stringify([
        { id: 'gen-9', amount: 18, type: 'charge', status: 'failed', description: 'image generation', charged: true },
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (href.includes('/api/credits')) {
      return new Response(JSON.stringify({ balance: 37, credits: 37 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'unexpected studio path' }), { status: 404, headers: { 'content-type': 'application/json' } });
  };
  return { hits, restore() { globalThis.fetch = realFetch; } };
}

test('Apollo credit schema is exactly the two read tools', () => {
  const modelNames = buildApolloModelToolDefinitions(ORBIT_TOOL_DEFS).map((tool) => tool.name);
  const turnNames = buildApolloTurnToolDefinitions(ORBIT_TOOL_DEFS).map((tool) => tool.name);
  assert.deepEqual(creditToolNames(modelNames), CREDIT_READ_TOOLS);
  assert.deepEqual(creditToolNames(turnNames), CREDIT_READ_TOOLS);
  assert.deepEqual(creditToolNames(APOLLO_ALWAYS_LOADED_TOOL_NAMES), CREDIT_READ_TOOLS);
  for (const name of CREDIT_READ_TOOLS) {
    const decision = classifyApolloAction(name, {});
    assert.equal(decision.decision, APOLLO_GATE_DECISIONS.RUN, name);
    assert.equal(decision.tier, 'read', name);
  }
  assert.equal(modelNames.includes('is_topup_credits'), false);
  assert.equal(classifyApolloAction('is_topup_credits', {}).decision, APOLLO_GATE_DECISIONS.GATE);

  const prompt = buildSystemPrompt(PROMPT_CONTEXT);
  const occurrences = prompt.split(CREDIT_LINE).length - 1;
  assert.equal(occurrences, 1);
  assert.doesNotMatch(prompt, /is\.topupCredits|is_topup_credits/);
});

test('credit readers reuse the Image Studio balance and transaction reads', async () => {
  const studio = installStudioCreditFetch();
  try {
    const execute = createToolExecutor({ projects: {} });
    const balance = await execute('is_get_balance', {});
    const transactions = await execute('is_get_transactions', {});
    assert.equal(balance.status, 'ok');
    assert.equal(balance.data.balance, 37);
    assert.match(balance.summary, /37/);
    assert.equal(transactions.status, 'ok');
    assert.equal(transactions.data[0].amount, 18);
    assert.equal(transactions.data[0].status, 'failed');
    assert.ok(studio.hits.some((href) => href.endsWith('/api/credits')));
    assert.ok(studio.hits.some((href) => href.endsWith('/api/credits/transactions')));
  } finally {
    studio.restore();
  }
});

test('a scripted "my credits have been drained?" turn calls both readers and answers with their numbers', async () => {
  const studio = installStudioCreditFetch();
  const fixture = await createApolloHarness({
    callProvider: async (_model, body) => {
      const declared = body.tools[0].functionDeclarations.map((tool) => tool.name);
      assert.deepEqual(creditToolNames(declared), CREDIT_READ_TOOLS);
      const responses = body.contents.flatMap((message) => message.parts || []).filter((part) => part.functionResponse);
      if (!responses.length) {
        return modelResponse([
          { functionCall: { name: 'is_get_balance', args: {} } },
          { functionCall: { name: 'is_get_transactions', args: {} } },
        ]);
      }
      const evidence = JSON.stringify(responses);
      const balance = evidence.match(/"balance":\s*(\d+)/)?.[1];
      const charged = evidence.match(/"amount":\s*(\d+)/)?.[1];
      assert.ok(balance, evidence);
      assert.ok(charged, evidence);
      return modelResponse([{ text: `Balance is ${balance}. A failed generation was charged ${charged}.` }]);
    },
  });
  try {
    const result = await fixture.turn([user('my credits have been drained?')]);
    assert.equal(result.terminal.type, 'done');
    assert.match(result.text, /Balance is 37/);
    assert.match(result.text, /charged 18/);
    assert.deepEqual(fixture.calls.map((call) => call.name).sort(), CREDIT_READ_TOOLS);
  } finally {
    studio.restore();
    await fixture.close();
  }
});
