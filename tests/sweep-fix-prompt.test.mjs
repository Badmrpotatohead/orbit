import './helpers/ai-access-test-gate.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { __sivantsDispatcherTest } from '../src/server.js';
import { prepareSweepFixPromptWork } from '../src/sweep-fix-prompt.js';

const image = { mimeType: 'image/png', data: Buffer.from('png').toString('base64') };
const body = {
  brief: 'Rewrite this one confirmed Sweep finding into a precise implementation prompt.',
  designImage: image,
  implementationImage: image,
};

// #8582 — Sweep fix-prompt refinement is agent work. The request is validated
// and shaped as a work item; no model is called.
test('Sweep refinement becomes an agent work item keyed by its brief', () => {
  const work = prepareSweepFixPromptWork(body);
  assert.equal(work.project, 'orbit');
  assert.equal(work.input.brief, body.brief);
  assert.equal(work.input.images.design.mimeType, 'image/png');
  assert.equal(work.input.images.implementation.bytes, 3);
  assert.equal(prepareSweepFixPromptWork(body).target, work.target, 'the same brief merges into one item');
  assert.notEqual(prepareSweepFixPromptWork({ ...body, brief: 'Another finding.' }).target, work.target);
  assert.equal(prepareSweepFixPromptWork({ ...body, project: 'Marketing' }).project, 'marketing');
});

test('Sweep refinement refuses an unbounded or incomplete request', () => {
  assert.throws(() => prepareSweepFixPromptWork({ ...body, brief: '' }), /brief is required/i);
  assert.throws(() => prepareSweepFixPromptWork({ ...body, implementationImage: null }), /Implementation image/);
  assert.throws(() => prepareSweepFixPromptWork({ ...body, designImage: { mimeType: 'image/gif', data: 'eA==' } }), /PNG, JPEG, or WebP/);
});

test('the sweep_fix_prompt call type never reaches a model transport', async () => {
  let transportCalls = 0;
  await assert.rejects(
    __sivantsDispatcherTest.callSivantsWithDeps('sweep_fix_prompt', { contents: [] }, {
      model: 'gpt-6-luna',
      callType: 'sweep_fix_prompt',
    }, {
      loadConfigFn: () => ({}),
      deepseekEnabledFn: () => false,
      resolveProviderFn: () => 'openai',
      logFn: () => {},
      recordApiUsageFn: () => {},
      callOpenAiSivantsFn: async () => { transportCalls += 1; return {}; },
      callGeminiApiFn: async () => { transportCalls += 1; return {}; },
    }),
    (err) => err.code === 'AGENT_WORK_ONLY',
  );
  assert.equal(transportCalls, 0);
});

test('the Sweep route returns a ready-made prompt and records the item', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const route = server.slice(server.indexOf("app.post('/api/apollo/sweep-fix-prompt'"), server.indexOf("app.post('/api/apollo/refresh-auth'"));
  assert.match(route, /prepareSweepFixPromptWork\(req\.body\)/);
  assert.match(route, /kind: 'sweep_fix_prompt'/);
  assert.match(route, /prompt: recorded\.prompt/);
  assert.doesNotMatch(route, /callSivants/);
});
