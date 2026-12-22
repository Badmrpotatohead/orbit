// #7936 follow-up — a run that dies on a login error is never restarted without bound.
//
// A Claude credentials file can look valid (it has a refresh token) while the server has
// revoked that token. The recovery asks `claude auth status` under Orbit's own
// configuration once per death (classifyAuthProbe semantics); a "logged in" answer
// relaunches the row, spending one of its EXISTING automatic retries (prompts.retries)
// against the EXISTING per-row operator threshold (LAUNCH_DEFERRAL_OPERATOR_THRESHOLD,
// the #7935 pre-claim budget). No new counter or timer.
//
// The server functions are closures inside createApp; they are extracted verbatim, the
// same technique as provider-credential-unanswered-7935.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { planClaudeAuthLossRecovery } from '../src/claude-auth-recovery.js';
import { LAUNCH_DEFERRAL_OPERATOR_THRESHOLD } from '../src/launch-preflight-policy.js';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const marker = new RegExp(`^( *)(?:async )?function ${name}\\(`, 'm').exec(source);
  assert.ok(marker, name);
  const closing = new RegExp(`\\n${marker[1]}}\\r?\\n`, 'g');
  closing.lastIndex = marker.index;
  const end = closing.exec(source);
  assert.ok(end, name);
  return source.slice(marker.index, end.index + marker[1].length + 2);
}

function harness({ login }) {
  const row = { id: 7936, project: 'orbit', status: 'running', retries: 0, content: 'work' };
  const events = { spawns: [], parks: [], failures: [], checks: 0 };
  const db = {
    prepare: (sql) => ({
      run: (id) => {
        assert.equal(id, row.id);
        if (!/SET status = 'pending'/.test(sql) || !['running', 'failed', 'paused'].includes(row.status)) return { changes: 0 };
        row.status = 'pending';
        if (/retries = retries \+ 1/.test(sql)) row.retries += 1;
        return { changes: 1 };
      },
    }),
  };
  const context = vm.createContext({
    planClaudeAuthLossRecovery,
    _claudeAuthRecovery: { checkLogin: () => { events.checks += 1; return login(); } },
    queueGetById: () => ({ ...row }),
    queueClearVerdict: () => {},
    getDb: () => db,
    promptNumberFromRow: () => 7936,
    spawnClaudeCode: (slug, source, id) => { events.spawns.push(source); row.status = 'running'; return Promise.resolve(id); },
    _enterClaudeAuthDown: (slug, current, { reason }) => { events.parks.push(reason); row.status = 'paused'; },
    queueUpdateStatus: (id, status, error) => { events.failures.push(error); row.status = status; },
    queueMergeMetadata: () => {},
    updateClaudeMaxSessionSnapshot: () => {},
    broadcastDeployEvent: () => {},
    _claudeAuthDownMessage: () => 'Open a normal terminal, run claude, then /login. Orbit uses the same login as your terminal.',
    log: () => {},
    Promise,
    Date,
  });
  vm.runInContext(`${extractFunction(server, '_settleClaudeAuthLoss')}\n${extractFunction(server, '_recoverClaudeAuthLoss')}`, context);
  return { row, events, die: () => context._recoverClaudeAuthLoss('orbit', { ...row }) };
}

test('repeated login-error deaths with a valid-looking file stop after the existing per-row budget', async () => {
  // The file has a refresh token and the CLI says logged in, but every run dies on a
  // login error: a token the server revoked.
  const h = harness({ login: () => ({ healthy: true, confirmedBad: false, reason: 'orbit-login-healthy' }) });
  const budget = LAUNCH_DEFERRAL_OPERATOR_THRESHOLD;
  for (let death = 1; death <= budget; death += 1) {
    assert.equal(await h.die(), true, `death ${death} relaunches`);
    assert.equal(h.row.retries, death, 'each relaunch spends one existing automatic retry');
  }
  assert.equal(await h.die(), false, 'the death after the budget does not relaunch');
  assert.equal(h.events.spawns.length, budget);
  assert.deepEqual([...new Set(h.events.spawns)], ['auth-retry']);
  assert.equal(h.row.status, 'failed', 'it lands terminal (needs-you), not in an auto-resuming pause');
  assert.equal(h.events.failures.length, 1);
  assert.match(h.events.failures[0], /used its \d+ automatic restarts/);
  assert.match(h.events.failures[0], /normal terminal.*run claude.*\/login/);
  assert.equal(h.events.checks, budget + 1, 'one login question per death');
});

test('a CLI that says logged out parks with the sign-in instruction and never relaunches', async () => {
  const h = harness({ login: () => ({ healthy: false, confirmedBad: true, reason: 'orbit-login-logged-out' }) });
  assert.equal(await h.die(), false);
  assert.deepEqual(h.events.parks, ['orbit-login-logged-out']);
  assert.deepEqual(h.events.spawns, []);
  assert.equal(h.row.retries, 0);
});

test('an unanswered check is the existing retryable pause, not a relaunch or a failure', async () => {
  const h = harness({ login: () => ({ healthy: false, confirmedBad: false, reason: 'orbit-login-probe-unanswered' }) });
  assert.equal(await h.die(), false);
  assert.deepEqual(h.events.parks, ['orbit-login-probe-unanswered']);
  assert.deepEqual(h.events.failures, []);
});

test('the auto-resume watch also spends the budget, so park/resume cannot loop either', () => {
  const watch = extractFunction(server, '_startClaudeAuthDownWatch');
  assert.match(watch, /planClaudeAuthLossRecovery\(\{ login: \{ healthy: true, reason: 'login-restored' \}, retries: row\.retries \}\)/);
  assert.match(watch, /_settleClaudeAuthLoss\(slug, row, plan, \{ source: 'auth-resume' \}\)/);
  assert.doesNotMatch(watch, /SET status = 'pending'/, 'the only relaunch write is _settleClaudeAuthLoss');
  assert.deepEqual(planClaudeAuthLossRecovery({ login: { healthy: true }, retries: LAUNCH_DEFERRAL_OPERATOR_THRESHOLD }).action, 'fail');
  assert.deepEqual(planClaudeAuthLossRecovery({ login: { healthy: true }, retries: 0 }).action, 'respawn');
});

// ── The login check never holds the main thread, and the watch never stacks it ──

test('a login-status probe that takes 3 s runs off the main thread (runBoundedProbe)', async (t) => {
  const { makeClaudeAuthRecovery } = await import('../src/claude-auth-recovery.js');
  const { spawn } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'orbit-7936-async-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const spawned = [];
  // Stand-in for `claude auth status --json`: a real child that answers after 3 s.
  const slowCli = (command, args, options) => {
    spawned.push(args);
    return spawn(process.execPath, ['-e', 'setTimeout(() => process.stdout.write(JSON.stringify({ loggedIn: true })), 3000)'],
      { ...options, env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' } });
  };
  // No operator credentials file under this home: the shared (keychain) mode asks the CLI.
  const recovery = makeClaudeAuthRecovery({ orbitDir: join(root, '.orbit'), homedir: join(root, 'home'), isolationEnv: {}, spawnImpl: slowCli });
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 100);
  const started = Date.now();
  try {
    assert.equal(await recovery.probeHealthy(), true);
  } finally {
    clearInterval(ticker);
  }
  assert.ok(Date.now() - started >= 2_900, 'the probe really took ~3 s');
  assert.ok(ticks >= 20, `the event loop kept turning during the probe (${ticks} ticks of 100 ms)`);
  assert.deepEqual(spawned, [['auth', 'status', '--json']]);
});

test('the 5 s background check skips a tick while its previous probe is in flight', async () => {
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const watchers = new Map();
  const context = vm.createContext({
    CLAUDE_AUTHDOWN_PROBE_MS: 50,
    CLAUDE_AUTHDOWN_STALLED_MS: 60_000,
    _claudeAuthDownWatchers: watchers,
    _claudeAuthRecovery: {
      probeHealthy: () => {
        calls += 1; inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise(resolve => setTimeout(() => { inFlight -= 1; resolve(false); }, 400));
      },
      clearPaused: () => {},
    },
    log: () => {},
    setInterval, clearInterval, setTimeout, Promise, Date,
  });
  vm.runInContext(`${extractFunction(server, '_stopClaudeAuthDownWatch')}\n${extractFunction(server, '_startClaudeAuthDownWatch')}`, context);
  context._startClaudeAuthDownWatch('orbit', 7936, 7936, Date.now());
  await new Promise(resolve => setTimeout(resolve, 1_050));
  context._stopClaudeAuthDownWatch(7936);
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.equal(maxInFlight, 1, 'never two probes at once');
  assert.ok(calls >= 2 && calls <= 3, `~20 ticks in 1 s, but only ${calls} probes: overlapping ticks were skipped`);
});
