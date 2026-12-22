import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  DESTRUCTIVE_GUARD_STATUS,
  evaluateDestructiveCommand,
  preflightDestructiveGuard,
  startDestructiveGuardHealthMonitor,
} from '../src/destructive-command-guard.js';

function result({ status = 0, stdout = '', stderr = '', error = null } = {}) {
  return { status, stdout, stderr, error };
}

const healthyVersion = () => result({ status: 0, stdout: 'dcg 0.6.5\n' });
const missingBinary = () => result({
  status: null,
  error: Object.assign(new Error('spawn dcg.exe ENOENT'), { code: 'ENOENT' }),
});

test('missing guard refuses high and ludicrous tier launches', () => {
  for (const complexity of ['high', 'ludicrous']) {
    const preflight = preflightDestructiveGuard({
      complexity,
      runner: 'codex',
      healthOptions: { spawnSyncImpl: missingBinary },
    });
    assert.equal(preflight.allowed, false);
    assert.equal(preflight.status, DESTRUCTIVE_GUARD_STATUS.DEAD);
    assert.match(preflight.warning, /refusing/i);
  }
});

test('missing guard permits low tier only with a prominent UNGUARDED warning', () => {
  const preflight = preflightDestructiveGuard({
    complexity: 'low',
    runner: 'claude',
    healthOptions: { spawnSyncImpl: missingBinary },
  });
  assert.equal(preflight.allowed, true);
  assert.equal(preflight.status, DESTRUCTIVE_GUARD_STATUS.DEAD);
  assert.match(preflight.warning, /^UNGUARDED:/);
});

test('healthy agent CLI spawn is truthfully marked uncovered, not active', () => {
  const preflight = preflightDestructiveGuard({
    complexity: 'high',
    runner: 'codex',
    healthOptions: { spawnSyncImpl: healthyVersion },
  });
  assert.equal(preflight.allowed, true);
  assert.equal(preflight.health, 'active');
  assert.equal(preflight.status, DESTRUCTIVE_GUARD_STATUS.UNCOVERED);
  assert.equal(preflight.coverage, 'agent-child-shells-uncovered');
});

test('flagged commands are blocked and attributed for Claude and Codex policy calls', () => {
  const deny = (_binary, args) => {
    assert.deepEqual(args.slice(0, 2), ['test', '--robot']);
    return result({
      status: 1,
      stdout: JSON.stringify({
        schema_version: 1,
        decision: 'deny',
        rule_id: 'core.git:reset-hard',
        reason: 'git reset --hard destroys uncommitted changes.',
      }),
    });
  };

  for (const runner of ['claude', 'codex']) {
    const verdict = evaluateDestructiveCommand({
      command: 'git reset --hard',
      runner,
      sessionId: `orbit--${runner}`,
      queueRowId: 5131,
      promptNumber: '5131',
      spawnSyncImpl: deny,
    });
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.blocked, true);
    assert.equal(verdict.guardFailure, false);
    assert.equal(verdict.attribution.runner, runner);
    assert.equal(verdict.attribution.queueRowId, 5131);
    assert.match(verdict.error, /core\.git:reset-hard/);
  }
});

test('policy execution errors fail closed', () => {
  const verdict = evaluateDestructiveCommand({
    command: 'git status',
    runner: 'codex',
    spawnSyncImpl: missingBinary,
  });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.guardFailure, true);
  assert.match(verdict.error, /failed|invalid/i);
});

test('guard death mid-session escalates once while unhealthy', async () => {
  let checks = 0;
  const failures = [];
  const stop = startDestructiveGuardHealthMonitor({
    intervalMs: 5,
    shouldContinue: () => checks < 4,
    checkHealth: () => {
      checks += 1;
      return checks === 1
        ? { ok: true, checkedAt: new Date().toISOString() }
        : { ok: false, reason: 'dcg disappeared', checkedAt: new Date().toISOString() };
    },
    onFailure: (health) => failures.push(health),
  });
  await new Promise(resolve => setTimeout(resolve, 35));
  stop();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason, 'dcg disappeared');
});

test('queue, manual runner, pipeline telemetry, and dashboard warnings are wired', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const spawnPath = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const agentRoute = readFileSync(new URL('../src/routes/agent.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

  const queuePreflight = spawnPath.indexOf('const _destructiveGuardPreflight = await preflightDestructiveGuardAsync({');
  const firstApiDispatch = spawnPath.indexOf('if (isOrbitApollo) {', queuePreflight);
  assert.ok(queuePreflight > 0 && firstApiDispatch > queuePreflight, 'queue preflight must precede API and CLI dispatch');
  assert.match(spawnPath, /queueMarkLaunchFailed\(row\.id, _guardRefusal/);
  assert.match(spawnPath, /type: 'destructive-guard-health'/);
  assert.match(server, /preflightDestructiveGuardAsync/);
  assert.match(agentRoute, /const destructiveGuard = preflightDestructiveGuard\(\{/);
  assert.match(agentRoute, /guardStatus: destructiveGuard\?\.status/);
  assert.match(dashboard, /UNGUARDED — guard dead/);
  assert.match(dashboard, /Guard path uncovered/);
  assert.match(dashboard, /Guard wiring declared/);
});

test('Settings reuses the onboarding installer with fresh agent detection and a repair link', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

  assert.match(main, /ipcMain\.handle\('onboarding:install-dcg'/);
  assert.match(main, /const detectedAgents = detectInstalledCodingAgents\(\)\.agents \|\| \[\]/);
  assert.match(main, /options\?\.statusOnly === true/);
  assert.match(main, /missingHooks/);
  assert.match(main, /execFileSync\(binary, \['--version'\]/);
  assert.match(settings, /installDcg\(\{ statusOnly: true \}\)/);
  assert.match(settings, /installDcg\(\{ enabled: true \}\)/);
  assert.match(settings, /openSettingsToDcgProtection/);
  assert.match(pipeline, /openSettingsToDcgProtection\(\)/);
});
