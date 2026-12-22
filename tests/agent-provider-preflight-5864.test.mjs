import assert from 'node:assert/strict';
import test from 'node:test';

import {
  requiresClaudeCliForEarlyProvider,
} from '../src/agent-provider-preflight.js';

test('PROMPT #5864: explicit Codex/OpenAI runs do not require Claude discovery', () => {
  assert.equal(requiresClaudeCliForEarlyProvider('openai'), false);
});

test('PROMPT #5864: other recognized non-Anthropic providers keep independent discovery', () => {
  for (const provider of ['google', 'local', 'deepseek', 'minimax', 'orbit-apollo']) {
    assert.equal(requiresClaudeCliForEarlyProvider(provider), false, provider);
  }
});

test('PROMPT #5864: default and Anthropic routes retain the Claude preflight', () => {
  assert.equal(requiresClaudeCliForEarlyProvider(null), true);
  assert.equal(requiresClaudeCliForEarlyProvider('anthropic'), true);
});

test('PROMPT #5864: deterministic server-owned runs never require a coding CLI', () => {
  assert.equal(requiresClaudeCliForEarlyProvider('anthropic', {
    deterministicServerRun: true,
  }), false);
});
