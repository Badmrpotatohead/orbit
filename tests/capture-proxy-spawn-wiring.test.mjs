import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCaptureProxyBaseUrl,
  prepareCaptureProxyRoute,
} from '../src/capture-proxy-spawn-wiring.js';

test('BYOK OpenAI-compatible provider is routed through capture proxy with /v1 preserved', () => {
  const registered = [];
  const unregistered = [];
  const route = prepareCaptureProxyRoute({
    provider: 'deepseek',
    authMode: 'api_key',
    upstreamBaseUrl: 'https://api.deepseek.com/v1/',
    model: 'deepseek-chat',
    project: 'orbit',
    agent: 'api-executor',
    taskId: '4219',
    capturePort: 4857,
    getStatus: () => ({ ok: true, unavailable: false, port: 4911 }),
    register: (session) => { registered.push(session); return { ok: true, session }; },
    unregister: (sessionId) => { unregistered.push(sessionId); return true; },
    sessionId: 'cap_4219_abcd1234',
  });

  assert.equal(route.applied, true);
  assert.equal(route.proxyBaseUrl, 'http://127.0.0.1:4911/cap_4219_abcd1234/v1');
  assert.equal(route.upstreamBaseUrl, 'https://api.deepseek.com/v1');
  assert.deepEqual(registered, [{
    sessionId: 'cap_4219_abcd1234',
    upstreamBaseUrl: 'https://api.deepseek.com/v1',
    provider: 'deepseek',
    model: 'deepseek-chat',
    project: 'orbit',
    agent: 'api-executor',
    taskId: '4219',
  }]);

  assert.equal(route.cleanup(), true);
  assert.equal(route.cleanup(), false);
  assert.deepEqual(unregistered, ['cap_4219_abcd1234']);
});

test('proxy base URL does not duplicate or drop v1', () => {
  assert.equal(
    buildCaptureProxyBaseUrl({
      proxyOrigin: 'http://localhost:4857',
      sessionId: 'cap_4219_a',
      upstreamBaseUrl: 'https://api.openai.com/v1',
    }),
    'http://localhost:4857/cap_4219_a/v1',
  );
  assert.equal(
    buildCaptureProxyBaseUrl({
      proxyOrigin: 'http://localhost:4857',
      sessionId: 'cap_4219_b',
      upstreamBaseUrl: 'https://openrouter.ai/api',
    }),
    'http://localhost:4857/cap_4219_b',
  );
});

test('subscription OAuth and non OpenAI-compatible providers are left unchanged', () => {
  const register = () => assert.fail('out-of-scope sessions must not register');

  assert.deepEqual(
    prepareCaptureProxyRoute({
      provider: 'openai',
      authMode: 'subscription',
      upstreamBaseUrl: 'https://api.openai.com/v1',
      getStatus: () => ({ ok: true, unavailable: false, port: 4857 }),
      register,
    }),
    { applied: false, reason: 'auth_mode_out_of_scope' },
  );

  assert.deepEqual(
    prepareCaptureProxyRoute({
      provider: 'anthropic',
      authMode: 'api_key',
      upstreamBaseUrl: 'https://api.anthropic.com',
      getStatus: () => ({ ok: true, unavailable: false, port: 4857 }),
      register,
    }),
    { applied: false, reason: 'provider_out_of_scope' },
  );

  assert.deepEqual(
    prepareCaptureProxyRoute({
      provider: 'google',
      authMode: 'apikey',
      upstreamBaseUrl: 'https://generativelanguage.googleapis.com',
      getStatus: () => ({ ok: true, unavailable: false, port: 4857 }),
      register,
    }),
    { applied: false, reason: 'provider_out_of_scope' },
  );
});

test('proxy unavailable keeps original route unregistered', () => {
  const logs = [];
  const route = prepareCaptureProxyRoute({
    provider: 'openai',
    authMode: 'byok',
    upstreamBaseUrl: 'https://api.openai.com/v1',
    agent: 'codex',
    getStatus: () => ({ ok: false, unavailable: true, error: 'stopped' }),
    register: () => assert.fail('unavailable proxy must not register'),
    log: (message) => logs.push(message),
  });

  assert.deepEqual(route, {
    applied: false,
    reason: 'proxy_unavailable',
    upstreamBaseUrl: 'https://api.openai.com/v1',
  });
  assert.deepEqual(logs, ['[capture-proxy] skipped for codex: proxy unavailable']);
});
