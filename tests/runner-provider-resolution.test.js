import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { __sivantsDispatcherTest } from '../src/server.js';

const {
  modelRunnerMismatch,
  parseContentTagFull,
  resolveProviderFromModel,
  resolveRunnerForProvider,
  getDeepseekCliRunnerSetting,
} = __sivantsDispatcherTest;

test('resolveProviderFromModel resolves gpt-5.5 to openai', () => {
  const provider = resolveProviderFromModel('gpt-5.5');
  assert.equal(provider, 'openai');
});

test('resolveProviderFromModel resolves unknown models to null', () => {
  const provider = resolveProviderFromModel('some-completely-unknown-model');
  assert.equal(provider, null);
});

test('resolveProviderFromModel resolves deepseek-v4-pro to deepseek', () => {
  const provider = resolveProviderFromModel('deepseek-v4-pro');
  assert.equal(provider, 'deepseek');
});

test('an explicit model tag remains authoritative alongside a complexity tag', () => {
  const tags = parseContentTagFull('complexity: high\nmodel: gpt-5.6-terra', {
    high: { provider: 'anthropic', model: 'claude-sonnet-5', effort: 'high' },
  });
  assert.equal(tags.model, 'gpt-5.6-terra');
  assert.equal(tags.modelOverride, true);
  assert.equal(tags.modelTagIgnored, false);
  assert.equal(tags.complexityLevel, 'high');
  assert.equal(tags.effort, 'high');
});

test('Grok routes to its native CLI while explicit DeepSeek API selection remains available', () => {
  const previous = process.env.ORBIT_DEEPSEEK_RUNNER;
  try {
    process.env.ORBIT_DEEPSEEK_RUNNER = 'api-executor';
    assert.equal(resolveProviderFromModel('grok-4.6'), 'xai');
    assert.equal(resolveRunnerForProvider('xai'), 'grok');
    assert.equal(resolveRunnerForProvider('deepseek'), 'deepseek');
    assert.equal(modelRunnerMismatch('grok-4.6', 'grok'), null);
    assert.equal(modelRunnerMismatch('deepseek-v4-pro', 'deepseek'), null);
    assert.equal(modelRunnerMismatch('deepseek-v4-pro', 'codewhale'), null);
  } finally {
    if (previous == null) delete process.env.ORBIT_DEEPSEEK_RUNNER;
    else process.env.ORBIT_DEEPSEEK_RUNNER = previous;
  }
});

test('DeepSeek uses CodeWhale unless the API executor is explicitly selected', () => {
  const previous = process.env.ORBIT_DEEPSEEK_RUNNER;
  try {
    delete process.env.ORBIT_DEEPSEEK_RUNNER;
    assert.equal(getDeepseekCliRunnerSetting(), 'codewhale');
    assert.equal(resolveRunnerForProvider('deepseek'), 'codewhale');
    process.env.ORBIT_DEEPSEEK_RUNNER = 'api-executor';
    assert.equal(getDeepseekCliRunnerSetting(), 'api-executor');
    assert.equal(resolveRunnerForProvider('deepseek'), 'deepseek');
  } finally {
    if (previous == null) delete process.env.ORBIT_DEEPSEEK_RUNNER;
    else process.env.ORBIT_DEEPSEEK_RUNNER = previous;
  }
});

test('coordinator OpenAI/gpt-5.5 routing resolves to codex runner', () => {
  const content = [
    '[Orbit] Prompt #4249 — Coordinator Review',
    'coordinator: true',
    'complexity: high',
    '',
    'Review this work.',
  ].join('\n');
  const tags = parseContentTagFull(content, {
    high: { provider: 'openai', model: 'gpt-5.5', effort: 'high' },
  });
  const provider = tags.provider || resolveProviderFromModel(tags.model);
  const runner = resolveRunnerForProvider(provider, 'orbit', () => 'antigravity');

  assert.equal(tags.model, 'gpt-5.5');
  assert.equal(tags.effort, 'high');
  assert.equal(provider, 'openai');
  assert.equal(runner, 'codex');
  assert.equal(modelRunnerMismatch(tags.model, runner), null);
});

test('coordinator Claude routing resolves to claude runner', () => {
  const content = [
    '[Orbit] Prompt #4250 — Coordinator Review',
    'coordinator: true',
    'complexity: high',
  ].join('\n');
  const tags = parseContentTagFull(content, {
    high: { provider: 'anthropic', model: 'claude-sonnet-4-6', effort: 'high' },
  });
  const provider = tags.provider || resolveProviderFromModel(tags.model);
  const runner = resolveRunnerForProvider(provider, 'orbit', () => 'codex');

  assert.equal(provider, 'anthropic');
  assert.equal(runner, 'claude');
  assert.equal(modelRunnerMismatch(tags.model, runner), null);
});

test('safety guard still blocks mismatched runner/model pairs', () => {
  assert.match(
    modelRunnerMismatch('gpt-5.5', 'claude'),
    /provider openai.*runner claude/
  );
  assert.match(
    modelRunnerMismatch('claude-sonnet-4-6', 'codex'),
    /provider anthropic.*runner codex/
  );
});

test('normal non-coordinator high prompts still route through high tier', () => {
  const content = [
    '[Orbit] Prompt #4251 — Normal high prompt',
    'complexity: high',
  ].join('\n');
  const tags = parseContentTagFull(content, {
    high: { provider: 'openai', model: 'gpt-5.5', effort: 'high' },
  });
  const provider = tags.provider || resolveProviderFromModel(tags.model);

  assert.equal(tags.complexityLevel, 'high');
  assert.equal(tags.model, 'gpt-5.5');
  assert.equal(tags.effort, 'high');
  assert.equal(resolveRunnerForProvider(provider), 'codex');
});

test('coordinator low child resolves through Antigravity for its own Gemini tier', () => {
  const childContent = [
    'complexity: low',
    '[Orbit] Prompt #4252a — Coordinator child',
    'Implement the low-risk slice.',
  ].join('\n');
  const tags = parseContentTagFull(childContent, {
    low: { provider: 'google', model: 'gemini-3.5-flash', effort: 'low' },
    high: { provider: 'openai', model: 'gpt-5.5', effort: 'high' },
  });
  const provider = tags.provider || resolveProviderFromModel(tags.model);
  const runner = resolveRunnerForProvider(provider, 'orbit', () => 'gemini');

  assert.equal(tags.complexityLevel, 'low');
  assert.equal(tags.model, 'gemini-3.5-flash');
  assert.equal(provider, 'google');
  assert.equal(runner, 'antigravity');
  assert.equal(modelRunnerMismatch(tags.model, runner), null);
});

test('stale googleCliRunner=claude is coerced to Antigravity before mismatch validation', () => {
  const tags = parseContentTagFull('complexity: low', {
    low: { provider: 'google', model: 'gemini-3.5-flash', effort: 'low' },
  });
  const provider = tags.provider || resolveProviderFromModel(tags.model);
  const runner = resolveRunnerForProvider(provider, 'orbit', () => 'claude');

  assert.equal(provider, 'google');
  assert.equal(runner, 'antigravity');
  assert.equal(modelRunnerMismatch(tags.model, runner), null);
  assert.match(
    modelRunnerMismatch(tags.model, 'claude'),
    /model gemini-3\.5-flash \(provider google\) cannot run on runner claude/
  );
});

test('coordinator OpenAI child resolves to Codex independently of parent runner', () => {
  const childContent = [
    'complexity: medium',
    '[Orbit] Prompt #4252b — Coordinator child',
  ].join('\n');
  const tags = parseContentTagFull(childContent, {
    medium: { provider: 'openai', model: 'gpt-5.5', effort: 'high' },
  });
  const provider = tags.provider || resolveProviderFromModel(tags.model);
  const runner = resolveRunnerForProvider(provider, 'orbit', () => 'claude');

  assert.equal(tags.model, 'gpt-5.5');
  assert.equal(provider, 'openai');
  assert.equal(runner, 'codex');
  assert.equal(modelRunnerMismatch(tags.model, runner), null);
});

test('coordinator Claude child resolves to Claude independently of parent runner', () => {
  const childContent = [
    'complexity: high',
    '[Orbit] Prompt #4252c — Coordinator child',
  ].join('\n');
  const tags = parseContentTagFull(childContent, {
    high: { provider: 'anthropic', model: 'claude-sonnet-4-6', effort: 'high' },
  });
  const provider = tags.provider || resolveProviderFromModel(tags.model);
  const runner = resolveRunnerForProvider(provider, 'orbit', () => 'gemini');

  assert.equal(tags.model, 'claude-sonnet-4-6');
  assert.equal(provider, 'anthropic');
  assert.equal(runner, 'claude');
  assert.equal(modelRunnerMismatch(tags.model, runner), null);
});

test('coordinator child does not inherit parent runner when child tier differs', () => {
  const parentRunner = 'codex';
  const childContent = [
    'complexity: low',
    '[Orbit] Prompt #4252d — Coordinator child',
  ].join('\n');
  const tags = parseContentTagFull(childContent, {
    low: { provider: 'anthropic', model: 'claude-haiku-4-5', effort: 'low' },
  });
  const provider = tags.provider || resolveProviderFromModel(tags.model);
  const childRunner = resolveRunnerForProvider(provider, 'orbit', () => 'gemini');

  assert.equal(parentRunner, 'codex');
  assert.equal(childRunner, 'claude');
  assert.notEqual(childRunner, parentRunner);
  assert.equal(modelRunnerMismatch(tags.model, childRunner), null);
});

test('coordinator retry/fallback/follow-up Gemini children all use corrected Google routing', () => {
  const paths = [
    'retry child',
    'fallback child',
    'manual follow-up child',
  ];

  for (const label of paths) {
    const tags = parseContentTagFull(`complexity: low\n[Orbit] Prompt #4252 — ${label}`, {
      low: { provider: 'google', model: 'gemini-3.5-flash', effort: 'low' },
    });
    const provider = tags.provider || resolveProviderFromModel(tags.model);
    const runner = resolveRunnerForProvider(provider, 'orbit', () => 'claude');

    assert.equal(provider, 'google', label);
    assert.equal(runner, 'antigravity', label);
    assert.equal(modelRunnerMismatch(tags.model, runner), null, label);
  }
});

test('coordinator fallback path no longer disables codex before spawn', () => {
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')
    + readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');

  assert.doesNotMatch(serverSource, /forcing Claude for decomposition/);
  assert.doesNotMatch(serverSource, /coordinator prompt has no parseable phases[\s\S]{0,220}useCodex\s*=\s*false/);
  assert.match(serverSource, /coordinator prompt has no parseable phases.*using resolved.*runner for decomposition/);
});

test('coordinator child dispatch failures are surfaced on the chain', () => {
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')
    + readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');

  assert.doesNotMatch(serverSource, /coordinator subtask[\s\S]{0,160}overriding Antigravity to Claude/);
  assert.match(serverSource, /Coordinator child dispatch failed before spawn/);
  assert.match(serverSource, /updateSubtaskStatus\(st\.id, 'failed'/);
  assert.match(serverSource, /_failCoordinatorChildDispatch\(_mmMsg\)/);
});

test('Google/Gemini dispatch has no Claude runner branch', () => {
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

  assert.doesNotMatch(serverSource, /googleCliRunner === 'claude'/);
  assert.doesNotMatch(serverSource, /choose Codex or Claude as the Google runner/);
});
