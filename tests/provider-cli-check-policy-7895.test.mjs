import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  SANDBOX_PROVIDER_CHECKS_PAUSED_REASON,
  providerCliCheckAdmission,
  providerCliChecksPausedReason,
} from '../src/provider-cli-check-policy.js';

test('sandbox pauses automatic and aggregate provider CLI checks without examining credentials', () => {
  for (const provider of ['claude', 'codex', 'antigravity', 'opencode', 'grok', 'gemini', 'commandcode']) {
    const admission = providerCliCheckAdmission({ provider, sandbox: true });
    assert.equal(admission.allowed, false, provider);
    assert.equal(admission.reason, SANDBOX_PROVIDER_CHECKS_PAUSED_REASON);
  }
  assert.equal(providerCliChecksPausedReason({ sandbox: true }), SANDBOX_PROVIDER_CHECKS_PAUSED_REASON);
});

test('only a separately labelled provider-specific action is admitted in sandbox mode', () => {
  const allowed = providerCliCheckAdmission({
    provider: 'codex', sandbox: true,
    action: { kind: 'provider-specific-explicit', provider: 'codex', label: 'This will contact Codex to check its account.' },
  });
  assert.equal(allowed.allowed, true);

  for (const action of [
    { kind: 'provider-specific-explicit', provider: 'codex', label: 'Refresh Settings' },
    { kind: 'provider-specific-explicit', provider: 'claude', label: 'This will contact Claude.' },
    { kind: 'aggregate-refresh', provider: 'codex', label: 'This will contact Codex.' },
  ]) {
    assert.equal(providerCliCheckAdmission({ provider: 'codex', sandbox: true, action }).allowed, false);
  }
});

test('a disposable ORBIT_CONFIG_DIR blocks the instrumented harness spawn boundary', () => {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'orbit-provider-checks-'));
  const script = [
    "import { inspectHarness } from './src/agent-harness-runtime.js';",
    "import { discoverCli } from './src/cli-discovery.js';",
    'let spawnCalls = 0;',
    "const result = await inspectHarness('commandcode', { provider: 'commandcode', force: true, spawnImpl: () => { spawnCalls += 1; throw new Error('provider CLI must not spawn'); } });",
    "const discovery = await discoverCli('codex');",
    'process.stdout.write(JSON.stringify({ status: result.status, reason: result.reason, spawnCalls, discovery }));',
  ].join(' ');
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      env: { ...process.env, ORBIT_CONFIG_DIR: sandboxDir },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.status, 'Paused');
    assert.equal(output.reason, SANDBOX_PROVIDER_CHECKS_PAUSED_REASON);
    assert.equal(output.spawnCalls, 0);
    assert.equal(output.discovery.state, 'unavailable');
    assert.equal(output.discovery.reason, SANDBOX_PROVIDER_CHECKS_PAUSED_REASON);
    assert.equal(output.discovery.attempts, 0);
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
});

test('production checks remain enabled and server routes funnel CLI probes through the policy', () => {
  assert.equal(providerCliCheckAdmission({ provider: 'codex', sandbox: false }).allowed, true);
  assert.equal(providerCliChecksPausedReason({ sandbox: false }), null);
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  for (const provider of ['claude', 'codex', 'antigravity', 'grok']) {
    assert.match(server, new RegExp(`_admitProviderCliCheck\\('${provider}'`));
  }
  const devtools = readFileSync(new URL('../src/routes/devtools.js', import.meta.url), 'utf8');
  assert.match(devtools, /providerChecksPausedReason: providerCliChecksPausedReason\(\)/);
  const harnessRuntime = readFileSync(new URL('../src/agent-harness-runtime.js', import.meta.url), 'utf8');
  assert.match(harnessRuntime, /providerCliCheckAdmission\(/);
  assert.match(harnessRuntime, /HARNESS_STATUSES\.PAUSED/);
  const discovery = readFileSync(new URL('../src/cli-discovery.js', import.meta.url), 'utf8');
  assert.match(discovery, /Every discovery target is provider-owned/);
  assert.match(discovery, /providerCliCheckAdmission\(/);
  const recovery = readFileSync(new URL('../src/claude-auth-recovery.js', import.meta.url), 'utf8');
  assert.match(recovery, /credential-reread-paused/);
  assert.match(recovery, /function probeHealthy\(\) \{\s*if \(!providerCliCheckAdmission/);
  const settings = readFileSync(new URL('../src/routes/settings.js', import.meta.url), 'utf8');
  assert.match(settings, /providerCliChecksPausedReason\(\)/);
  assert.match(settings, /if \(!providerCliChecksPausedReason\(\)\) \{\s*try \{\s*const codexCachePath/);
  assert.match(server, /spawnProvider: async \(provider[\s\S]*providerCliCheckAdmission\(\{ provider \}\)/);
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.match(main, /wizard:detectClaude[\s\S]*providerCliCheckAdmission/);
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /providerChecksPausedReason/);
});
