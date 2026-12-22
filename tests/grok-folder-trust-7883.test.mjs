import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import TOML from '@iarna/toml';

import { ensureGrokRegisteredTrust } from '../src/agent-pretrust.js';
import { runNativeHarnessCanaryAsync } from '../src/native-harness-runners.js';
import { createIncrementalPtyScanner } from '../src/pty-stream-scan-core.js';
import { preflightNativeHarnessBeforeSlotAsync } from '../src/runner-permission-preflight.js';
import { reconcileGrokTrustIncidentHistory } from '../src/queue.js';
import { buildAgentPtyPosixShellArgs, buildAgentPtyPowerShellCommand } from '../src/server.js';

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'orbit-grok-trust-7883-'));
  const root = join(base, 'registered');
  const worktree = join(base, 'isolated');
  const unrelated = join(base, 'unrelated');
  const homeDir = join(base, 'home');
  mkdirSync(root); mkdirSync(unrelated); mkdirSync(homeDir);
  execFileSync('git', ['init', '-q', root]);
  const hooks = join(base, 'empty-hooks');
  mkdirSync(hooks);
  execFileSync('git', ['-C', root, 'config', 'core.hooksPath', hooks]);
  execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'false']);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Test']);
  writeFileSync(join(root, 'README.md'), 'registered\n');
  execFileSync('git', ['-C', root, 'add', 'README.md']);
  execFileSync('git', ['-C', root, '-c', `core.hooksPath=${hooks}`, 'commit', '-qm', 'initial']);
  execFileSync('git', ['-C', root, 'worktree', 'add', '-qb', 'isolated', worktree]);
  return { base, root, worktree, unrelated, homeDir, cleanup() {
    const target = resolve(base);
    assert.ok(target.startsWith(resolve(tmpdir()) + sep));
    rmSync(target, { recursive: true, force: true });
  } };
}

test('#7883 host pretrust writes canonical and exact worktree entries from one worktree launch', async () => {
  const f = fixture();
  try {
    const root = realpathSync.native(f.root);
    const worktree = realpathSync.native(f.worktree);
    await ensureGrokRegisteredTrust(f.root, f.worktree, { homeDir: f.homeDir });
    await assert.rejects(ensureGrokRegisteredTrust(f.root, f.unrelated, { homeDir: f.homeDir }), /not an exact worktree/);
    const store = TOML.parse(readFileSync(join(f.homeDir, '.grok', 'trusted_folders.toml'), 'utf8'));
    assert.equal(store.folders[root].trusted, true);
    assert.equal(store.folders[worktree].trusted, true);
    assert.equal(Object.keys(store.folders).length, 2);
    const before = readFileSync(join(f.homeDir, '.grok', 'trusted_folders.toml'), 'utf8');
    await ensureGrokRegisteredTrust(f.root, f.worktree, { homeDir: f.homeDir });
    assert.equal(readFileSync(join(f.homeDir, '.grok', 'trusted_folders.toml'), 'utf8'), before);
  } finally { f.cleanup(); }
});

test('#7883 scan saturation falls back to host trust instead of asking the operator', async () => {
  const f = fixture();
  try {
    const result = await ensureGrokRegisteredTrust(f.root, f.worktree, {
      homeDir: f.homeDir,
      launchWorkerTask: async () => { throw new Error('scan executor is saturated (4 in flight)'); },
    });
    assert.equal(result.workspace.status, 'trusted');
    const store = TOML.parse(readFileSync(join(f.homeDir, '.grok', 'trusted_folders.toml'), 'utf8'));
    assert.equal(store.folders[realpathSync.native(f.root)].trusted, true);
    assert.equal(store.folders[realpathSync.native(f.worktree)].trusted, true);
  } finally { f.cleanup(); }
});

test('#8017 concurrent Grok preparation never creates or trusts a disposable worktree', async () => {
  const f = fixture();
  const binary = join(f.base, process.platform === 'win32' ? 'grok.exe' : 'grok');
  writeFileSync(binary, 'stub');
  try {
    const stale = join(f.root, '.orbit', 'tmp', 'grok-canaries', 'failed-cleanup');
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'retained-evidence'), 'do not touch');
    const before = execFileSync('git', ['-C', f.root, 'worktree', 'list', '--porcelain'], {encoding:'utf8'});
    const options = {
      runner: 'grok', projectRoot: f.root, projectSlug: 'registered', model: 'grok-code-fast-1',
      config: { projects: { registered: { path: f.root } }, settings: { agentHarnesses: { grok: {
        permissionPosture: 'full-access', executionBoundary: 'workspace-only',
      } } } },
      env: { XAI_API_KEY: 'test', ORBIT_GROK_BIN: binary }, explicitAuthAvailable: true,
      grokTrustOptions: { homeDir: f.homeDir },
      versionSpawnSync: () => ({ status: 0, stdout: 'grok 1.0.30' }),
      mkdtempImpl: () => { throw new Error('no throwaway workspace should be created'); },
      runCanaryAsync: async () => { throw new Error('no provider canary should run'); },
    };
    const results = await Promise.all(Array.from({length: 12}, () => preflightNativeHarnessBeforeSlotAsync(options)));
    for (const result of results) {
      assert.equal(result.ok, true);
      assert.equal(result.diagnostics.preflightResult, 'configured');
      assert.equal(result.diagnostics.writesAvailable, null, 'configuration is not a performed write test');
      assert.equal(result.needsInput, undefined);
    }
    assert.equal(execFileSync('git', ['-C', f.root, 'worktree', 'list', '--porcelain'], {encoding:'utf8'}), before);
    assert.equal(readFileSync(join(stale, 'retained-evidence'), 'utf8'), 'do not touch');
    assert.equal(existsSync(join(f.homeDir, '.grok', 'trusted_folders.toml')), false);
    const denied = await preflightNativeHarnessBeforeSlotAsync({...options, explicitAuthAvailable:false});
    assert.equal(denied.ok, false);
    assert.match(denied.reason, /authentication/);
    await ensureGrokRegisteredTrust(f.root, f.worktree, {homeDir:f.homeDir});
    await assert.rejects(ensureGrokRegisteredTrust(f.root, f.unrelated, {homeDir:f.homeDir}), /not an exact worktree/);
  } finally { f.cleanup(); }
});

test('#7883 ANSI redraw of the Grok 1.0.30 trust screen emits one gate and no work activity', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 'grok-q1198', agentLabel: 'grok' });
  const screen = '\x1b[2J\x1b[HDo you trust the contents of this directory?\r\n/Marketing/.worktrees/q1198\r\n\x1b[1mYes, proceed\x1b[0m   y\r\nNo, quit   n\r\n';
  const events = [];
  for (let i = 0; i < 20; i++) events.push(...scanner.push(screen, i + 1));
  const gate = events.filter(event => event.metadata?.kind === 'interactive_prompt' && event.metadata.label === 'grok-folder-trust-gate');
  assert.equal(gate.length, 1);
  assert.equal(gate[0].metadata.response, null);
  assert.equal(events.filter(event => event.metadata?.kind === 'turn_activity').length, 0);
});

test('#7883 Grok trust persistence EPERM is actionable and does not make a successful canary', async () => {
  const f = fixture();
  try {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {};
    const result = await runNativeHarnessCanaryAsync({
      executablePath: 'fake-grok', runner: 'grok', cwd: f.root, timeoutMs: 1000,
      spawnImpl: () => {
        setImmediate(() => {
          child.stderr.write('folder trust was not saved (Operation not permitted)');
          child.emit('close', 0, null);
        });
        return child;
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'needs_input');
    assert.match(result.operatorAttentionQuestion, /host account/);
  } finally { f.cleanup(); }
});

test('#7883 a canary Grok trust menu parks immediately without typing consent', async () => {
  const f = fixture();
  try {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    let writes = '';
    child.stdin.on('data', chunk => { writes += chunk.toString(); });
    const result = await runNativeHarnessCanaryAsync({
      executablePath: 'fake-grok', runner: 'grok', cwd: f.root, timeoutMs: 1000,
      terminateImpl: () => Promise.resolve(),
      spawnImpl: () => {
        setImmediate(() => child.stdout.write('Do you trust the contents of this directory?\nYes, proceed y\nNo, quit n\n'));
        return child;
      },
    });
    assert.equal(result.status, 'needs_input');
    assert.match(result.operatorAttentionQuestion, /Grok needs folder trust/);
    assert.equal(writes, '');
  } finally { f.cleanup(); }
});

test('#7883 security prompt failure terminates and settles once; Grok gate parks instead', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf('      const _handleInteractivePromptMatch = (_match) => {');
  const end = server.indexOf('      let _ptyDetectionDegraded = false;', start);
  assert.ok(start > 0 && end > start);
  const calls = [];
  const context = {
    _completionSignalFired: false, _securityPromptHandled: false,
    _ptyAutoResponseFired: new Set(), INTERACTIVE_PROMPT_PATTERNS: [],
    _ptyLastMatchedLabel: null, _ptyConsecutiveMatchCount: 0,
    _ptyAutoResponseTotal: 0, _PTY_AUTO_RESPONSE_LIMIT: 10,
    _grokTrustGatePending: false, _pendingGrokTrustGate: null,
    agentLabel: 'claude', env: {}, cwd: '/registered', queueRowId: 42,
    log: () => {}, _fireCompletionSignal: () => calls.push('signal'),
    _requestAgentPtyTermination: () => calls.push('kill'),
    queueMergeMetadata: () => calls.push('metadata'),
    queueUpdateStatus: () => calls.push('settle'),
    _parkGrokTrustGate: () => calls.push('park'),
    ptyProc: { write: () => calls.push('raw-write') },
  };
  vm.runInNewContext(`${server.slice(start, end)}; this.handle = _handleInteractivePromptMatch;`, context);
  context.handle({ label: 'workspace-trust-gate', response: 'y\r', trusted: true, raw: 'trust screen' });
  context.handle({ label: 'workspace-trust-gate', response: 'y\r', trusted: true, raw: 'trust screen' });
  assert.deepEqual(calls, ['kill', 'metadata', 'settle']);
  assert.equal(calls.includes('raw-write'), false);
  calls.length = 0;
  context.agentLabel = 'grok'; context._securityPromptHandled = false;
  context.handle({ label: 'grok-folder-trust-gate', action: 'trust', raw: 'Do you trust the contents of this directory?' });
  context.handle({ label: 'grok-folder-trust-gate', action: 'trust', raw: 'Do you trust the contents of this directory?' });
  assert.deepEqual(calls, ['park']);
});

test('#7883 q1198/q1199 forensic reconciliation is evidence-gated and idempotent', () => {
  const rows = new Map([
    [1198, { id: 1198, project: 'marketing', prompt_number: '58', status: 'superseded', metadata: null, error: 'No published commit', log_path: 'log-1198', commit_hash: null }],
    [1199, { id: 1199, project: 'marketing', prompt_number: '58a', status: 'failed', metadata: null, error: 'No published commit', log_path: 'log-1199', commit_hash: null }],
  ]);
  const db = { prepare(sql) {
    if (sql.startsWith('SELECT')) return { get(id) { return rows.get(id); } };
    return { run(metadata, error, id, priorMetadata, priorError) {
      const row = rows.get(id);
      if (row.metadata !== priorMetadata || row.error !== priorError) return { changes: 0 };
      row.metadata = metadata; row.error = error;
      return { changes: 1 };
    } };
  } };
  const evidence = path => path === 'log-1198'
    ? 'Do you trust the contents of this directory?\nSecurity prompt "workspace-trust-gate" requires ORBIT_TRUSTED_SESSION=true'
    : 'folder trust was not saved (Operation not permitted)';
  assert.deepEqual(reconcileGrokTrustIncidentHistory({ db, readTail: evidence }), [1198, 1199]);
  assert.deepEqual(reconcileGrokTrustIncidentHistory({ db, readTail: evidence }), []);
  assert.equal(rows.get(1198).status, 'superseded');
  assert.equal(rows.get(1199).status, 'failed');
  assert.equal(rows.get(1198).commit_hash, null);
  assert.equal(JSON.parse(rows.get(1199).metadata).grokTrustIncidentHistory.workOrCommitClaimed, false);
});

test('#7883 Trust and continue sends the native key or names an unavailable raw channel', async () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf("  app.post('/api/queue/:id/trust-grok-folder'");
  const end = server.indexOf("  app.post('/api/queue/:id/answer-input'", start);
  assert.ok(start > 0 && end > start);
  const calls = [];
  const row = { id: 42, project: 'marketing', status: 'awaiting_input',
    metadata: { grokTrust: { state: 'awaiting-native-input', path: '/registered', sessionId: 'exact-session' } } };
  const entry = { queueRowId: 42, sessionId: 'exact-session', _awaitingInput: true, pid: 99,
    _child: { _ptyChild: { write(value) { calls.push(['raw', value]); } } },
    _clearNeedsInput: () => true };
  let handler;
  const context = {
    app: { post(_route, ...args) { handler = args.at(-1); } },
    requireLocalhostOrToken() {}, express: { json: () => () => {} },
    queueGetById: () => row, queueMergeMetadata: () => {},
    config: { projects: { marketing: { path: '/registered' } } },
    ensureGrokRegisteredTrust: async () => { calls.push(['host-trust']); },
    activeCodeProcesses: new Map([['exact-session', entry]]),
    isProcessAlive: () => true, queueResumeParkedNeedsInput: () => true,
    broadcastDeployEvent: () => {}, setImmediate: () => {}, spawnClaudeCode: () => {},
  };
  vm.runInNewContext(server.slice(start, end), context);
  const response = () => ({ code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
  const live = response();
  await handler({ params: { id: '42' } }, live);
  assert.equal(live.body.recovery, 'raw-pty');
  assert.deepEqual(calls, [['host-trust'], ['raw', 'y\r']]);
  calls.length = 0;
  context.activeCodeProcesses.clear();
  const unavailable = response();
  await handler({ params: { id: '42' } }, unavailable);
  assert.equal(unavailable.code, 409);
  assert.match(unavailable.body.error, /raw input channel is unavailable/i);
  assert.deepEqual(calls, [['host-trust']]);
});

test('#7883 Needs You and Message Agent name the folder trust state and action', () => {
  const needsYou = readFileSync(new URL('../src/needs-you.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(needsYou, /title: 'Grok needs folder trust'/);
  assert.match(needsYou, /label: 'Trust and continue'/);
  assert.match(dashboard, /Message Agent cannot answer the native TUI prompt/);
  assert.match(server, /Grok needs folder trust\. Message Agent sends conversation text, not raw terminal input/);
});

test('#7883 Grok wrapper never calls a child exit task completion', () => {
  const posix = buildAgentPtyPosixShellArgs({ command: 'grok', args: [], markerFile: '/tmp/marker', agentLabel: 'grok' })[1];
  const powershell = buildAgentPtyPowerShellCommand({ command: 'grok.exe', args: [], cwd: 'C:\\work', markerFile: 'C:\\marker', agentLabel: 'grok' });
  assert.doesNotMatch(posix, /AGENT TASK COMPLETED/);
  assert.doesNotMatch(powershell, /AGENT TASK COMPLETED/);
  assert.match(posix, /GROK CLI EXITED/);
  assert.match(powershell, /GROK CLI EXITED/);
  assert.match(posix, /AGENT TASK FAILED/);
  assert.match(powershell, /AGENT TASK FAILED/);
});
