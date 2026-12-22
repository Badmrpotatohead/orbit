import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../src/modules/agent-harness-settings.js', import.meta.url), 'utf8');

async function harnessOptions({ provider, rows, selected = 'automatic', mode } = {}) {
  const window = {};
  const context = {
    window,
    fetch: async (url) => String(url) === '/api/settings/agent-harnesses'
      ? { ok: true, json: async () => ({ harnesses: rows, defaults: { custom: 'api-executor' } }) }
      : { ok: true, json: async () => ({ harnesses: {} }) },
    setTimeout,
  };
  vm.runInNewContext(SOURCE, context, { filename: 'agent-harness-settings.js' });
  await window.agentHarnessSettingsEnsureLoaded();
  return window.orbitAgentHarnessOptions(provider, selected, mode);
}

test('OpenCode harness options honor harness-managed custom credentials without changing other rows', async (t) => {
  await t.test('OpenCode is selectable for a Ready custom-provider tier without a custom auth-list entry', async () => {
    const html = await harnessOptions({
      provider: 'custom',
      rows: [{ id: 'opencode', label: 'OpenCode', status: 'Ready', supportedProviders: ['custom'], authenticatedProviders: ['openai'] }],
    });
    assert.match(html, /<option value="opencode"[^>]*>OpenCode<\/option>/);
    assert.doesNotMatch(html, /<option value="opencode"[^>]*disabled/);
  });

  await t.test('a non-installed OpenCode remains disabled and retains its reason', async () => {
    const html = await harnessOptions({
      provider: 'custom',
      rows: [{ id: 'opencode', label: 'OpenCode', status: 'Not installed', reason: 'executable missing', supportedProviders: ['custom'], authenticatedProviders: ['custom'] }],
    });
    assert.match(html, /<option value="opencode"[^>]*disabled[^>]*>OpenCode — Not installed: executable missing<\/option>/);
  });

  await t.test('a non-OpenCode custom row remains selectable exactly as before', async () => {
    const html = await harnessOptions({
      provider: 'custom',
      rows: [{ id: 'claude', label: 'Claude Code', status: 'Ready', supportedProviders: ['custom'], authenticatedProviders: [] }],
    });
    assert.match(html, /<option value="claude"[^>]*>Claude Code<\/option>/);
    assert.doesNotMatch(html, /<option value="claude"[^>]*disabled/);
  });

  await t.test('OpenCode stays selectable for a matching stored provider authentication', async () => {
    const html = await harnessOptions({
      provider: 'deepseek',
      rows: [{ id: 'opencode', label: 'OpenCode', status: 'Ready', supportedProviders: ['deepseek'], authenticatedProviders: ['deepseek'] }],
    });
    assert.match(html, /<option value="opencode"[^>]*>OpenCode<\/option>/);
    assert.doesNotMatch(html, /<option value="opencode"[^>]*disabled/);
  });
});
