// #7935 — the pre-spawn provider credential gate (#7064, rewritten by #7264
// e7f064db2) asked the Claude/Codex CLI for its login status with a 4 s bound and
// read EVERY failure of that call — a timeout during a main-thread freeze, a spawn
// error, a crash — as "the credential is missing". The row was failed terminally
// as "Provider authentication unavailable: ..." and handed to the auth fallback.
//
// 5ad6a4cd8 fixed the same class for the OpenCode/Command Code harness probes
// with classifyAuthProbe (only a completed check that does not show the
// credential is 'unauthenticated'; a check that did not answer is 'unknown').
// This gate now uses that same reading, and an unanswered check is routed into
// the existing bounded pre-claim row deferral (_deferLaunchRowAndContinue ->
// queueRecordLaunchDeferral) instead of a terminal failure.
//
// The function under test is extracted verbatim from src/server.js (it is a
// closure inside createApp), the same technique as provider-launch-failure-7264.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLAUDE_SIGN_IN_MESSAGE } from '../src/agent-config-isolation.js';
import { inspectLaunchCredential, providerFailureTerminalReason } from '../src/provider-launch-failure.js';
import { classifyAuthProbe } from '../src/agent-harness-runtime.js';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const marker = new RegExp(`^( *)(?:async )?function ${name}\\(`, 'm').exec(source);
  assert.ok(marker, name);
  const closing = new RegExp(`\\n${marker[1]}}\\r?\\n`, 'g');
  closing.lastIndex = marker.index;
  const end = closing.exec(source);
  assert.ok(end, name);
  return source.slice(marker.index, end.index + marker[1].length + 2);
}

const scratch = new URL('../.orbit/tmp/', import.meta.url);
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(fileURLToPath(scratch), 'credential-7935-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

// No ~/.claude or ~/.codex credential file under this home, so a default-config
// launch is `nativeStorePossible` and the gate must ask the CLI.
const emptyHome = join(root, 'home');
mkdirSync(emptyHome, { recursive: true });

function harness({ env = {}, execFileAsync, getSpawnEnv = () => env, cli = name => name } = {}) {
  const row = { id: 7935, project: 'orbit', status: 'pending' };
  const writes = [];
  const execCalls = [];
  const context = vm.createContext({
    classifyAuthProbe,
    providerFailureTerminalReason,
    inspectLaunchCredential: args => inspectLaunchCredential({ ...args, home: emptyHome }),
    getSpawnEnv,
    resolveClaudeCliAsync: async () => cli('claude'),
    resolveCodexBinaryAsync: async () => cli('codex'),
    resolveCodexJsEntry: () => null,
    resolveSystemNodeAsync: async () => null,
    execFileAsync: async (...args) => { execCalls.push(args); return execFileAsync(...args); },
    queueGetById: () => ({ ...row }),
    queueGetTerminalReason: () => ({}),
    queueUpdateStatus: (...args) => writes.push(['status', ...args]),
    queueSetTerminalReason: (...args) => writes.push(['terminalReason', ...args]),
    queueMergeMetadata: (...args) => writes.push(['metadata', ...args]),
    maybeTriggerQuotaFallback: async (...args) => { writes.push(['fallback', ...args]); return true; },
    broadcastDeployEvent: () => {},
    log: () => {},
  });
  vm.runInContext(extractFunction(server, '_providerCredentialPreflight'), context);
  return {
    writes,
    execCalls,
    run: (runner = 'claude') => context._providerCredentialPreflight('orbit', row,
      { runner, provider: runner === 'claude' ? 'anthropic' : 'openai', model: 'fixture-model', complexity: 'high' }),
  };
}

// The shape Node's execFile rejects with when its `timeout` kills the child.
const timedOut = () => Object.assign(new Error('Command failed: claude auth status --json'),
  { killed: true, signal: 'SIGTERM', code: null, stdout: '', stderr: '' });
const exitedWith = (code, stdout = '', stderr = '') => Object.assign(new Error('Command failed'),
  { killed: false, signal: null, code, stdout, stderr });

test('a timed-out login-status check is a retryable launch failure, not a terminal one', async () => {
  const h = harness({ execFileAsync: async () => { throw timedOut(); } });
  const gate = await h.run('claude');
  assert.equal(h.execCalls.length, 1, 'the CLI check ran (default config, no credential file)');
  assert.equal(gate.ok, false);
  assert.equal(gate.retryable, true);
  assert.equal(gate.message, 'Provider authentication could not be checked: claude login status - the authentication probe timed out.');
  assert.doesNotMatch(gate.message, /Provider authentication unavailable/);
  assert.deepEqual(h.writes, [], 'the row is not failed, not given a terminal reason, and not handed to fallback');
});

test('a check that could not be spawned or crashed without an answer is retryable too', async () => {
  for (const [runner, error] of [
    ['claude', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })],
    ['codex', exitedWith(3221225477, '', 'fatal runtime error')],
    ['claude', exitedWith(1, 'not json', '')],
    // An MCP warning is not a statement about the model credential.
    ['codex', exitedWith(1, '', 'The orbit_pc MCP server is not logged in. Run `codex mcp login orbit_pc`.')],
  ]) {
    const h = harness({ execFileAsync: async () => { throw error; } });
    const gate = await h.run(runner);
    assert.equal(gate.retryable, true, `${runner}: ${error.message}`);
    assert.deepEqual(h.writes, []);
  }
});

test('an inspection that throws is retryable rather than "unavailable"', async () => {
  const h = harness({ getSpawnEnv: () => { throw new Error('config read failed'); }, execFileAsync: async () => ({}) });
  const gate = await h.run('claude');
  assert.equal(gate.retryable, true);
  assert.match(gate.message, /could not be checked: claude spawn credential could not be inspected/);
  assert.deepEqual(h.writes, []);
});

test('a completed logout check fails the row with the appropriate sign-in message', async () => {
  // Measured 2026-10-01: both CLIs exit 1 WITH an explicit statement when logged out.
  for (const [runner, error, credential] of [
    ['claude', exitedWith(1, '{"loggedIn": false, "authMethod": "none"}'), join(emptyHome, '.claude', '.credentials.json')],
    ['codex', exitedWith(1, '', 'Not logged in\n'), join(emptyHome, '.codex', 'auth.json')],
  ]) {
    const h = harness({ execFileAsync: async () => { throw error; } });
    const gate = await h.run(runner);
    assert.equal(gate.ok, false);
    assert.notEqual(gate.retryable, true, runner);
    if (runner === 'claude') assert.equal(gate.message, CLAUDE_SIGN_IN_MESSAGE);
    else assert.ok(gate.message.startsWith(`Provider authentication unavailable: ${credential} (`), gate.message);
    const status = h.writes.find(([kind]) => kind === 'status');
    assert.deepEqual(status.slice(1, 4), [7935, 'failed', gate.message]);
    assert.ok(h.writes.some(([kind]) => kind === 'fallback'), 'the existing auth fallback still runs');
  }
});

test('no CLI installed is an answer: the missing-credential failure stands', async () => {
  const h = harness({ cli: () => null, execFileAsync: async () => { throw new Error('must not run'); } });
  const gate = await h.run('claude');
  assert.equal(h.execCalls.length, 0);
  assert.notEqual(gate.retryable, true);
  assert.equal(gate.message, CLAUDE_SIGN_IN_MESSAGE);
  assert.ok(h.writes.some(([kind, , status]) => kind === 'status' && status === 'failed'));
});

test('a completed check that says logged in passes', async () => {
  for (const [runner, result] of [
    ['claude', { stdout: '{"loggedIn": true}', stderr: '' }],
    ['codex', { stdout: 'Logged in using ChatGPT\n', stderr: '' }],
  ]) {
    const h = harness({ env: { FIXTURE: runner }, execFileAsync: async () => result });
    const gate = await h.run(runner);
    assert.equal(gate.ok, true, runner);
    assert.deepEqual(gate.env, { FIXTURE: runner });
    assert.deepEqual(h.writes, []);
  }
});

test('legacy isolated credential contents never override the shared CLI status answer', async () => {
  const dir = join(root, 'claude-spawn-config');
  mkdirSync(dir, { recursive: true });
  for (const contents of ['{invalid', '{"claudeAiOauth":{"expiresAt":0}}']) {
    writeFileSync(join(dir, '.credentials.json'), contents);
    for (const loggedIn of [true, false]) {
      const h = harness({ env: {}, execFileAsync: async () => ({ stdout: JSON.stringify({ loggedIn }) }) });
      const gate = await h.run('claude');
      assert.equal(h.execCalls.length, 1);
      assert.equal(gate.ok, loggedIn);
      if (!loggedIn) assert.equal(gate.message, CLAUDE_SIGN_IN_MESSAGE);
      assert.equal(readFileSync(join(dir, '.credentials.json'), 'utf8'), contents);
    }
  }
});

// ── Routing: the retryable result reaches the existing bounded deferral ───────

const BEGIN = '// [orbit-test-anchor: agentless-credential-gate]';
const END = '// [/orbit-test-anchor: agentless-credential-gate]';

async function extractResolveLaunchCredentialGate() {
  const body = spawnSource.slice(spawnSource.indexOf(BEGIN) + BEGIN.length, spawnSource.indexOf(END));
  const file = join(root, 'credential-gate.mjs');
  const src = (rel) => JSON.stringify(pathToFileURL(fileURLToPath(new URL(`../src/${rel}`, import.meta.url))).href);
  writeFileSync(file, `import { brokerResumeOwnership } from ${src('opencode-broker-recovery.js')};\nimport { classifyRowDispatch } from ${src('agentless-dispatch.js')};\n`
    + `import { operatorModelColumn } from ${src('model-column-authority.js')};\n${body}\n`);
  return (await import(pathToFileURL(file).href)).resolveLaunchCredentialGate;
}

test('resolveLaunchCredentialGate carries retryable and the reason out to the launch path', async () => {
  const resolveLaunchCredentialGate = await extractResolveLaunchCredentialGate();
  const deps = (preflight) => ({
    row: { id: 7935, project: 'orbit', entry_type: 'prompt', model: null, metadata: '{}', content: 'work\ncomplexity: high' },
    slug: 'orbit', projectRoot: root, projectConfig: { settings: {} }, config: { modelTiers: { high: {} } },
    releaseGateRunner: null, providerCredentialPreflight: preflight,
    isQubicThemeBuild: () => false, parseOnboardingAction: () => null,
    parseContentTagFull: () => ({}), parseComplexityLevel: () => 'high',
    resolveValidatedTierModel: () => ({ allowed: true, model: 'claude-opus-5-5', provider: 'anthropic' }),
    resolveNativeHarnessRoute: () => ({ runner: 'claude', provider: 'anthropic' }),
    providerForModelStrict: () => 'anthropic', modelBoundProviders: new Set(),
    resolveProviderFromModel: () => 'anthropic', resolveRunnerForProvider: () => 'claude',
    resolveHarnessRoute: async () => ({ ok: true, harnessId: 'claude' }),
    getSecret: () => null, deepseekVaultService: 'deepseek',
  });
  const unanswered = await resolveLaunchCredentialGate(deps(async () => ({
    ok: false, retryable: true, failureClass: 'auth', message: 'Provider authentication could not be checked: x.' })));
  assert.equal(unanswered.ok, false);
  assert.equal(unanswered.retryable, true);
  assert.equal(unanswered.reason, 'Provider authentication could not be checked: x.');
  assert.equal(unanswered.runner, 'claude');

  const answered = await resolveLaunchCredentialGate(deps(async () => ({
    ok: false, failureClass: 'auth', message: 'Provider authentication unavailable: y (absent).' })));
  assert.equal(answered.ok, false);
  assert.equal(answered.retryable, false);

  const ok = await resolveLaunchCredentialGate(deps(async () => ({ ok: true, env: { A: '1' } })));
  assert.equal(ok.ok, true);
  assert.equal(ok.retryable, false);
  assert.equal(ok.reason, null);
});

test('the launch path sends a retryable gate to the existing row deferral, before pool and claim', () => {
  const helper = spawnSource.indexOf('const _deferLaunchRowAndContinue = async');
  const gate = spawnSource.indexOf('const gate = await resolveLaunchCredentialGate({');
  assert.ok(helper > 0 && gate > helper, 'the gate runs after the deferral helper exists');
  assert.ok(gate < spawnSource.indexOf('_isoProvisionDependencyPoolAsync({'), 'before pool provisioning');
  assert.ok(gate < spawnSource.indexOf("classifyLaunchPreflightGate('queue-claim')"), 'before the queue claim');
  const block = spawnSource.slice(gate, spawnSource.indexOf("classifyLaunchPreflightGate('repository-quarantine')", gate));
  const retry = block.indexOf('if (gate.ok === false && gate.retryable)');
  const terminal = block.indexOf("if (gate.ok === false) return { failed: true, reason: 'auth', slotHeld: false };");
  assert.ok(retry > 0 && terminal > retry, 'retryable is decided before the terminal auth return');
  assert.match(block.slice(retry, terminal), /return _deferLaunchRowAndContinue\(_credentialDisposition\.rowDeferral/);
  assert.doesNotMatch(block, /queueUpdateStatus|failLaunchSetup|setTimeout|setInterval/, 'no new failure write, timer or retry loop');
  // Exactly one credential gate call in the launch path.
  assert.equal(spawnSource.split('await resolveLaunchCredentialGate({').length, 2);
});
