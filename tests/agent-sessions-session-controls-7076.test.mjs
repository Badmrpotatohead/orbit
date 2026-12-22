import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { contextLimitFor, createSessionControls, readContextConsumption, updateSessionControls } from '../src/agent-sessions/session-controls.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const runtime = readFileSync(new URL('../src/agent-sessions/session-runtime.js', import.meta.url), 'utf8');
const assistant = message => ({ message });

test('#7076 — model chrome tracks the answering message across a mid-session change', () => {
  let controls = createSessionControls();
  controls = updateSessionControls(controls, assistant({ model: 'claude-opus-5', usage: { input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 5, output_tokens: 7 } }));
  controls = updateSessionControls(controls, assistant({
    model: '<synthetic>', content: [{ type: 'text', text: 'Current model: `Opus 5 (1M context)`\nUsage: /model <name>. Available: sonnet, opus' }], usage: {},
  }));
  assert.equal(controls.model, 'claude-opus-5');
  assert.equal(contextLimitFor(controls), 1_000_000);
  assert.deepEqual(controls.modelOptions, ['sonnet', 'opus'], 'the CLI response, not Orbit, supplies model choices');
  controls = updateSessionControls(controls, assistant({
    model: '<synthetic>', content: [{ type: 'text', text: 'Set effort level to low (this session only)\nUsage: /effort <low|medium|high|xhigh|auto>' }], usage: {},
  }));
  assert.equal(controls.effort, 'low');
  assert.deepEqual(controls.effortOptions, ['low', 'medium', 'high', 'xhigh', 'auto']);
  controls = updateSessionControls(controls, assistant({ model: 'claude-sonnet-5', usage: { input_tokens: 1, cache_creation_input_tokens: 1, cache_read_input_tokens: 1, output_tokens: 1 } }));
  assert.equal(controls.model, 'claude-sonnet-5');
  assert.equal(contextLimitFor(controls), null, 'a limit for Opus is not retained after the stream says Sonnet');
  assert.match(runtime, /updateSessionControls\(record\.sessionControls, decoded\.event\)/);
  assert.match(dashboard, /Model \$\{_apolloAgentSessionEscape\(controls\.model\)\}/);
});

test('#7076 — a control refuses locally without the lease and writes only through the broker lane', () => {
  const control = dashboard.slice(dashboard.indexOf('function _apolloAgentSessionSendControl'), dashboard.indexOf('function _apolloAgentSessionRequestControlOptions'));
  assert.match(control, /!_apolloAgentSessionState\.hasLease/);
  assert.match(control, /_apolloAgentSessionNoteLocalRefusal\('message', 'input-lease-required'\)/);
  assert.match(control, /_apolloAgentSessionConvSend\(\{ type: 'message', text: command \}\)/);
  assert.doesNotMatch(control, /WebSocket\(|fetch\(/, 'a control has no side channel');
  assert.match(dashboard, /\/model \$\{value\}/);
  assert.match(dashboard, /\/effort \$\{value\}/);
});

test('#7076 — context consumption uses the declared four categories without double-counting thinking', () => {
  const context = readContextConsumption({
    input_tokens: 11, cache_creation_input_tokens: 13, cache_read_input_tokens: 17, output_tokens: 19,
    output_tokens_details: { thinking_tokens: 7 }, service_tier: 'standard', speed: 'standard',
  });
  assert.equal(context.consumedTokens, 60);
  assert.equal(context.thinkingTokens, 7);
});

test('#7076 — unknown context limits render consumption without a denominator', () => {
  const meter = dashboard.slice(dashboard.indexOf('function _apolloAgentSessionContextMeterHtml'), dashboard.indexOf('function _apolloAgentSessionControlsHtml'));
  assert.match(meter, /const denominator = limit \? ` \/ \$\{limit\}` : ''/);
  assert.doesNotMatch(meter, /1_000_000|200_000|contextLimit.*\|\|/);
});
