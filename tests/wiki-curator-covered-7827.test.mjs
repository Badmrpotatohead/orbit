import './helpers/ai-access-test-gate.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { __sivantsDispatcherTest } from '../src/server.js';
import { createAiAccessGate } from '../src/ai-access-gate.js';
import { createCoveredAutoCaptureGenerator, runWikiAutoCapture } from '../src/project-findings-auto-capture.js';
import { listAgentWorkItems } from '../src/agent-work-store.js';
import Database from 'better-sqlite3';

const { callSivantsWithDeps } = __sivantsDispatcherTest;
const body = { contents: [{ role: 'user', parts: [{ text: 'Curate findings' }] }] };

test('Wiki curator dispatches through pinned Sivants OpenAI transport with subscription usage', async () => {
  const calls = [];
  const usage = [];
  const result = await callSivantsWithDeps('wiki_curator', body, {
    model: 'gpt-6-luna', callType: 'wiki_curator', project: 'orbit', sessionId: 'pass-1',
    disableOpenAiFallback: true,
  }, {
    loadConfigFn: () => ({}), deepseekEnabledFn: () => false,
    resolveProviderFn: () => 'openai',
    callOpenAiSivantsFn: async (...args) => { calls.push(args); return { candidates: [{ content: { parts: [{ text: '{"proposals":[]}' }] } }] }; },
    recordApiUsageFn: row => usage.push(row),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'gpt-6-luna');
  assert.equal(calls[0][2].callType, 'wiki_curator');
  assert.equal(result.candidates[0].content.parts[0].text, '{"proposals":[]}');
  assert.deepEqual(usage.map(row => [row.callType, row.billingSource, row.sessionId]),
    [['wiki_curator', 'subscription', 'pass-1']]);
});

test('Wiki curator never redispatches after covered transport failure', async () => {
  let fallbackCalls = 0;
  await assert.rejects(callSivantsWithDeps('wiki_curator', body, {
    model: 'gpt-6-luna', callType: 'wiki_curator',
  }, {
    loadConfigFn: () => ({}), deepseekEnabledFn: () => false,
    resolveProviderFn: () => 'openai',
    callOpenAiSivantsFn: async () => { throw new Error('covered service down'); },
    callGeminiApiFn: async () => { fallbackCalls += 1; },
  }), /covered service down/);
  assert.equal(fallbackCalls, 0);
});

test('finished run captures a Wiki finding through covered Luna even with an own key saved', async () => {
  const db = new Database(':memory:');
  const commit = 'a'.repeat(40);
  const row = { id: 1, project: 'orbit', status: 'completed', completion_original_report: {
    report: { status: 'Shipped', commit, summary: 'Local verification requires the generated package.json.' },
  } };
  const projects = { orbit: { path: '/projects/orbit' } };
  const calls = [];
  let plan = 'subscribed';
  const deps = {
    aiAccessGate: createAiAccessGate({
      getSecret: () => 'saved-own-key',
      account: { read: async () => ({ plan }) },
    }),
    loadConfigFn: () => ({}), deepseekEnabledFn: () => false,
    callOwnKeyProviderFn: async () => assert.fail('Wiki work must not use the own key'),
    callOpenAiSivantsFn: async (model, request, options) => {
      calls.push({ model, request, options });
      const findings = [{ assertion: 'Local verification requires the generated package.json.',
        kind: 'constraint', scope: 'project', evidence: [{ path: 'package.json' }] }];
      return { candidates: [{ content: { parts: [{ text: JSON.stringify({ findings }) }] } }] };
    },
    recordApiUsageFn: usage => assert.equal(usage.billingSource, 'subscription'),
  };
  const generate = createCoveredAutoCaptureGenerator((...args) => callSivantsWithDeps(...args, deps), {});
  const capture = await runWikiAutoCapture(db, { row, projects, generate });
  assert.equal(capture.status, 'completed');
  assert.equal(calls[0].model, 'gpt-6-luna');
  assert.equal(calls[0].options.reasoningEffort, 'high');
  assert.match(calls[0].request.systemInstruction.parts[0].text, /Exclude routine narration/);
  assert.equal(db.prepare('SELECT origin_runner FROM project_findings').get().origin_runner, 'auto-capture');
  assert.equal(listAgentWorkItems(db, { project: 'orbit' }).total, 0);

  const off = await runWikiAutoCapture(db, { row: { ...row, id: 2 }, projects, generate, projectEnabled: () => false });
  assert.equal(off.rejectionReason, 'wiki_curator_off');
  plan = 'none';
  const unavailable = await runWikiAutoCapture(db, { row: { ...row, id: 3 }, projects, generate });
  assert.equal(unavailable.rejectionReason, 'covered_path_unavailable');
  assert.equal(calls.length, 1);
  assert.deepEqual(db.prepare(`SELECT capture_status, cost_usd, user_charge_usd FROM project_findings_tool_calls
    WHERE run_id = 3`).get(), { capture_status: 'skipped', cost_usd: 0, user_charge_usd: 0 });
  db.close();
});
