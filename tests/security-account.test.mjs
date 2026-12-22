import test from 'node:test';
import assert from 'node:assert/strict';

import { createSecurityAccountAdapter } from '../src/security/account.js';

const MODEL = 'claude-sonnet-4-6';
const SECRET = 'AKIAIOSFODNN7EXAMPLE';

function base(overrides = {}) {
  return createSecurityAccountAdapter({
    getSecret: () => null,
    getConfig: () => ({ settings: {} }),
    canSendMessage: async () => ({ allowed: true, subscription: true }),
    chatOnce: async () => ({ text: '{}', usage: { input: 1, output: 2 } }),
    callSivants: async () => ({ candidates: [{ content: { parts: [{ text: '{}' }] } }], usageMetadata: {} }),
    defaultModel: MODEL,
    modelRegistry: { [MODEL]: { provider: 'anthropic' } },
    ...overrides,
  });
}

test('Sivants model calls receive redacted project metadata and masked messages', async () => {
  let request;
  const adapter = base({ callSivants: async (name, body, options) => { request = { name, body, options }; return { candidates: [{ content: { parts: [{ text: '{}' }] } }] }; } });
  await adapter.call({ provider: 'anthropic', model: MODEL, project: { path: '/tmp/project', apiKey: 'project-secret-value', nested: { password: 'another-secret' } }, systemPrompt: `Review this ${SECRET}`, messages: [{ role: 'user', content: `password: unknown-password\n${SECRET}` }] });
  const outbound = JSON.stringify(request);
  assert.equal(outbound.includes(SECRET), false);
  assert.equal(outbound.includes('unknown-password'), false);
  assert.equal(outbound.includes('project-secret-value'), false);
  assert.equal(outbound.includes('another-secret'), false);
  assert.equal(request.name, 'security_scan');
  assert.equal(request.options.project.apiKey, '[REDACTED]');
});

test('BYOK chat calls also apply the egress redaction boundary and usage records', async () => {
  let request; let usage;
  const adapter = base({
    getSecret: (alias) => alias === 'anthropic' ? 'provider-key-never-forwarded-to-test-capture' : null,
    chatOnce: async (value) => { request = value; return { text: '{}', usage: { input: 3, output: 4 } }; },
    recordUsage: (value) => { usage = value; },
  });
  await adapter.call({ provider: 'anthropic', model: MODEL, project: { path: '/tmp/project', token: 'project-token' }, systemPrompt: 'plain', messages: [{ role: 'user', content: 'secret: unknown-password' }] });
  assert.equal(JSON.stringify(request).includes('unknown-password'), false);
  assert.equal(JSON.stringify(usage).includes('project-token'), false);
  assert.equal(usage.project.token, '[REDACTED]');
  assert.equal(request.apiKey, 'provider-key-never-forwarded-to-test-capture');
});

test('unsupported provider or unregistered model is rejected before account checks', async () => {
  const adapter = base();
  const unsupported = await adapter.readiness({ provider: 'shell', model: MODEL });
  assert.equal(unsupported.code, 'model_unavailable');
  await assert.rejects(adapter.call({ provider: 'anthropic', model: 'claude-unregistered' }), (error) => error.code === 'model_unavailable');
});


test('the deep review fallback is off until Security settings enable and name a second model', async () => {
  const off = await base().fallbackReadiness();
  assert.deepEqual({ available: off.available, configured: off.configured, code: off.code }, { available: false, configured: false, code: 'fallback_disabled' });
  const enabledWithoutModel = await base({ getConfig: () => ({ settings: { securityFallbackEnabled: true } }) }).fallbackReadiness();
  assert.deepEqual({ available: enabledWithoutModel.available, code: enabledWithoutModel.code }, { available: false, code: 'fallback_unconfigured' });
});

test('a configured fallback reports its own account readiness and refuses the primary model', async () => {
  const FALLBACK = 'gpt-5';
  const adapter = base({
    getConfig: () => ({ settings: { securityModel: MODEL, securityProvider: 'anthropic', securityFallbackEnabled: true, securityFallbackModel: FALLBACK, securityFallbackProvider: 'openai' } }),
    modelRegistry: { [MODEL]: { provider: 'anthropic' }, [FALLBACK]: { provider: 'openai' } },
  });
  const ready = await adapter.fallbackReadiness();
  assert.deepEqual({ available: ready.available, configured: ready.configured, model: ready.model, provider: ready.provider }, { available: true, configured: true, model: FALLBACK, provider: 'openai' });

  const duplicate = base({
    getConfig: () => ({ settings: { securityModel: MODEL, securityProvider: 'anthropic', securityFallbackEnabled: true, securityFallbackModel: MODEL, securityFallbackProvider: 'anthropic' } }),
  });
  const same = await duplicate.fallbackReadiness();
  assert.deepEqual({ available: same.available, code: same.code }, { available: false, code: 'fallback_same_model' });
});

test('an unusable fallback model reports unavailable rather than falling back to the primary', async () => {
  const adapter = base({ getConfig: () => ({ settings: { securityFallbackEnabled: true, securityFallbackModel: 'not-a-registered-model' } }) });
  const result = await adapter.fallbackReadiness();
  assert.equal(result.available, false);
  assert.equal(result.configured, true);
});
