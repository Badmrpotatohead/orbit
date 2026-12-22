// The one-login contract. Only synthetic filesystem adapters or temporary homes are used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { applyOrbitClaudeConfig, applyConfigIsolationEnv, resolveConfigIsolation, CLAUDE_SIGN_IN_MESSAGE } from '../src/agent-config-isolation.js';
import { inspectLaunchCredential } from '../src/provider-launch-failure.js';
import { buildClaudePrintArgs, queuedRuleDiscoveryArgs } from '../src/agent-cli-spawn.js';
import { VENDOR_DEFAULT_MODEL_IDS } from '../src/apollo-model-catalog.js';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const runtime = readFileSync(new URL('../src/agent-sessions/session-runtime.js', import.meta.url), 'utf8');

function forbidden() { assert.fail('Credential reads and filesystem mutations are forbidden'); }
const metadataOnlyFs = { existsSync: () => true, readFileSync: forbidden, mkdirSync: forbidden, renameSync: forbidden, writeFileSync: forbidden, copyFileSync: forbidden };

for (const platform of ['win32', 'linux', 'darwin']) {
  for (const present of [true, false]) {
    test(`${platform}: Claude shares the default config with credential present=${present}`, () => {
      const fs = { ...metadataOnlyFs, existsSync: () => present };
      const options = { homeDir: '/fixture/home', orbitDir: '/fixture/orbit', platform, isolationEnv: {}, fs };
      const decision = resolveConfigIsolation({ ...options, env: {}, runnerId: 'claude' });
      assert.equal(decision.isolate, false);
      assert.equal(decision.mode, 'shared-existing-login');
      assert.equal(decision.credentialPresent, present);
      assert.equal(decision.sharedConfigDir, join('/fixture/home', '.claude'));
      assert.equal(decision.expectSignIn, false);
      const env = { CLAUDE_CONFIG_DIR: '/old/orbit/config', CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token', PATH: '/tools' };
      assert.deepEqual(applyOrbitClaudeConfig(env, options), { isolated: false, configDir: null });
      assert.deepEqual(env, { PATH: '/tools' });
    });
  }
}

test('non-Claude runners keep their existing shared and debug-isolated decisions', () => {
  for (const runnerId of ['codex', 'grok', 'opencode', 'codewhale', 'agy']) {
    for (const present of [true, false]) {
      for (const forced of [false, true]) {
        const decision = resolveConfigIsolation({ runnerId, homeDir: '/fixture/home', fs: { existsSync: () => present },
          env: forced ? { ORBIT_CLAUDE_FORCE_ISOLATED_CONFIG: '1' } : {} });
        assert.equal(decision.isolate, runnerId !== 'agy' && forced, runnerId);
        const env = { KEEP: 'yes' };
        for (const name of decision.configDirEnv) env[name] = '/inherited';
        applyConfigIsolationEnv(env, decision, '/isolated');
        assert.equal(env.KEEP, 'yes');
        if (!decision.isolate) for (const name of decision.configDirEnv) assert.equal(env[name], undefined);
      }
    }
  }
});

test('debug isolation never reads, creates or retires credentials and gives no sign-in path', () => {
  const env = {};
  const debug = { ORBIT_CLAUDE_FORCE_ISOLATED_CONFIG: '1' };
  const decision = resolveConfigIsolation({ runnerId: 'claude', env: debug, fs: metadataOnlyFs });
  assert.equal(decision.expectSignIn, false);
  assert.doesNotMatch(decision.reason, /sign in|auth login|claude-spawn-config/);
  applyOrbitClaudeConfig(env, { orbitDir: '/fixture/orbit', isolationEnv: debug, fs: metadataOnlyFs });
  assert.equal(env.CLAUDE_CONFIG_DIR, join('/fixture/orbit', 'claude-spawn-config'));
});

test('launch preflight delegates to CLI status and never opens a Claude credential', () => {
  for (const env of [{}, { CLAUDE_CONFIG_DIR: '/fixture/debug' }]) {
    const result = inspectLaunchCredential({ runner: 'claude', env, home: '/fixture/home', read: forbidden, exists: forbidden });
    assert.equal(result.nativeStorePossible, true);
    assert.equal(result.message, CLAUDE_SIGN_IN_MESSAGE);
    assert.match(result.message, /normal terminal.*run claude.*\/login/);
    assert.doesNotMatch(result.message, /CLAUDE_CONFIG_DIR|claude-spawn-config|agent-sessions-config/);
  }
});

test('both usage launch modes name a model and use the shared configuration', async () => {
  const marker = '  async function _probeClaudeUsageNonInteractive';
  const start = server.indexOf(marker);
  const end = server.indexOf('\n  // #4035:', start);
  assert.ok(start > 0 && end > start);
  let invocation;
  const context = vm.createContext({
    _resolveClaudeUsageCli: async () => 'fixture-claude', process: { env: { CLAUDE_CONFIG_DIR: '/old/config', CLAUDE_CODE_OAUTH_TOKEN: 'fake' } },
    orbitDir: '/fixture/orbit', applyOrbitClaudeConfig, VENDOR_DEFAULT_MODEL_IDS, tmpdir: () => '/fixture/tmp',
    execFileAsync: async (cmd, args, options) => { invocation = { cmd, args, options }; throw new Error('fixture-stop'); },
    isClaudeAuthFailureFrame: () => false, isClaudeAuthLoss: () => false,
  });
  vm.runInContext(server.slice(start, end), context);
  await assert.rejects(context._probeClaudeUsageNonInteractive());
  assert.ok(invocation);
  assert.equal(invocation.options.env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(invocation.options.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(invocation.args[invocation.args.indexOf('--model') + 1], VENDOR_DEFAULT_MODEL_IDS.anthropic);

  Object.assign(context, {
    execFileAsync: async () => ({ stdout: 'Please run /login', stderr: '' }),
    _isClaudeAuthFailureFrame: () => true,
    _persistClaudeUsageCapture: () => {},
    updateClaudeMaxSessionSnapshot: async value => value,
    _claudeAuthDownMessage: () => CLAUDE_SIGN_IN_MESSAGE,
    broadcastDeployEvent: () => {}, log: () => {},
  });
  const down = await context._probeClaudeUsageNonInteractive();
  assert.equal(down.claudeAuthDown, true);
  assert.equal(down.claudeAuthMessage, CLAUDE_SIGN_IN_MESSAGE);
  assert.equal(down.error, CLAUDE_SIGN_IN_MESSAGE);

  const a = server.indexOf('  async function _claudeUsageProbeArgs()');
  const b = server.indexOf('\n  async function _ensureClaudePersistentSession', a);
  const probe = vm.createContext({ VENDOR_DEFAULT_MODEL_IDS, CLAUDE_USAGE_PROBE_SESSION_ID: 'fixture', CLAUDE_USAGE_PROBE_NAME: 'fixture',
    _findClaudeUsageProbeTranscript: async () => ({ matches: [], complete: true }) });
  vm.runInContext(server.slice(a, b), probe);
  const fresh = await probe._claudeUsageProbeArgs();
  assert.equal(fresh[fresh.indexOf('--model') + 1], VENDOR_DEFAULT_MODEL_IDS.anthropic);
  probe._findClaudeUsageProbeTranscript = async () => ({ matches: [], complete: false });
  const resume = await probe._claudeUsageProbeArgs();
  assert.equal(resume[resume.indexOf('--model') + 1], VENDOR_DEFAULT_MODEL_IDS.anthropic);
  assert.match(server, /const _claudeUsageProbeProjectsDir = \(\) => join\(homedir\(\), '\.claude', 'projects'\)/);
});

test('shared launches retain global memory and pin models independently of settings.json', () => {
  for (const model of [undefined, 'claude-model-fixture']) {
    const args = buildClaudePrintArgs({ model });
    assert.equal(args[args.indexOf('--model') + 1], model || VENDOR_DEFAULT_MODEL_IDS.anthropic);
  }
  const args = queuedRuleDiscoveryArgs('claude', join(homedir(), 'fixture-project'));
  const excludes = JSON.parse(args[1]).claudeMdExcludes;
  assert.ok(!excludes.includes(join(homedir(), '.claude', 'CLAUDE.md').replaceAll('\\', '/')));
  assert.match(server, /\[spawn-auth\] path=defaultClaudeConfig credSource=default-claude-config/);
  assert.match(runtime, /orbitMcpConnectorName && launchEnv\.authPlan\?\.isolate\s*\? mergeClaudeOrbitReadPermissions/);
  // Agent Sessions with no explicit model pass no --model. Usage probes and
  // print launches above still pin a catalogue model on their own.
  assert.match(runtime, /const requestedModel = explicitLaunchModelId\(modelId\) \|\| null/);
  assert.doesNotMatch(runtime, /agentId === 'claude-code' \? VENDOR_DEFAULT_MODEL_IDS\.anthropic/);
  assert.match(server, /claudeArgs\.push\('--model', VENDOR_DEFAULT_MODEL_IDS\.anthropic\)/);
  assert.match(server, /if \(command === 'claude'\) applyOrbitClaudeConfig\(terminalEnv, \{ isolationEnv: \{\} \}\)/);
  const manualRoute = readFileSync(new URL('../src/routes/agent.js', import.meta.url), 'utf8');
  assert.match(manualRoute, /runner === 'claude' && !spawnArgs\.some/);
  assert.match(manualRoute, /spawnArgs\.push\('--model', VENDOR_DEFAULT_MODEL_IDS\.anthropic\)/);
});

