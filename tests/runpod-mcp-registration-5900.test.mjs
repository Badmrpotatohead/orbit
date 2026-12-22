import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import {
  reconcileRunpodMcpServerAtBoot,
} from '../src/runpod-mcp.js';

const require = createRequire(import.meta.url);
const { DEFAULT_RUNPOD_DISABLED_TOOLS } = require('../src/runpod-mcp-policy.cjs');

function managedRunpod(disabledTools = [...DEFAULT_RUNPOD_DISABLED_TOOLS]) {
  return {
    name: 'runpod',
    type: 'stdio',
    command: 'node',
    args: ['bridge.cjs'],
    env: {},
    managedBy: 'orbit',
    disabledTools,
  };
}

test('no vault key and no existing entry performs no registration or config write', () => {
  const config = { port: 4853 };
  let ensureCalls = 0;
  const result = reconcileRunpodMcpServerAtBoot(config, {
    hasRunpodVaultService: false,
    ensureServer: () => {
      ensureCalls += 1;
      throw new Error('ensure must not run');
    },
  });
  assert.equal(ensureCalls, 0);
  assert.equal(result.changed, false);
  assert.equal(result.config, config);
  assert.equal(Object.hasOwn(config, 'mcpServers'), false);
});

test('vault key alone never auto-registers an agent-visible RunPod server', () => {
  const config = { mcpServers: [] };
  let ensureCalls = 0;
  const result = reconcileRunpodMcpServerAtBoot(config, {
    hasRunpodVaultService: true,
    ensureServer: () => {
      ensureCalls += 1;
      throw new Error('ensure must not run without an explicit server entry');
    },
  });
  assert.equal(ensureCalls, 0);
  assert.equal(result.changed, false);
  assert.equal(result.registered, false);
  assert.equal(result.config, config);
});

test('vault-backed existing managed entry is repaired without being treated as a new registration', () => {
  const config = { mcpServers: [managedRunpod()] };
  let ensureCalls = 0;
  const result = reconcileRunpodMcpServerAtBoot(config, {
    hasRunpodVaultService: true,
    ensureServer: (value) => {
      ensureCalls += 1;
      return { changed: false, config: value };
    },
  });
  assert.equal(ensureCalls, 1);
  assert.equal(result.changed, false);
  assert.equal(result.registered, false);
  assert.equal(result.config, config);
});

test('untouched Orbit-managed default entry is removed when no vault key exists', () => {
  const other = { name: 'custom', type: 'http', url: 'https://example.test/mcp' };
  const result = reconcileRunpodMcpServerAtBoot({
    mcpServers: [other, managedRunpod()],
  }, { hasRunpodVaultService: false });
  assert.equal(result.changed, true);
  assert.equal(result.removedSeededCount, 1);
  assert.deepEqual(result.config.mcpServers, [other]);
});

test('Orbit-managed entry with user-modified disabled tools is removed without a vault key', () => {
  const runpod = managedRunpod(['delete-tag']);
  const config = { mcpServers: [runpod] };
  const result = reconcileRunpodMcpServerAtBoot(config, { hasRunpodVaultService: false });
  assert.equal(result.changed, true);
  assert.equal(result.removedSeededCount, 1);
  assert.deepEqual(result.config.mcpServers, []);
});

test('user-authored RunPod entry is preserved exactly', () => {
  const runpod = {
    name: 'runpod',
    type: 'stdio',
    command: 'custom-runpod',
    args: ['serve'],
    disabledTools: [...DEFAULT_RUNPOD_DISABLED_TOOLS],
  };
  const config = { mcpServers: [runpod] };
  const result = reconcileRunpodMcpServerAtBoot(config, { hasRunpodVaultService: false });
  assert.equal(result.changed, false);
  assert.equal(result.config, config);
  assert.equal(result.config.mcpServers[0], runpod);
});

test('unknown vault state never removes or creates a RunPod entry', () => {
  const runpod = managedRunpod();
  const config = { mcpServers: [runpod] };
  const result = reconcileRunpodMcpServerAtBoot(config, { hasRunpodVaultService: null });
  assert.equal(result.changed, false);
  assert.equal(result.config, config);
});

test('boot skips RunPod module and Vault work when no server is configured', () => {
  const source = readFileSync(join(process.cwd(), 'src/server.js'), 'utf8');
  const start = source.indexOf('const configuredRunpodAtBoot =');
  const end = source.indexOf("const { syncManagedMcpServersForConfiguredProjects }", start);
  assert.ok(start >= 0 && end > start, 'RunPod boot gate should be extractable');
  const gate = source.slice(start, end);
  assert.match(gate, /if \(configuredRunpodAtBoot\)/);
  assert.match(gate, /await import\('\.\/runpod-mcp\.js'\)/);
  assert.match(gate, /getVaultSecretStatusOffThread\('runpod'/);
  assert.ok(
    gate.indexOf('if (configuredRunpodAtBoot)') < gate.indexOf("await import('./runpod-mcp.js')")
      && gate.indexOf("await import('./runpod-mcp.js')") < gate.indexOf("getVaultSecretStatusOffThread('runpod'"),
    'module loading and Vault lookup must remain inside the explicit configuration gate',
  );
  assert.doesNotMatch(gate, /Registered vault-backed RunPod MCP bridge/);
});

test('unconfigured panel is neutral, has no retry, and labels Orbit defaults truthfully', () => {
  const source = readFileSync(join(process.cwd(), 'src/modules/settings.js'), 'utf8');
  const start = source.indexOf('function _mcpRunpodUnavailableHtml(server)');
  const end = source.indexOf('\nfunction _mcpRunpodToolsPanelHtml(server)', start);
  assert.ok(start >= 0 && end > start, 'RunPod unavailable renderer should be present');
  const renderer = source.slice(start, end);
  const neutralStart = renderer.indexOf('if (runpodUnconfigured)');
  const alertStart = renderer.indexOf('<div role="alert"', neutralStart);
  assert.ok(neutralStart >= 0 && alertStart > neutralStart, 'neutral branch should precede alert branch');
  const neutralBranch = renderer.slice(neutralStart, alertStart);
  assert.match(neutralBranch, /role="status"/);
  assert.match(neutralBranch, /RunPod is not configured/);
  assert.match(neutralBranch, /Add a RunPod API key to the Vault/);
  assert.doesNotMatch(neutralBranch, />Retry(?:ing)?</);
  assert.doesNotMatch(neutralBranch, /role="alert"/);
  assert.match(renderer, /Blocked by default/);
  assert.match(renderer, /blocked by default/);
});
