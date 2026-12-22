// #4736 — Mobile/PWA Apollo chat selector must only expose dispatchable models.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { resolveApolloChatDeepseekDispatch } from '../src/chat.js';

const source = readFileSync(resolve('orbit-mobile/src/components/Chat.tsx'), 'utf8');

function extractModelOptionValues() {
  const start = source.indexOf('const MODEL_OPTIONS: ModelOption[] = [');
  assert.notEqual(start, -1, 'MODEL_OPTIONS must be present');
  const end = source.indexOf('];', start);
  assert.notEqual(end, -1, 'MODEL_OPTIONS must have an array terminator');
  const block = source.slice(start, end);
  return [...block.matchAll(/value:\s*'([^']+)'/g)].map((match) => match[1]);
}

test('mobile Apollo model selector only lists models Apollo chat can dispatch to exactly', () => {
  const options = extractModelOptionValues();
  assert.deepEqual(options, [
    'gemini-3.1-flash-lite',
    'deepseek-v4-flash',
    'deepseek-v4-pro',
  ]);
  assert.equal(options.includes('default'), false, 'selector must not show an alias that routes elsewhere');
  assert.equal(options.some((model) => model.includes('claude')), false, 'selector must not show Claude models');
  assert.equal(source.includes('Default Apollo'), false, 'selector copy must not expose the removed default alias');

  const flash = resolveApolloChatDeepseekDispatch({
    apollo: true,
    provider: 'google',
    dispatcherEnabled: true,
    resolvedApolloChatModel: 'gemini-3.1-flash-lite',
    requestedModel: 'gemini-3.1-flash-lite',
  });
  assert.equal(flash.useDeepseek, false);

  for (const model of options.filter((entry) => entry.startsWith('deepseek-'))) {
    const decision = resolveApolloChatDeepseekDispatch({
      apollo: true,
      provider: 'google',
      deepseekSivantsManaged: true,
      requestedModel: model,
      resolvedApolloChatModel: 'gemini-3.1-flash-lite',
    });
    assert.equal(decision.useDeepseek, true);
    assert.equal(decision.deepseekModel, model);
  }
});
