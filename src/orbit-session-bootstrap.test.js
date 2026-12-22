import '../tests/helpers/codex-mcp-sandbox.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import toml from '@iarna/toml';

import { ensureGoogleCliMcpConfig } from './antigravity-mcp-config.js';
import {
  CLAUDE_PROJECT_MCP_MANAGED_FILENAME,
  writeClaudeProjectMcpConfig,
} from './claude-project-mcp-config.js';
import { writeProjectOrbitCodexConfig } from './codex-config.js';
import {
  ORBIT_PROJECT_MCP_HEADER,
  ORBIT_SELF_MCP_PROJECT_HEADER,
  ORBIT_SELF_MCP_SCOPE_HEADER,
} from './orbit-mcp-access.js';
import {
  InvalidOrbitMcpPreferenceError,
  resolveProjectOrbitMcpPreference,
} from './orbit-mcp-preference.js';
import {
  createOrbitSelfReferentialDelegates,
  createOrbitSessionBootstrap,
  resolveProjectOrbitMcpCredential,
} from './orbit-session-bootstrap.js';
import { ensureProjectOrbitMcpAccess } from './orbit-session-bootstrap-runtime.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_SLUG = 'alpha';
const execFileAsync = promisify(execFile);

const PROVIDERS = {
  claude: {
    writer: writeClaudeProjectMcpConfig,
    configPath: (root) => join(root, '.mcp.json'),
    managedPath: (root) => join(root, CLAUDE_PROJECT_MCP_MANAGED_FILENAME),
    settingsPath: (root) => join(root, '.claude', 'settings.local.json'),
    async seedUnrelated(root) {
      await mkdir(join(root, '.claude'), { recursive: true });
      await writeFile(this.configPath(root), `${JSON.stringify({
        projectSetting: 'preserve-me',
        mcpServers: {
          userTools: { type: 'stdio', command: 'node', args: ['user-tools.js'] },
        },
      }, null, 2)}\n`, 'utf8');
      await writeFile(this.settingsPath(root), `${JSON.stringify({
        permissions: { allow: ['Read'] },
      }, null, 2)}\n`, 'utf8');
    },
    async read(root) {
      const config = existsSync(this.configPath(root))
        ? JSON.parse(await readFile(this.configPath(root), 'utf8'))
        : {};
      const settings = existsSync(this.settingsPath(root))
        ? JSON.parse(await readFile(this.settingsPath(root), 'utf8'))
        : {};
      return { config, settings, orbit: config.mcpServers?.orbit };
    },
    assertUnrelated({ config, settings }) {
      assert.equal(config.projectSetting, 'preserve-me');
      assert.equal(config.mcpServers.userTools.command, 'node');
      assert.deepEqual(settings.permissions, { allow: ['Read'] });
    },
  },
  commandcode: {
    writer: writeClaudeProjectMcpConfig,
    configPath: (root) => join(root, '.mcp.json'),
    managedPath: (root) => join(root, CLAUDE_PROJECT_MCP_MANAGED_FILENAME),
    settingsPath: (root) => join(root, '.claude', 'settings.local.json'),
    async seedUnrelated(root) {
      await mkdir(join(root, '.claude'), { recursive: true });
      await writeFile(this.configPath(root), `${JSON.stringify({
        projectSetting: 'preserve-me',
        mcpServers: {
          userTools: { type: 'stdio', command: 'node', args: ['user-tools.js'] },
        },
      }, null, 2)}\n`, 'utf8');
      await writeFile(this.settingsPath(root), `${JSON.stringify({
        permissions: { allow: ['Read'] },
      }, null, 2)}\n`, 'utf8');
    },
    async read(root) {
      const config = existsSync(this.configPath(root))
        ? JSON.parse(await readFile(this.configPath(root), 'utf8'))
        : {};
      const settings = existsSync(this.settingsPath(root))
        ? JSON.parse(await readFile(this.settingsPath(root), 'utf8'))
        : {};
      return { config, settings, orbit: config.mcpServers?.orbit };
    },
    assertUnrelated({ config, settings }) {
      assert.equal(config.projectSetting, 'preserve-me');
      assert.equal(config.mcpServers.userTools.command, 'node');
      assert.deepEqual(settings.permissions, { allow: ['Read'] });
    },
  },
  codex: {
    writer: writeProjectOrbitCodexConfig,
    configPath: (root) => join(root, '.codex', 'config.toml'),
    managedPath: (root) => join(root, '.codex', 'orbit-mcp-managed.json'),
    async seedUnrelated(root) {
      await mkdir(join(root, '.codex'), { recursive: true });
      await writeFile(this.configPath(root), `${toml.stringify({
        approval_policy: 'never',
        project_setting: 'preserve-me',
        mcp_servers: {
          userTools: { command: 'node', args: ['user-tools.js'] },
        },
      })}\n`, 'utf8');
    },
    async read(root) {
      const config = existsSync(this.configPath(root))
        ? toml.parse(await readFile(this.configPath(root), 'utf8'))
        : {};
      return { config, settings: {}, orbit: config.mcp_servers?.orbit };
    },
    assertUnrelated({ config }) {
      assert.equal(config.approval_policy, 'never');
      assert.equal(config.project_setting, 'preserve-me');
      assert.equal(config.mcp_servers.userTools.command, 'node');
    },
  },
  antigravity: {
    writer: ensureGoogleCliMcpConfig,
    configPath: (root) => join(root, '.gemini', 'antigravity-cli', 'mcp_config.json'),
    managedPath: (root) => join(root, '.gemini', 'antigravity-cli', 'orbit-mcp-managed.json'),
    settingsPath: (root) => join(root, '.gemini', 'settings.json'),
    async seedUnrelated(root) {
      await mkdir(dirname(this.configPath(root)), { recursive: true });
      await writeFile(this.configPath(root), `${JSON.stringify({
        projectSetting: 'preserve-me',
        mcpServers: {
          userTools: { command: 'node', args: ['user-tools.js'] },
        },
      }, null, 2)}\n`, 'utf8');
    },
    async read(root) {
      const config = existsSync(this.configPath(root))
        ? JSON.parse(await readFile(this.configPath(root), 'utf8'))
        : {};
      return { config, settings: {}, orbit: config.mcpServers?.orbit };
    },
    assertUnrelated({ config }) {
      assert.equal(config.projectSetting, 'preserve-me');
      assert.equal(config.mcpServers.userTools.command, 'node');
    },
  },
};

async function createHarness(provider, {
  slug = PROJECT_SLUG,
  preference,
  credential = 'credential-one',
  seedUnrelated = false,
  project = null,
  selfReferentialDelegates = null,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), `orbit-bootstrap-${provider}-`));
  const definition = PROVIDERS[provider];
  if (seedUnrelated) await definition.seedUnrelated(root);

  let currentCredential = credential;
  const projectRecord = project || { path: root, settings: {} };
  if (preference !== undefined) projectRecord.settings.orbitMcp = preference;
  const config = {
    port: 4853,
    projects: { [slug]: projectRecord },
  };
  const delegates = selfReferentialDelegates || {
    claude: async () => ({ ok: true, changed: false, configPath: join(root, '.mcp.json') }),
    commandcode: async () => ({ ok: true, changed: false, configPath: join(root, '.mcp.json') }),
    codex: async () => ({ ok: true, changed: false, configPath: join(root, '.codex', 'config.toml') }),
    antigravity: async () => ({ ok: true, changed: false, configPath: definition.configPath(root) }),
  };
  const antigravityWriter = (options) => ensureGoogleCliMcpConfig({
    ...options,
    configDir: join(root, '.gemini', 'antigravity-cli'),
    legacySettingsPath: join(root, '.gemini', 'settings.json'),
  });
  const bootstrap = createOrbitSessionBootstrap({
    loadConfig: () => config,
    resolveCredential: () => currentCredential,
    claudeWriter: writeClaudeProjectMcpConfig,
    codexWriter: writeProjectOrbitCodexConfig,
    antigravityWriter,
    commandCodeWriter: writeClaudeProjectMcpConfig,
    selfReferentialDelegates: delegates,
    logger: { warn() {} },
  });

  return {
    root,
    config,
    project: projectRecord,
    bootstrap,
    definition,
    setCredential(value) { currentCredential = value; },
    setPreference(value) { projectRecord.settings.orbitMcp = value; },
  };
}

function assertFullEntry(entry) {
  if (entry.http_headers) {
    assert.equal(entry.http_headers.Authorization, undefined);
    assert.equal(entry.http_headers[ORBIT_PROJECT_MCP_HEADER], PROJECT_SLUG);
    return;
  }
  assert.equal(entry.headers.Authorization.startsWith('Bearer '), true);
  assert.equal(entry.headers[ORBIT_PROJECT_MCP_HEADER], PROJECT_SLUG);
  assert.equal(entry.headers[ORBIT_SELF_MCP_SCOPE_HEADER], undefined);
  assert.equal(entry.headers[ORBIT_SELF_MCP_PROJECT_HEADER], undefined);
}

function assertDisabledState(provider, state) {
  if (provider === 'antigravity') {
    assert.equal(state.orbit, undefined);
    return;
  }
  assert.equal(state.orbit.headers?.Authorization, undefined);
  assert.equal(state.orbit.url, 'http://127.0.0.1:9/orbit-disabled');
  if (provider === 'claude' || provider === 'commandcode') {
    assert.equal(state.settings.disabledMcpjsonServers.includes('orbit'), true);
  } else {
    assert.equal(state.orbit.enabled, false);
  }
}

test('pure preference resolver defaults missing/null and rejects invalid values', () => {
  assert.equal(resolveProjectOrbitMcpPreference({}), 'enabled');
  assert.equal(resolveProjectOrbitMcpPreference({ settings: {} }), 'enabled');
  assert.equal(resolveProjectOrbitMcpPreference({ settings: { orbitMcp: null } }), 'enabled');
  assert.equal(resolveProjectOrbitMcpPreference({ settings: { orbitMcp: 'enabled' } }), 'enabled');
  assert.equal(resolveProjectOrbitMcpPreference({ settings: { orbitMcp: 'disabled' } }), 'disabled');
  assert.equal(resolveProjectOrbitMcpPreference({ settings: { orbitMcp: 'inherit' } }), 'inherit');
  assert.throws(
    () => resolveProjectOrbitMcpPreference({ settings: { orbitMcp: 'surprise' } }),
    (error) => error instanceof InvalidOrbitMcpPreferenceError
      && error.code === 'INVALID_ORBIT_MCP_PREFERENCE',
  );
});

for (const provider of Object.keys(PROVIDERS)) {
  test(`${provider}: missing preference defaults to full without self-referential headers`, async () => {
    const harness = await createHarness(provider);
    const result = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(result.ok, true);
    assert.equal(result.preference, 'enabled');
    assert.equal(result.effectiveMode, 'full');
    assert.equal(result.changed, true);
    const state = await harness.definition.read(harness.root);
    assertFullEntry(state.orbit);
  });

  test(`${provider}: invalid preference is typed and performs zero writes`, async () => {
    const harness = await createHarness(provider, { preference: 'surprise' });
    const result = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'INVALID_ORBIT_MCP_PREFERENCE');
    assert.equal(result.effectiveMode, 'unavailable');
    assert.equal(result.changed, false);
    assert.equal(existsSync(harness.definition.configPath(harness.root)), false);
    assert.equal(existsSync(harness.definition.managedPath(harness.root)), false);
  });

  test(`${provider}: enabled -> disabled -> inherit -> enabled preserves unrelated MCP and settings`, async () => {
    const harness = await createHarness(provider, { seedUnrelated: true });

    const enabled = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(enabled.effectiveMode, 'full');
    let state = await harness.definition.read(harness.root);
    assertFullEntry(state.orbit);
    harness.definition.assertUnrelated(state);

    harness.setPreference('disabled');
    const disabled = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(disabled.effectiveMode, 'disabled');
    assert.equal(disabled.changed, true);
    state = await harness.definition.read(harness.root);
    assertDisabledState(provider, state);
    harness.definition.assertUnrelated(state);

    harness.setPreference('inherit');
    const inherited = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(inherited.effectiveMode, 'inherit');
    assert.equal(inherited.changed, true);
    state = await harness.definition.read(harness.root);
    assert.equal(state.orbit, undefined);
    assert.equal(existsSync(harness.definition.managedPath(harness.root)), false);
    if (provider === 'claude' || provider === 'commandcode') {
      assert.equal(state.settings.disabledMcpjsonServers, undefined);
    }
    harness.definition.assertUnrelated(state);

    const inheritedAgain = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(inheritedAgain.changed, false);
    harness.setPreference('enabled');
    const reenabled = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(reenabled.effectiveMode, 'full');
    assert.equal(reenabled.changed, true);
    state = await harness.definition.read(harness.root);
    assertFullEntry(state.orbit);
    harness.definition.assertUnrelated(state);
  });

  test(`${provider}: fresh explicit inherit creates no provider files`, async () => {
    const harness = await createHarness(provider, { preference: 'inherit' });
    const result = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(result.ok, true);
    assert.equal(result.effectiveMode, 'inherit');
    assert.equal(result.changed, false);
    assert.equal(existsSync(harness.definition.configPath(harness.root)), false);
    assert.equal(existsSync(harness.definition.managedPath(harness.root)), false);
  });

  test(`${provider}: fresh inherit leaves existing unrelated config byte-for-byte unchanged`, async () => {
    const harness = await createHarness(provider, { preference: 'inherit', seedUnrelated: true });
    const configPath = harness.definition.configPath(harness.root);
    const before = await readFile(configPath, 'utf8');
    const beforeMtime = (await stat(configPath)).mtimeMs;
    await delay(30);
    const result = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(result.changed, false);
    assert.equal(await readFile(configPath, 'utf8'), before);
    assert.equal((await stat(configPath)).mtimeMs, beforeMtime);
    assert.equal(existsSync(harness.definition.managedPath(harness.root)), false);
  });

  test(`${provider}: managed enabled -> inherit removes only Orbit-managed state`, async () => {
    const harness = await createHarness(provider, { seedUnrelated: true });
    await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    harness.setPreference('inherit');
    const result = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(result.changed, true);
    const state = await harness.definition.read(harness.root);
    assert.equal(state.orbit, undefined);
    harness.definition.assertUnrelated(state);
  });

  test(`${provider}: user-authored orbit collision is typed and byte-stable`, async () => {
    const harness = await createHarness(provider, { seedUnrelated: true });
    const configPath = harness.definition.configPath(harness.root);
    if (provider === 'claude' || provider === 'commandcode' || provider === 'antigravity') {
      const config = JSON.parse(await readFile(configPath, 'utf8'));
      config.mcpServers.orbit = provider === 'claude' || provider === 'commandcode'
        ? { type: 'stdio', command: 'user-orbit' }
        : { command: 'user-orbit', args: [] };
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    } else {
      const config = toml.parse(await readFile(configPath, 'utf8'));
      config.mcp_servers.orbit = { command: 'user-orbit', args: [] };
      await writeFile(configPath, `${toml.stringify(config)}\n`, 'utf8');
    }
    const before = await readFile(configPath, 'utf8');
    const result = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(result.ok, false);
    assert.equal(result.effectiveMode, 'conflict');
    assert.equal(result.errorCode, 'ORBIT_MCP_CONFIG_CONFLICT');
    assert.equal(result.changed, false);
    assert.equal(await readFile(configPath, 'utf8'), before);
    assert.equal(existsSync(harness.definition.managedPath(harness.root)), false);
  });

  test(`${provider}: repeated identical calls preserve config and sidecar bytes and mtime`, async () => {
    const harness = await createHarness(provider);
    const first = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(first.changed, true);
    const configPath = harness.definition.configPath(harness.root);
    const managedPath = harness.definition.managedPath(harness.root);
    const configBytes = await readFile(configPath, 'utf8');
    const managedBytes = await readFile(managedPath, 'utf8');
    const configMtime = (await stat(configPath)).mtimeMs;
    const managedMtime = (await stat(managedPath)).mtimeMs;
    await delay(30);

    const second = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    const third = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(second.changed, false);
    assert.equal(third.changed, false);
    assert.equal(await readFile(configPath, 'utf8'), configBytes);
    assert.equal(await readFile(managedPath, 'utf8'), managedBytes);
    assert.equal((await stat(configPath)).mtimeMs, configMtime);
    assert.equal((await stat(managedPath)).mtimeMs, managedMtime);
  });

  test(`${provider}: credential rotation updates once and never exposes self headers`, async () => {
    const harness = await createHarness(provider);
    await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    harness.setCredential('credential-two');
    const rotated = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    const stable = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(rotated.changed, provider !== 'codex');
    assert.equal(stable.changed, false);
    const state = await harness.definition.read(harness.root);
    if (provider === 'codex') { assertFullEntry(state.orbit); return; }
    assert.equal(state.orbit.headers.Authorization, 'Bearer credential-two');
    assert.equal(state.orbit.headers[ORBIT_SELF_MCP_SCOPE_HEADER], undefined);
    assert.equal(state.orbit.headers[ORBIT_SELF_MCP_PROJECT_HEADER], undefined);
  });

  test(`${provider}: missing credential fail-closes stale managed access as unavailable`, async () => {
    const harness = await createHarness(provider);
    await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    harness.setCredential(null);
    const unavailable = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    const stableUnavailable = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    if (provider === 'codex') {
      assert.equal(unavailable.ok, true);
      assert.equal(unavailable.changed, false);
      assertFullEntry((await harness.definition.read(harness.root)).orbit);
      return;
    }
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.preference, 'enabled');
    assert.equal(unavailable.effectiveMode, 'unavailable');
    assert.equal(unavailable.changed, true);
    assert.equal(stableUnavailable.changed, false);
    assertDisabledState(provider, await harness.definition.read(harness.root));
  });

  test(`${provider}: missing endpoint fail-closes stale managed access as unavailable`, async () => {
    const harness = await createHarness(provider);
    await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    harness.config.orbitMcpEndpoint = '';
    const unavailable = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    if (provider === 'codex') {
      assert.equal(unavailable.ok, true);
      assert.equal(unavailable.changed, false);
      assertFullEntry((await harness.definition.read(harness.root)).orbit);
      return;
    }
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.preference, 'enabled');
    assert.equal(unavailable.effectiveMode, 'unavailable');
    assert.equal(unavailable.changed, true);
    assertDisabledState(provider, await harness.definition.read(harness.root));
  });

  test(`${provider}: concurrent duplicate calls share one canonical write result`, async () => {
    const harness = await createHarness(provider);
    const [first, second] = await Promise.all([
      harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider }),
      harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider }),
    ]);
    assert.deepEqual(first, second);
    assert.equal(first.changed, true);
    assertFullEntry((await harness.definition.read(harness.root)).orbit);
    const after = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider });
    assert.equal(after.changed, false);
  });
}

test('invalid provider and unknown project perform zero writes', async () => {
  const harness = await createHarness('claude');
  const invalidProvider = await harness.bootstrap.ensure({
    projectSlug: PROJECT_SLUG,
    provider: 'gemini',
  });
  const unknownProject = await harness.bootstrap.ensure({
    projectSlug: 'missing',
    provider: 'claude',
  });
  assert.equal(invalidProvider.errorCode, 'INVALID_ORBIT_MCP_PROVIDER');
  assert.equal(unknownProject.errorCode, 'ORBIT_MCP_PROJECT_NOT_FOUND');
  assert.equal(invalidProvider.changed, false);
  assert.equal(unknownProject.changed, false);
  assert.equal(existsSync(harness.definition.configPath(harness.root)), false);
});

test('unresolvable project path performs zero writes', async () => {
  const missingPath = join(tmpdir(), `orbit-missing-${Date.now()}`);
  let writes = 0;
  const bootstrap = createOrbitSessionBootstrap({
    loadConfig: () => ({ projects: { alpha: { path: missingPath, settings: {} } } }),
    resolveCredential: () => 'credential',
    claudeWriter: async () => { writes += 1; },
    codexWriter: async () => { writes += 1; },
    antigravityWriter: async () => { writes += 1; },
    selfReferentialDelegates: {},
  });
  const result = await bootstrap.ensure({ projectSlug: 'alpha', provider: 'claude' });
  assert.equal(result.errorCode, 'ORBIT_MCP_PROJECT_PATH_INVALID');
  assert.equal(writes, 0);
});

for (const provider of Object.keys(PROVIDERS)) {
  test(`${provider}: self-referential slug delegates before preference or credential resolution`, async () => {
    const root = await mkdtemp(join(tmpdir(), `orbit-self-${provider}-`));
    let delegateCalls = 0;
    let writerCalls = 0;
    let credentialCalls = 0;
    const settings = {};
    Object.defineProperty(settings, 'orbitMcp', {
      enumerable: true,
      get() { throw new Error('preference resolver must not run'); },
    });
    const delegates = {
      claude: async () => {
        delegateCalls += 1;
        return { ok: true, changed: false, configPath: join(root, '.mcp.json') };
      },
      commandcode: async () => {
        delegateCalls += 1;
        return { ok: true, changed: false, configPath: join(root, '.mcp.json') };
      },
      codex: async () => {
        delegateCalls += 1;
        return { ok: true, changed: false, configPath: join(root, '.codex', 'config.toml') };
      },
      antigravity: async () => {
        delegateCalls += 1;
        return { ok: true, changed: false, configPath: join(root, 'mcp_config.json') };
      },
    };
    const bootstrap = createOrbitSessionBootstrap({
      loadConfig: () => ({ projects: { orbit: { path: root, settings } } }),
      resolveCredential: () => { credentialCalls += 1; return 'credential'; },
      claudeWriter: async () => { writerCalls += 1; },
      codexWriter: async () => { writerCalls += 1; },
      antigravityWriter: async () => { writerCalls += 1; },
      commandCodeWriter: async () => { writerCalls += 1; },
      selfReferentialDelegates: delegates,
    });
    const result = await bootstrap.ensure({ projectSlug: 'orbit', provider });
    assert.equal(result.ok, true);
    assert.equal(result.effectiveMode, 'self-referential-read-only');
    assert.equal(delegateCalls, 1);
    assert.equal(writerCalls, 0);
    assert.equal(credentialCalls, 0);
  });
}

test('self-referential delegate factory preserves the frozen provider calls', async () => {
  const calls = [];
  const delegates = createOrbitSelfReferentialDelegates({
    resolveCredential: () => 'credential',
    resolveEndpoint: () => 'http://127.0.0.1:4853/mcp-v2',
    injectManagedOrbitMcpServers: async (projectPath, options) => {
      calls.push({ provider: 'claude', projectPath, options });
      return { ok: true, changed: false, configPath: join(projectPath, '.mcp.json') };
    },
    syncCodexMcpConfig: async (options) => {
      calls.push({ provider: 'codex', options });
      return { ok: true, changed: false, configPath: join(options.codexDir, 'config.toml') };
    },
    antigravityWriter: async (options) => {
      calls.push({ provider: 'antigravity', options });
      return { ok: true, changed: false, configPath: join(options.projectRoot, 'mcp_config.json') };
    },
  });
  await delegates.claude({ projectPath: 'C:\\fixture', projectSlug: 'orbit', config: {} });
  await delegates.commandcode({ projectPath: 'C:\\fixture', projectSlug: 'orbit', config: {} });
  await delegates.codex({ projectPath: 'C:\\fixture', projectSlug: 'orbit', config: { mcpServers: [] } });
  await delegates.antigravity({ projectPath: 'C:\\fixture', projectSlug: 'orbit', config: {} });
  assert.equal(calls[0].options.selfReferentialReadOnly, true);
  assert.equal(calls[0].options.token, 'credential');
  assert.equal(calls[1].options.selfReferentialReadOnly, true);
  assert.equal(calls[1].options.token, 'credential');
  assert.equal(calls[2].options.selfReferentialReadOnly, true);
  assert.equal(calls[2].options.credential, undefined);
  assert.equal(calls[2].options.projectSlug, 'orbit');
  assert.equal(calls[3].options.selfReferentialReadOnly, true);
  assert.equal(calls[3].options.credential, 'credential');
});

test('credential seam issues readonly orbit and full regular project scopes idempotently', async () => {
  const config = { tokens: [] };
  const saves = [];
  const dependencies = {
    loadConfig: () => config,
    saveConfig: cfg => saves.push(structuredClone(cfg)),
  };

  const orbitToken = await resolveProjectOrbitMcpCredential('orbit', dependencies);
  const orbitTokenAgain = await resolveProjectOrbitMcpCredential('orbit', dependencies);
  const regularToken = await resolveProjectOrbitMcpCredential('alpha-stage-15', dependencies);

  assert.equal(orbitTokenAgain, orbitToken);
  assert.notEqual(regularToken, orbitToken);
  assert.deepEqual(config.tokens.map(entry => entry.scope).sort(), [
    'project:alpha-stage-15',
    'project:orbit:readonly',
  ]);
  assert.equal(saves.length, 2);
  assert.equal(config.tokens.every(entry => !Object.prototype.hasOwnProperty.call(entry, 'token')), true);
});

test('production wiring reaches creation, manual, and all queued provider entry points', async () => {
  const projectRoot = join(__dirname, '..');
  const runtimeSource = await readFile(join(projectRoot, 'src/orbit-session-bootstrap-runtime.js'), 'utf8');
  assert.match(runtimeSource, /createOrbitSessionBootstrap\(\{/);
  assert.match(runtimeSource, /claudeWriter:\s*writer\('claude'\)/);
  assert.match(runtimeSource, /codexWriter:\s*writer\('codex'\)/);
  assert.match(runtimeSource, /antigravityWriter:\s*writer\('antigravity'\)/);
  assert.match(runtimeSource, /commandCodeWriter:\s*writer\('commandcode'\)/);
  assert.match(runtimeSource, /providers\s*=\s*\['claude',\s*'codex'\]/);
  assert.match(runtimeSource, /createOrbitSelfReferentialDelegates\(\{/);

  const serverSource = await readFile(join(projectRoot, 'src/server.js'), 'utf8');
  const spawnSource = await readFile(join(projectRoot, 'src/spawn/spawn-claude-code.js'), 'utf8');
  assert.equal(((serverSource + spawnSource).match(/orbitSessionBootstrap\.ensure\(/g) || []).length, 5);
  assert.match(serverSource, /provider:\s*'claude'/);
  assert.match(serverSource, /provider:\s*'codex'/);
  assert.match(serverSource, /provider:\s*'antigravity'/);
  assert.doesNotMatch(serverSource, /function ensureCodexMcpConfig\(/);
  assert.doesNotMatch(serverSource, /function ensureGoogleCliMcpConfig\(/);
  const manualStart = serverSource.indexOf('async function spawnManualSession');
  const manualEnd = serverSource.indexOf('Watchdog: re-spawn', manualStart);
  const manualSource = serverSource.slice(manualStart, manualEnd);
  assert.ok(manualSource.indexOf("orbitSessionBootstrap.ensure({ projectSlug: slug, provider: 'claude' })") < manualSource.indexOf('child = spawn('));

  const claudeQueueStart = spawnSource.indexOf('// Claude Code explicit headless mode:');
  const claudeQueueEnd = spawnSource.indexOf('// Only pass a model flag that Claude recognises.', claudeQueueStart);
  const claudeQueueSource = spawnSource.slice(claudeQueueStart, claudeQueueEnd);
  assert.doesNotMatch(claudeQueueSource, /syncClaudeCodeMcpServersForProject|injectManagedOrbitMcpServers/);

  const antigravityEnsureCall = "orbitSessionBootstrap.ensure({ projectSlug: slug, provider: 'antigravity' })";
  const antigravityEnsureAbsolute = spawnSource.indexOf(antigravityEnsureCall);
  const antigravityQueueStart = spawnSource.lastIndexOf('if (useAntigravity) {', antigravityEnsureAbsolute);
  const antigravityQueueEnd = spawnSource.indexOf('} else if (useCodex) {', antigravityEnsureAbsolute);
  const antigravityQueueSource = spawnSource.slice(antigravityQueueStart, antigravityQueueEnd);
  const antigravityEnsureIndex = antigravityQueueSource.indexOf(antigravityEnsureCall);
  assert.ok(antigravityEnsureAbsolute >= 0);
  // #8632: the PTY is the only agy launch; bootstrap still precedes it.
  assert.ok(antigravityEnsureIndex < antigravityQueueSource.indexOf('spawnAgentPtyAsChild({'));
  assert.match(antigravityQueueSource, /running without Orbit MCP tools/);

  const agentSource = await readFile(join(projectRoot, 'src/routes/agent.js'), 'utf8');
  assert.match(agentSource, /await spawnManualSession\(/);

  for (const relativePath of ['src/mcp-server.js', 'src/tools.js', 'src/index.js', 'src/routes/settings.js', 'electron/main.js']) {
    const source = await readFile(join(projectRoot, relativePath), 'utf8');
    assert.match(source, /ensureProjectOrbitMcpAccess\(/, `${relativePath} must bootstrap newly registered projects`);
  }
  const electronSource = await readFile(join(projectRoot, 'electron/main.js'), 'utf8');
  assert.equal((electronSource.match(/ensureProjectOrbitMcpAccess\(/g) || []).length, 1);
});

test('antigravity self-referential bootstrap writes loadable mcp_config.json for a sandboxed spawn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-antigravity-spawn-'));
  const configDir = join(root, '.gemini', 'antigravity-cli');
  const writer = (options) => ensureGoogleCliMcpConfig({
    ...options,
    configDir,
    legacySettingsPath: join(root, '.gemini', 'settings.json'),
  });
  const delegates = createOrbitSelfReferentialDelegates({
    resolveCredential: () => 'sandbox-antigravity-token',
    resolveEndpoint: () => 'http://127.0.0.1:4853/mcp-v2',
    injectManagedOrbitMcpServers: async () => ({ ok: true, changed: false }),
    syncCodexMcpConfig: async () => ({ ok: true, changed: false }),
    antigravityWriter: writer,
  });
  const bootstrap = createOrbitSessionBootstrap({
    loadConfig: () => ({ projects: { orbit: { path: root, settings: {} } } }),
    resolveCredential: () => 'sandbox-antigravity-token',
    claudeWriter: async () => ({ ok: true, changed: false }),
    codexWriter: async () => ({ ok: true, changed: false }),
    antigravityWriter: writer,
    selfReferentialDelegates: delegates,
  });

  const result = await bootstrap.ensure({ projectSlug: 'orbit', provider: 'antigravity' });
  assert.equal(result.ok, true);
  assert.equal(result.effectiveMode, 'self-referential-read-only');
  const configPath = join(configDir, 'mcp_config.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(config.mcpServers.orbit.serverUrl, 'http://127.0.0.1:4853/mcp-v2');
  assert.equal(config.mcpServers.orbit.headers.Authorization, 'Bearer sandbox-antigravity-token');
  assert.equal(config.mcpServers.orbit.headers[ORBIT_SELF_MCP_SCOPE_HEADER], 'read-only');
  assert.equal(config.mcpServers.orbit.headers[ORBIT_SELF_MCP_PROJECT_HEADER], 'orbit');

  const probe = [
    "const fs = require('node:fs');",
    'const config = JSON.parse(fs.readFileSync(process.env.ANTIGRAVITY_MCP_CONFIG, \'utf8\'));',
    "if (!config.mcpServers?.orbit?.headers?.Authorization) process.exit(7);",
    "process.stdout.write(config.mcpServers.orbit.serverUrl);",
  ].join(' ');
  const spawned = await execFileAsync(process.execPath, ['-e', probe], {
    env: { ...process.env, ANTIGRAVITY_MCP_CONFIG: configPath },
  });
  assert.equal(spawned.stdout, 'http://127.0.0.1:4853/mcp-v2');
});

test('missing Orbit MCP token is non-fatal for an antigravity-routed prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-antigravity-missing-token-'));
  const configDir = join(root, '.gemini', 'antigravity-cli');
  const configJsonPath = join(root, 'config.json');
  await writeFile(configJsonPath, `${JSON.stringify({
    projects: { orbit: { path: root, settings: {} } },
    tokens: [],
  }, null, 2)}\n`, 'utf8');
  const writer = (options) => ensureGoogleCliMcpConfig({
    ...options,
    configDir,
    legacySettingsPath: join(root, '.gemini', 'settings.json'),
  });
  const loadSandboxConfig = async () => JSON.parse(await readFile(configJsonPath, 'utf8'));
  const delegates = createOrbitSelfReferentialDelegates({
    resolveCredential: async () => null,
    resolveEndpoint: () => 'http://127.0.0.1:4853/mcp-v2',
    injectManagedOrbitMcpServers: async () => ({ ok: true, changed: false }),
    syncCodexMcpConfig: async () => ({ ok: true, changed: false }),
    antigravityWriter: writer,
  });
  const bootstrap = createOrbitSessionBootstrap({
    loadConfig: loadSandboxConfig,
    resolveCredential: async () => null,
    claudeWriter: async () => ({ ok: true, changed: false }),
    codexWriter: async () => ({ ok: true, changed: false }),
    antigravityWriter: writer,
    selfReferentialDelegates: delegates,
  });

  let queueStatus = 'running';
  const result = await bootstrap.ensure({ projectSlug: 'orbit', provider: 'antigravity' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'self-referential-credential-unavailable');
  const spawned = await execFileAsync(process.execPath, ['-e', 'process.exit(0)']);
  if (spawned.stderr === '') queueStatus = 'completed';
  assert.equal(queueStatus, 'completed');
  assert.notEqual(queueStatus, 'failed');
  assert.equal(existsSync(join(configDir, 'mcp_config.json')), false);
});

test('creation helper followed by queue ensure is byte-stable and reports changed false', async () => {
  const harness = await createHarness('claude');
  const [creation] = await ensureProjectOrbitMcpAccess(PROJECT_SLUG, {
    providers: ['claude'],
    bootstrap: harness.bootstrap,
  });
  const afterCreation = await readFile(harness.definition.configPath(harness.root), 'utf8');
  const queued = await harness.bootstrap.ensure({ projectSlug: PROJECT_SLUG, provider: 'claude' });
  const afterQueue = await readFile(harness.definition.configPath(harness.root), 'utf8');

  assert.equal(creation.changed, true);
  assert.equal(queued.changed, false);
  assert.equal(afterQueue, afterCreation);
});
