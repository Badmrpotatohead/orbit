import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  reconcilePendingDcgInstall,
  resolveDcgInstallIntent,
} from '../src/dcg-install-state.js';
import { preflightDestructiveGuard } from '../src/destructive-command-guard.js';

function missingBinary() {
  return {
    status: null,
    stdout: '',
    stderr: '',
    error: Object.assign(new Error('spawn dcg.exe ENOENT'), { code: 'ENOENT' }),
  };
}

test('a missing guard refuses high risk launches but lower tiers proceed unguarded', () => {
  for (const complexity of ['high', 'ludicrous']) {
    const verdict = preflightDestructiveGuard({
      complexity,
      runner: 'claude',
      interceptionMode: 'agent-child-shells-uncovered',
      healthOptions: { spawnSyncImpl: missingBinary },
    });
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.coverage, 'agent-child-shells-uncovered');
    assert.match(verdict.warning, /refusing/);
  }
  for (const complexity of ['low', 'medium']) {
    const verdict = preflightDestructiveGuard({
      complexity,
      runner: 'claude',
      interceptionMode: 'agent-child-shells-uncovered',
      healthOptions: { spawnSyncImpl: missingBinary },
    });
    assert.equal(verdict.allowed, true);
    assert.equal(verdict.coverage, 'agent-child-shells-uncovered');
    assert.match(verdict.warning, /^UNGUARDED:/);
  }
});

test('interrupted onboarding with no CLI keeps protection pending and installs it on later detection', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-dcg-late-agent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const claudeDir = join(home, '.claude');
  const settingsPath = join(claudeDir, 'settings.json');
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({
    mcpServers: { orbit: { command: 'orbit-mcp' } },
  }, null, 2));

  const config = {
    firstLaunchAttempted: false,
    firstLaunchCompleted: false,
    onboarding: {
      agentSetupPending: true,
      detectedAgents: [],
      pathChosen: 'guided',
    },
  };
  assert.deepEqual(resolveDcgInstallIntent(config), {
    requested: true,
    pending: true,
    source: 'legacy-agent-setup-pending',
  });

  let binaryInstalled = false;
  const inspectInstallation = (agentIds) => {
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const hasHook = JSON.stringify(settings.hooks || {}).includes('dcg');
    return {
      installed: binaryInstalled,
      status: binaryInstalled && hasHook ? 'working' : binaryInstalled ? 'hooks-missing' : 'not-installed',
      hooks: Object.fromEntries(agentIds.map((id) => [id, id === 'claude' ? hasHook : null])),
      missingHooks: agentIds.filter((id) => id === 'claude' && !hasHook),
    };
  };
  const install = async (agentIds) => {
    assert.deepEqual(agentIds, ['claude']);
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.hooks = {
      ...(settings.hooks || {}),
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'dcg' }] }],
    };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    binaryInstalled = true;
    return { status: 'success', reason: 'fixture installer completed' };
  };

  const noAgent = await reconcilePendingDcgInstall({
    config,
    detectedAgents: [],
    inspectInstallation,
    install,
    source: 'interrupted-onboarding',
  });
  assert.equal(noAgent.status, 'pending-agent');
  assert.equal(noAgent.pending, true);
  assert.equal(noAgent.attempted, false);
  assert.equal(JSON.parse(readFileSync(settingsPath, 'utf8')).hooks, undefined);

  config.onboarding.dcg = noAgent;
  const connected = await reconcilePendingDcgInstall({
    config,
    detectedAgents: [{ id: 'claude', label: 'Claude Code', path: 'claude.exe' }],
    inspectInstallation,
    install,
    source: 'agent-detection',
  });
  assert.equal(connected.status, 'success');
  assert.equal(connected.pending, false);
  assert.equal(connected.installation.status, 'working');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(settings.mcpServers, { orbit: { command: 'orbit-mcp' } }, 'the existing MCP entry is preserved');
  assert.ok(settings.hooks.PreToolUse.some((group) => JSON.stringify(group).includes('dcg')), 'the hooks block appears after later agent detection');
});

test('explicit guard opt-out is never upgraded to an automatic install request', () => {
  assert.deepEqual(resolveDcgInstallIntent({
    onboarding: { agentSetupPending: true, dcg: { requested: false, status: 'skipped' } },
  }), {
    requested: false,
    pending: false,
    source: 'explicit-opt-out',
  });
});

test('the reported interrupted flags remain a recoverable first-launch state', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const start = main.indexOf('function _isCompletedOnboarding(');
  const end = main.indexOf('function _shouldStartProviderSignInAsFirstTime(', start);
  assert.ok(start > 0 && end > start);
  const evaluate = new Function(`${main.slice(start, end)}; return { _isFreshInstall, _isOnboardingInProgress };`);
  const { _isFreshInstall, _isOnboardingInProgress } = evaluate();
  const interrupted = {
    firstLaunchAttempted: false,
    firstLaunchCompleted: false,
    alphaCodeAccepted: false,
    onboarding: { agentSetupPending: true, detectedAgents: [], pathChosen: 'guided' },
  };
  assert.equal(_isFreshInstall(interrupted, true), true);
  assert.equal(_isOnboardingInProgress(interrupted), false);
  const showStart = main.indexOf('function _sendShowFirstLaunchOverlay(');
  const showEnd = main.indexOf('function _clampBoundsToScreen(', showStart);
  assert.match(main.slice(showStart, showEnd), /if \(!state\.firstLaunch\) return;[\s\S]*'first-launch-show'/);
});

test('late-agent recovery is wired before MCP settings writes and exposed from Setup', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const syncStart = main.indexOf('async function _syncMemtraceAgentMcpConfig(');
  const reconcile = main.indexOf('_reconcilePendingDcgForDetectedAgents({', syncStart);
  const mcpWrite = main.indexOf('syncMemtraceAgentMcpConfigs({', syncStart);
  assert.ok(syncStart > 0 && reconcile > syncStart && mcpWrite > reconcile, 'pending guard reconciliation must precede the Claude MCP settings write');
  assert.match(main, /reason: 'dcg-protection-pending'/, 'a failed guard repair must defer the optional MCP write');
  assert.match(main, /source: 'dashboard-ready'/, 'post-boot detection must repair already-affected installs');
  assert.match(main, /intent\.requested && intent\.pending && detectedAgents\.length > 0[\s\S]*source: 'settings-status-refresh'/, 'Settings refresh must reconcile a newly connected agent');
  assert.match(settings, /renderDcgProtectionDisclosure\(\)/);
  assert.match(settings, /Pending · connect an agent/);
  assert.match(settings, /_settingsSubTab = 'setup'/);
  assert.match(settings, /getElementById\('setup-dcg-protection'\)/);
  assert.match(dashboard, /settingsDcgRefresh/);
  assert.match(dashboard, /pending-agent'[\s\S]*Protection pending — connect a coding agent/);
});
