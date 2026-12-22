import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createDecisionEngine, compareDecisions } =
  require('../defaults/plugins/orbit-apollo-live/decision-engine-factory.js');

const jevResponse = intent => ({ model: 'jev-latest', answers: {
  intent: { type: 'choice', choice: intent, confidence: 0.93,
    probabilities: { outward: intent === 'outward' ? 0.93 : 0.07,
      answer: intent === 'answer' ? 0.93 : 0.07 } },
  addressed: { type: 'noul', noul: 0.96 }, referent: { type: 'noul', noul: 0.88 },
}, usage: { input_tokens: 11, output_tokens: 4 } });

const openaiDecision = { intent: 'answer', summary: 'A draft answer', target: null,
  body: 'The exact draft answer', clarification: null,
  addressedConfidence: 0.99, intentConfidence: 0.98, referentConfidence: 0.99 };
const openaiResponse = decision => ({ status: 'completed', model: 'gpt-6-luna',
  output: [{ type: 'message', status: 'completed',
    content: [{ type: 'output_text', text: JSON.stringify(decision) }] }],
  usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 } });

function response(value) {
  return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(value) };
}

test('Jev-only classifier uses current choice rubric map and noul answers', async () => {
  const calls = [];
  const engine = createDecisionEngine({ decisionEngine: 'jev', jevApiKey: 'jev-key',
    fetchImpl: async (url, init) => { calls.push({ url, init }); return response(jevResponse('outward')); } });
  const result = await engine.decide({ command: 'Hey Apollo, send this', segments: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.typesafe.ai/v1/systemone');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, 'jev-latest');
  assert.equal(body.questions.intent.type, 'choice');
  assert.equal(body.questions.intent.criteria.outward, 'Would affect a person or external system');
  assert.equal(Array.isArray(body.questions.intent.criteria), false);
  assert.equal(body.questions.addressed.type, 'noul');
  assert.equal(result.decision.intent, 'outward');
  assert.equal(result.decision.body, 'Hey Apollo, send this');
  assert.equal(result.decision.addressedConfidence, 0.96);
  assert.equal(result.decision.referentConfidence, 0.88);
  assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 4, totalTokens: 15 });
});

test('optional OpenAI prose cannot downgrade an outward Jev classification', async () => {
  const calls = [];
  const engine = createDecisionEngine({ decisionEngine: 'jev', jevApiKey: 'jev-key',
    apiKey: 'openai-key', fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return url.includes('typesafe.ai') ? response(jevResponse('outward'))
        : response(openaiResponse(openaiDecision));
    } });
  const result = await engine.decide({ command: 'Hey Apollo, email the report', segments: [] });
  assert.equal(calls.length, 2);
  assert.equal(result.decision.intent, 'outward');
  assert.equal(result.decision.body, openaiDecision.body);
  assert.equal(result.decision.intentConfidence, 0.93);
  assert.deepEqual(result.usage, { inputTokens: 31, outputTokens: 12, totalTokens: 43 });
  assert.equal(result.model, 'jev-latest + gpt-6-luna');
});

test('Jev classification and optional OpenAI writer share the bounded project/tool catalog', async () => {
  const calls = [];
  const engine = createDecisionEngine({ decisionEngine: 'jev', jevApiKey: 'jev-key',
    apiKey: 'openai-key', fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return url.includes('typesafe.ai') ? response(jevResponse('outward'))
        : response(openaiResponse({ ...openaiDecision, intent: 'outward' }));
    } });
  await engine.decide({ command: 'Queue the fix', segments: [], toolContext: {
    projects: ['orbit'], tools: [{ name: 'mcp.mail.send', readOnly: false,
      schema: { type: 'object', properties: { body: { type: 'string' } } } }],
  } });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body.state.toolContext.projects, ['orbit']);
  assert.equal(calls[0].body.state.toolContext.tools[0].name, 'mcp.mail.send');
  const writerInput = JSON.parse(calls[1].body.input[0].content);
  assert.deepEqual(writerInput.toolContext, calls[0].body.state.toolContext);
  assert.deepEqual(calls[1].body.tools, []);
});

test('malformed Jev answer fails closed and unsupported engines are rejected', async () => {
  const engine = createDecisionEngine({ decisionEngine: 'jev', jevApiKey: 'jev-key',
    fetchImpl: async () => response({ answers: { intent: { choice: 'outward' } }, usage: {} }) });
  await assert.rejects(engine.decide({ command: 'Hey Apollo, send this', segments: [] }), /invalid Jev/i);
  assert.throws(() => createDecisionEngine({ decisionEngine: 'shell' }), /unsupported/i);
  assert.throws(() => createDecisionEngine({ decisionEngine: 'jev' }), /Jev API key/i);
});

test('offline comparison is synthetic and model calls require explicit consent', async () => {
  const offline = await compareDecisions([
    { id: 'a', expectedIntent: 'outward', jev: { intent: 'outward' }, openai: { intent: 'answer' } },
    { id: 'b', expectedIntent: 'answer', jev: { intent: 'answer' }, openai: { intent: 'answer' } },
  ]);
  assert.equal(offline.synthetic, true);
  assert.equal(offline.acceptancePassed, false);
  assert.equal(offline.agreement, 0.5);
  assert.equal(offline.jevCorrect, 2);
  assert.equal(offline.openaiCorrect, 1);
  let calls = 0;
  const engine = { decide: async () => { calls++; return { decision: { intent: 'answer' } }; } };
  await assert.rejects(compareDecisions([{ id: 'c', command: 'question' }],
    { jevEngine: engine, openaiEngine: engine }), /consent/i);
  assert.equal(calls, 0);
  const compared = await compareDecisions([{ id: 'c', command: 'question' }],
    { jevEngine: engine, openaiEngine: engine, modelConsentConfirmed: true });
  assert.equal(calls, 2);
  assert.equal(compared.agreement, 1);
});
