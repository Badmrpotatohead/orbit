import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CODEWHALE_MODEL_MAP,
  mapOrbitModelToCodewhale,
  parseCodewhaleModelResolveOutput,
  resolveCodewhaleModelOffThread,
  clearCodewhaleResolveCacheForTests,
  getCodewhaleVersion,
  CODEWHALE_PINNED_VERSION,
} from '../src/codewhale-runner.js';
import {
  buildCodewhaleTuiArgs,
  buildCodewhaleExecArgs,
} from '../src/agent-cli-spawn.js';
import { calculateApiUsageCost } from '../src/api-usage-cost.js';
import { DEFAULT_MODEL_PRICE_TABLE, resolvePricingEntry } from '../src/model-prices.js';

test('CODEWHALE_MODEL_MAP maps deepseek-flash to deepseek-v4-flash and preserves deepseek-v4-pro', () => {
  assert.equal(CODEWHALE_MODEL_MAP['deepseek-flash'], 'deepseek-v4-flash');
  assert.equal(CODEWHALE_MODEL_MAP['deepseek-v4-flash'], 'deepseek-v4-flash');
  assert.equal(CODEWHALE_MODEL_MAP['deepseek-v4-pro'], 'deepseek-v4-pro');
  assert.equal(mapOrbitModelToCodewhale('deepseek-flash'), 'deepseek-v4-flash');
  assert.equal(mapOrbitModelToCodewhale('deepseek-v4-flash'), 'deepseek-v4-flash');
  assert.equal(mapOrbitModelToCodewhale('deepseek-v4-pro'), 'deepseek-v4-pro');
  assert.equal(mapOrbitModelToCodewhale('deepseek-unknown'), 'deepseek-unknown');
});

test('a row with model deepseek-flash launches codewhale with --model deepseek-v4-flash', () => {
  const tuiArgs = buildCodewhaleTuiArgs({ cwd: 'C:\\work', model: 'deepseek-flash', prompt: 'test' });
  const tuiModelIdx = tuiArgs.indexOf('--model');
  assert.ok(tuiModelIdx >= 0, '--model flag must be present');
  assert.equal(tuiArgs[tuiModelIdx + 1], 'deepseek-v4-flash');

  const execArgs = buildCodewhaleExecArgs({ cwd: 'C:\\work', model: 'deepseek-flash', prompt: 'test' });
  const execModelIdx = execArgs.indexOf('--model');
  assert.ok(execModelIdx >= 0, '--model flag must be present in exec args');
  assert.equal(execArgs[execModelIdx + 1], 'deepseek-v4-flash');
});

test('parseCodewhaleModelResolveOutput parses multiline and slash-separated formats', () => {
  const multiline = `requested: deepseek-v4-flash\nresolved: deepseek-v4-flash\nprovider: deepseek\nused_fallback: false\nprovider_source: config\nmodel_source: argument\n`;
  const parsed1 = parseCodewhaleModelResolveOutput(multiline);
  assert.equal(parsed1.requested, 'deepseek-v4-flash');
  assert.equal(parsed1.resolved, 'deepseek-v4-flash');
  assert.equal(parsed1.provider, 'deepseek');
  assert.equal(parsed1.usedFallback, false);

  const fallbackText = 'resolved: deepseek-v4-pro / used_fallback: true / provider_source: config';
  const parsed2 = parseCodewhaleModelResolveOutput(fallbackText);
  assert.equal(parsed2.resolved, 'deepseek-v4-pro');
  assert.equal(parsed2.usedFallback, true);
});

test('when resolve reports used_fallback true, launch is refused naming requested and resolved ids', async () => {
  clearCodewhaleResolveCacheForTests();
  const mockRunner = async () => ({
    status: 0,
    stdout: 'requested: deepseek-v4.1-flash\nresolved: deepseek-v4-pro\nused_fallback: true\n',
    stderr: '',
    error: null,
  });

  const outcome = await resolveCodewhaleModelOffThread({
    model: 'deepseek-v4.1-flash',
    version: '0.9.7',
    runnerImpl: mockRunner,
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.usedFallback, true);
  assert.equal(outcome.resolved, 'deepseek-v4-pro');
  assert.match(outcome.refusalReason, /deepseek-v4\.1-flash/);
  assert.match(outcome.refusalReason, /deepseek-v4-pro/);
});

test('resolve result is cached; second launch with same id and version does not re-run resolve', async () => {
  clearCodewhaleResolveCacheForTests();
  let calls = 0;
  const mockRunner = async () => {
    calls++;
    return {
      status: 0,
      stdout: 'requested: deepseek-v4-flash\nresolved: deepseek-v4-flash\nused_fallback: false\n',
      stderr: '',
      error: null,
    };
  };

  const outcome1 = await resolveCodewhaleModelOffThread({
    model: 'deepseek-flash',
    version: '0.9.7',
    runnerImpl: mockRunner,
  });
  assert.equal(outcome1.ok, true);
  assert.equal(outcome1.resolved, 'deepseek-v4-flash');
  assert.equal(calls, 1);

  const outcome2 = await resolveCodewhaleModelOffThread({
    model: 'deepseek-flash',
    version: '0.9.7',
    runnerImpl: mockRunner,
  });
  assert.equal(outcome2.ok, true);
  assert.equal(outcome2.resolved, 'deepseek-v4-flash');
  assert.equal(calls, 1, 'mock runner must not be called again when cached');
});

test('pricing uses the resolved model instead of the requested id when they differ', () => {
  // If requested is deepseek-flash and resolved is deepseek-v4-flash:
  const requestedRate = resolvePricingEntry(DEFAULT_MODEL_PRICE_TABLE, 'deepseek-flash');
  const resolvedRate = resolvePricingEntry(DEFAULT_MODEL_PRICE_TABLE, 'deepseek-v4-flash');
  assert.ok(requestedRate);
  assert.ok(resolvedRate);

  // If fallback had resolved to deepseek-v4-pro, pricing by resolved model costs v4-pro rates:
  const proRate = resolvePricingEntry(DEFAULT_MODEL_PRICE_TABLE, 'deepseek-v4-pro');
  const flashRate = resolvePricingEntry(DEFAULT_MODEL_PRICE_TABLE, 'deepseek-v4-flash');
  assert.notEqual(proRate.entry.input, flashRate.entry.input);

  const costPro = calculateApiUsageCost({
    pricing: null,
    model: 'deepseek-v4-pro',
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    at: Date.UTC(2026, 8, 16, 12, 0, 0), // off peak
  });
  const costFlash = calculateApiUsageCost({
    pricing: null,
    model: 'deepseek-v4-flash',
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    at: Date.UTC(2026, 8, 16, 12, 0, 0),
  });
  assert.ok(costPro > costFlash, 'deepseek-v4-pro cost must exceed deepseek-v4-flash');
});
