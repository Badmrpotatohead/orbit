import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { resolveIncludedApolloChatModel } from '../src/apollo-chat-model.js';
import {
  isMessageEmpty,
  sanitizeAndValidateAnthropicMessages,
  toApiMessages,
} from '../src/chat.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

function extractFunction(source, name) {
  const match = new RegExp(`function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const start = match.index;
  const signatureEnd = source.indexOf(') {', start);
  const open = source.indexOf('{', signatureEnd);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function loadApolloModelResolver(settings) {
  const source = readFileSync(resolve(repoRoot, 'src/server.js'), 'utf8');
  const code = [
    extractFunction(source, '_resolveApolloContextModel'),
    '({ _resolveApolloContextModel });',
  ].join('\n');
  return vm.runInNewContext(code, {
    config: { settings },
    loadConfig: () => ({ settings }),
    resolveIncludedApolloChatModel,
    APOLLO_DEFAULT_MODEL: 'gpt-5.6-luna',
    SIVANTS_DEEPSEEK_TIER_MAP: { apollo_chat: 'deepseek-v4-pro' },
    SIVANTS_DEEPSEEK_CALLTYPE_TIER: { apollo_chat: 'apollo_chat' },
    isSivantsDeepseekDispatcherEnabled: () => true,
  })._resolveApolloContextModel;
}

test('Test A — Anthropic payload drops empty user messages and keeps surrounding content', () => {
  const result = sanitizeAndValidateAnthropicMessages([
    { role: 'user', content: 'First real message' },
    { role: 'assistant', content: 'Visible assistant context' },
    { role: 'user', content: '' },
    { role: 'user', content: 'Second real message' },
  ]);

  assert.deepEqual(result.map(m => m.role), ['user', 'assistant', 'user']);
  assert.equal(result[0].content, 'First real message');
  assert.equal(result[1].content, 'Visible assistant context');
  assert.equal(result[2].content, 'Second real message');
  assert.equal(result.some(m => m.role === 'user' && isMessageEmpty(m)), false);
});

test('Test B — UI/control/placeholder messages are not sent to Anthropic', () => {
  const result = toApiMessages('anthropic', [
    { role: 'system-event', content: 'context loaded' },
    { role: 'user', type: 'context-loaded', content: 'Loaded context row' },
    { role: 'assistant', content: '[Status: loading...]' },
    { role: 'assistant', placeholder: true, content: 'Placeholder bubble' },
    { role: 'user', ctaArtifact: true, content: 'CTA artifact' },
    { role: 'user', content: 'Build something together' },
    { role: 'assistant', content: [{ type: 'text', text: '' }, { type: 'text', text: 'Meaningful assistant context' }] },
  ]);

  assert.deepEqual(result, [
    { role: 'user', content: 'Build something together' },
    { role: 'assistant', content: [{ type: 'text', text: 'Meaningful assistant context' }] },
  ]);
});

test('Test C — malformed empty-only conversation fails locally before Anthropic send', () => {
  assert.throws(() => {
    toApiMessages('anthropic', [
      { role: 'user', content: '' },
      { role: 'assistant', content: [{ type: 'text', text: '   ' }] },
      { role: 'system-event', content: 'display only' },
    ]);
  }, /No valid non-empty user messages/);
});

test('Test D — legacy Apollo preference cannot override the included model', () => {
  const settings = {
    apolloModel: 'claude-sonnet-4-5',
    apolloProvider: 'anthropic',
    onboardingPlanner: 'apollo',
    onboardingMilestones: {},
  };
  const resolveApolloContextModel = loadApolloModelResolver(settings);
  const result = resolveApolloContextModel({
    settings,
    apolloModelResolved: 'deepseek-v4-pro',
  });

  assert.equal(result.model, 'claude-haiku-5-5');
  assert.equal(result.source, 'included');
  assert.equal(settings.apolloModel, 'claude-sonnet-4-5');
  assert.equal(settings.apolloProvider, 'anthropic');
});

test('Test E — backend route still builds an Anthropic payload for a non-empty user turn', () => {
  const result = toApiMessages('anthropic', [
    { role: 'user', content: 'Hello Claude' },
  ]);

  assert.deepEqual(result, [
    { role: 'user', content: 'Hello Claude' },
  ]);
});
