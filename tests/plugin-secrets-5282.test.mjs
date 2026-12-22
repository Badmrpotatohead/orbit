import test from 'node:test';
import assert from 'node:assert/strict';
import { activateWhenVaultReady, getPluginSecret } from '../src/plugins/plugin-secrets.js';

test('plugin secret lookup uses plugin scope, project scope, then global scope', () => {
  const calls = [];
  const read = (_service, scope = null) => {
    calls.push(scope);
    return scope === 'orbit' ? 'project-secret' : null;
  };
  assert.equal(getPluginSecret(read, 'orbit-discord', 'BOT_TOKEN'), 'project-secret');
  assert.deepEqual(calls, ['orbit-discord', 'orbit']);

  assert.equal(getPluginSecret((_service, scope = null) => scope === null ? 'global-secret' : null, 'orbit-discord', 'BOT_TOKEN'), 'global-secret');
  assert.equal(getPluginSecret(() => null, 'orbit-discord', 'BOT_TOKEN'), null);
});

test('Apollo Live Recall key falls back to its fixed legacy service at the same scopes', () => {
  const calls = [];
  const read = (service, scope = null) => {
    calls.push([service, scope]);
    return service === 'orbit meeting bot recall' && scope === 'orbit' ? 'fixture-recall-key' : null;
  };

  assert.equal(getPluginSecret(read, 'orbit-apollo-live', 'RECALL_API_KEY'), 'fixture-recall-key');
  assert.deepEqual(calls, [
    ['orbit-apollo-live.RECALL_API_KEY', 'orbit-apollo-live'],
    ['orbit-apollo-live.RECALL_API_KEY', 'orbit'],
    ['orbit-apollo-live.RECALL_API_KEY', null],
    ['orbit meeting bot recall', 'orbit-apollo-live'],
    ['orbit meeting bot recall', 'orbit'],
  ]);
});

test('canonical Apollo Live Recall key takes priority over the legacy service', () => {
  const calls = [];
  const read = (service, scope = null) => {
    calls.push([service, scope]);
    return service === 'orbit-apollo-live.RECALL_API_KEY' && scope === 'orbit'
      ? 'canonical-key'
      : service === 'orbit meeting bot recall' ? 'legacy-key' : null;
  };

  assert.equal(getPluginSecret(read, 'orbit-apollo-live', 'RECALL_API_KEY'), 'canonical-key');
  assert.equal(calls.some(([service]) => service === 'orbit meeting bot recall'), false);
});

test('an empty canonical Apollo Live Recall key disables the legacy fallback', () => {
  const calls = [];
  const read = (service, scope = null) => {
    calls.push([service, scope]);
    return service === 'orbit-apollo-live.RECALL_API_KEY' && scope === 'orbit-apollo-live' ? ''
      : service === 'orbit meeting bot recall' ? 'legacy-key' : null;
  };

  assert.equal(getPluginSecret(read, 'orbit-apollo-live', 'RECALL_API_KEY'), '');
  assert.equal(calls.some(([service]) => service === 'orbit meeting bot recall'), false);
});

test('other plugins and keys cannot read the legacy Recall service', () => {
  const calls = [];
  const read = (service, scope = null) => {
    calls.push([service, scope]);
    return service === 'orbit meeting bot recall' ? 'legacy-key' : null;
  };

  assert.equal(getPluginSecret(read, 'orbit-discord', 'RECALL_API_KEY'), null);
  assert.equal(getPluginSecret(read, 'orbit-apollo-live', 'WEBHOOK_SECRET'), null);
  assert.equal(calls.some(([service]) => service === 'orbit meeting bot recall'), false);
});

test('a vault read error fails closed without trying the legacy Recall service', () => {
  const calls = [];
  const read = (service, scope = null) => {
    calls.push([service, scope]);
    throw new Error('vault locked');
  };

  assert.equal(getPluginSecret(read, 'orbit-apollo-live', 'RECALL_API_KEY'), null);
  assert.deepEqual(calls, [['orbit-apollo-live.RECALL_API_KEY', 'orbit-apollo-live']]);
});

test('plugin activation retries after a vault-locked startup', () => {
  let ready = false;
  let activated = 0;
  let scheduled = null;
  activateWhenVaultReady({
    isVaultReady: () => ready,
    activate: () => { activated += 1; },
    setTimeoutFn: (callback) => { scheduled = callback; return null; },
  });
  assert.equal(activated, 0);
  ready = true;
  scheduled();
  assert.equal(activated, 1);
});
