import './helpers/codex-mcp-sandbox.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import toml from '@iarna/toml';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

import {
  buildMemtraceAgentMcpEntry,
  CODEX_MEMTRACE_STARTUP_TIMEOUT_SEC,
  syncMemtraceAgentMcpConfigs,
} from '../src/memtrace-agent-config.js';
import { syncCodexMcpConfig as syncLegacyCodexMcpConfig } from '../src/codex-config-sync.js';
import { syncCodexMcpConfig } from '../src/codex-config.js';

const PACKAGED = 'C:\\Users\\operator\\AppData\\Roaming\\orbit\\memtrace-tools\\memtrace.exe';

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'orbit-memtrace-agent-'));
  const codexDir = join(home, '.codex');
  const claudeDir = join(home, '.claude');
  const geminiDir = join(home, '.gemini', 'antigravity-cli');
  await mkdir(codexDir, { recursive: true });
  await mkdir(claudeDir, { recursive: true });
  await mkdir(geminiDir, { recursive: true });
  await writeFile(join(codexDir, 'config.toml'), [
    'model = "gpt-test"',
    '',
    '[mcp_servers.memtrace]',
    'command = "memtrace"',
    'args = ["mcp"]',
    '',
    '[mcp_servers.keep_me]',
    'url = "https://example.invalid/mcp"',
    '',
  ].join('\n'));
  await writeFile(join(claudeDir, 'settings.json'), JSON.stringify({
    theme: 'dark',
    mcpServers: {
      memtrace: { command: 'memtrace', args: ['mcp'], env: {} },
      keep_me: { command: 'keep-me', args: [] },
    },
  }, null, 2));
  await writeFile(join(geminiDir, 'mcp_config.json'), JSON.stringify({
    mcpServers: { memtrace: { command: 'memtrace', args: ['mcp'], env: {} } },
  }, null, 2));
  return home;
}

test('named workspace agent entry pins the packaged owner and never enables foreign writes', () => {
  const entry = buildMemtraceAgentMcpEntry({
    command: PACKAGED,
    installationSource: 'orbit-local',
    workspaceMode: 'named',
    workspaceName: 'core',
    extraEnv: { MEMTRACE_ALLOW_FOREIGN_INSTALL_WRITES: '1', KEEP_ME: 'yes' },
  });
  assert.equal(entry.command, PACKAGED);
  assert.deepEqual(entry.args, ['mcp', '--workspace', 'core', '--attach-only']);
  assert.equal(entry.env.MEMTRACE_OWNER_ATTACH, '1');
  assert.equal(entry.env.MEMTRACE_MCP_ATTACH_ONLY, '1');
  assert.equal(entry.env.MEMTRACE_ALLOW_FOREIGN_INSTALL_WRITES, undefined);
  assert.equal(entry.env.KEEP_ME, 'yes');
});

test('global or path-resolved Memtrace is rejected', () => {
  assert.throws(() => buildMemtraceAgentMcpEntry({
    command: 'memtrace',
    installationSource: 'path',
    workspaceMode: 'named',
    workspaceName: 'core',
  }), /packaged installation/);
});

test('Codex and Claude legacy entries are replaced without disturbing other settings', async t => {
  const home = await fixture();
  t.after(() => rm(home, { recursive: true, force: true }));
  const first = await syncMemtraceAgentMcpConfigs({
    homedir: home,
    command: PACKAGED,
    installationSource: 'orbit-local',
    workspaceMode: 'named',
    workspaceName: 'core',
  });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);

  const codex = toml.parse(await readFile(join(home, '.codex', 'config.toml'), 'utf8'));
  assert.equal(codex.model, 'gpt-test');
  assert.equal(codex.mcp_servers.keep_me.url, 'https://example.invalid/mcp');
  assert.equal(codex.mcp_servers.memtrace.command, PACKAGED);
  assert.deepEqual(codex.mcp_servers.memtrace.args, ['mcp', '--workspace', 'core', '--attach-only']);
  assert.equal(codex.mcp_servers.memtrace.env.MEMTRACE_OWNER_ATTACH, '1');
  assert.equal(codex.mcp_servers.memtrace.env.MEMTRACE_MCP_ATTACH_ONLY, '1');
  assert.equal(codex.mcp_servers.memtrace.startup_timeout_sec, CODEX_MEMTRACE_STARTUP_TIMEOUT_SEC);

  const claude = JSON.parse(await readFile(join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claude.theme, 'dark');
  assert.equal(claude.mcpServers.keep_me.command, 'keep-me');
  assert.equal(claude.mcpServers.memtrace.command, PACKAGED);
  assert.deepEqual(claude.mcpServers.memtrace.args, ['mcp', '--workspace', 'core', '--attach-only']);
  assert.equal(claude.mcpServers.memtrace.env.MEMTRACE_OWNER_ATTACH, '1');
  assert.equal(claude.mcpServers.memtrace.env.MEMTRACE_MCP_ATTACH_ONLY, '1');
  assert.equal(claude.mcpServers.memtrace.startup_timeout_sec, undefined);

  const second = await syncMemtraceAgentMcpConfigs({
    homedir: home,
    command: PACKAGED,
    installationSource: 'orbit-local',
    workspaceMode: 'named',
    workspaceName: 'core',
  });
  assert.equal(second.ok, true);
  assert.equal(second.changed, false);
});

test('custom Memtrace entries remain untouched without an Orbit ownership marker', async t => {
  const home = await fixture();
  t.after(() => rm(home, { recursive: true, force: true }));
  const codexPath = join(home, '.codex', 'config.toml');
  await writeFile(codexPath, [
    '[mcp_servers.memtrace]',
    'command = "custom-memtrace-wrapper"',
    'args = ["serve"]',
    '',
  ].join('\n'));
  const result = await syncMemtraceAgentMcpConfigs({
    homedir: home,
    command: PACKAGED,
    installationSource: 'orbit-local',
    workspaceMode: 'named',
    workspaceName: 'core',
  });
  assert.equal(result.ok, false);
  assert.equal(result.results.codex.conflict, true);
  const codex = toml.parse(await readFile(codexPath, 'utf8'));
  assert.equal(codex.mcp_servers.memtrace.command, 'custom-memtrace-wrapper');
});

test('ordinary Codex MCP settings synchronization preserves the packaged Memtrace owner entry', async t => {
  const home = await fixture();
  t.after(() => rm(home, { recursive: true, force: true }));
  await syncMemtraceAgentMcpConfigs({
    homedir: home,
    command: PACKAGED,
    installationSource: 'orbit-local',
    workspaceMode: 'named',
    workspaceName: 'core',
  });
  await syncLegacyCodexMcpConfig({ codexDir: join(home, '.codex'), orbitPort: 4853 });
  await syncCodexMcpConfig({ codexDir: join(home, '.codex'), credential: 'test-orbit-token' });
  const codex = toml.parse(await readFile(join(home, '.codex', 'config.toml'), 'utf8'));
  assert.equal(codex.mcp_servers.memtrace.command, PACKAGED);
  assert.deepEqual(codex.mcp_servers.memtrace.args, ['mcp', '--workspace', 'core', '--attach-only']);
  assert.equal(codex.mcp_servers.memtrace.env.MEMTRACE_OWNER_ATTACH, '1');
  assert.equal(codex.mcp_servers.memtrace.startup_timeout_sec, CODEX_MEMTRACE_STARTUP_TIMEOUT_SEC);
});

test('Codex MCP settings cannot claim Orbit’s reserved Memtrace server name', async t => {
  const home = await fixture();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(syncCodexMcpConfig({
    codexDir: join(home, '.codex'),
    credential: 'test-orbit-token',
    mcpServers: [{ name: 'memtrace', type: 'stdio', command: 'custom', args: [] }],
  }), /memtrace.*managed by Orbit/);
});

test('disabled sync owner never writes agent configs across repeated lifecycle paths', async t => {
  const home = await fixture();
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = {
    codexConfigPath: join(home, '.codex', 'config.toml'),
    codexManagedPath: join(home, '.codex', 'orbit-memtrace-managed.json'),
    claudeConfigPath: join(home, '.claude', 'settings.json'),
    claudeManagedPath: join(home, '.claude', 'orbit-memtrace-managed.json'),
    geminiConfigPath: join(home, '.gemini', 'antigravity-cli', 'mcp_config.json'),
    geminiManagedPath: join(home, '.gemini', 'antigravity-cli', 'orbit-memtrace-managed.json'),
  };
  const configPaths = [paths.codexConfigPath, paths.claudeConfigPath, paths.geminiConfigPath];
  const before = await Promise.all(configPaths.map(path => readFile(path, 'utf8')));
  const writes = [];
  let privateEngineLaunches = 0;
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function _syncMemtraceAgentMcpConfig(');
  const end = source.indexOf('\nfunction _workspaceIdentityMessage', start);
  assert.ok(start >= 0 && end > start, 'sync owner must remain extractable for lifecycle testing');
  const context = {
    process: { execPath: 'electron-test' },
    _readMemtraceEnabledState: async () => false,
    _reconcilePendingDcgForDetectedAgents: async () => { throw new Error('disabled sync must not reconcile DCG'); },
    _resolveOrbitLocalMemtraceSpawnCommand: () => { privateEngineLaunches += 1; return null; },
    _getMemtraceWorkspaceArgs: async () => ({ workspaceMode: 'single', workspacePath: 'C:\\Sivants Projects' }),
    syncMemtraceAgentMcpConfigs,
    orbitStartupLog() {},
  };
  vm.createContext(context);
  vm.runInContext(`${source.slice(start, end)}; globalThis.syncOwner = _syncMemtraceAgentMcpConfig;`, context);
  const syncAgentMcpConfigs = options => syncMemtraceAgentMcpConfigs({
    ...options,
    homedir: home,
    paths,
    writeTextAtomicImpl: async (path, body) => {
      writes.push(path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body, 'utf8');
    },
  });
  const disabledOptions = {
    readMemtraceEnabledState: async () => false,
    reconcilePendingDcgForDetectedAgents: context._reconcilePendingDcgForDetectedAgents,
    resolveOrbitLocalMemtraceSpawnCommand: context._resolveOrbitLocalMemtraceSpawnCommand,
    getMemtraceWorkspaceArgs: context._getMemtraceWorkspaceArgs,
    syncAgentMcpConfigs,
    logger() {},
  };
  const disabledReasons = ['post-install', 'post-auth', 'daemon-start'];
  const disabled = await Promise.all(Array.from({ length: 4 }, () => Promise.all(
    disabledReasons.map(reason => context.syncOwner(reason, disabledOptions)),
  )));
  for (const result of disabled.flat()) {
    assert.equal(JSON.stringify(result), JSON.stringify({ ok: true, changed: false, reason: 'memtrace-disabled' }));
  }
  assert.deepEqual(writes, []);
  assert.equal(privateEngineLaunches, 0);
  assert.deepEqual(await Promise.all(configPaths.map(path => readFile(path, 'utf8'))), before);

  const enabledOptions = {
    ...disabledOptions,
    readMemtraceEnabledState: async () => true,
    reconcilePendingDcgForDetectedAgents: async () => ({ requested: false, pending: false }),
    resolveOrbitLocalMemtraceSpawnCommand: () => ({ command: PACKAGED, args: [], source: 'orbit-local' }),
  };
  const enabled = await context.syncOwner('post-auth', enabledOptions);
  assert.equal(enabled.ok, true);
  assert.equal(enabled.changed, true);
  assert.deepEqual(new Set(writes.filter(path => configPaths.includes(path))), new Set(configPaths));
  const enabledContents = await Promise.all(configPaths.map(path => readFile(path, 'utf8')));
  const repeatedEnabled = await context.syncOwner('daemon-start', enabledOptions);
  assert.equal(repeatedEnabled.changed, false);
  assert.deepEqual(await Promise.all(configPaths.map(path => readFile(path, 'utf8'))), enabledContents);
  const enabledCodex = toml.parse(enabledContents[0]);
  const enabledClaude = JSON.parse(enabledContents[1]);
  const enabledGemini = JSON.parse(enabledContents[2]);
  assert.equal(Object.keys(enabledCodex.mcp_servers).filter(name => name === 'memtrace').length, 1);
  assert.equal(Object.keys(enabledClaude.mcpServers).filter(name => name === 'memtrace').length, 1);
  assert.equal(Object.keys(enabledGemini.mcpServers).filter(name => name === 'memtrace').length, 1);
  assert.deepEqual(enabledCodex.mcp_servers.memtrace.args.slice(-1), ['--attach-only']);
  assert.deepEqual(enabledClaude.mcpServers.memtrace.args.slice(-1), ['--attach-only']);
  assert.deepEqual(enabledGemini.mcpServers.memtrace.args.slice(-1), ['--attach-only']);

  const writesBeforeFinalDisabled = writes.length;
  const finalDisabled = await Promise.all(disabledReasons.map(reason => context.syncOwner(reason, disabledOptions)));
  assert.equal(JSON.stringify(finalDisabled), JSON.stringify(disabledReasons.map(() => ({ ok: true, changed: false, reason: 'memtrace-disabled' }))));
  assert.equal(writes.length, writesBeforeFinalDisabled);
  assert.deepEqual(await Promise.all(configPaths.map(path => readFile(path, 'utf8'))), enabledContents);
});

test('plain memtrace entries with extra flags are user-authored conflicts while exact legacy entries migrate', async t => {
  const home = await fixture();
  t.after(() => rm(home, { recursive: true, force: true }));
  const codexPath = join(home, '.codex', 'config.toml');
  const userAuthored = [
    '[mcp_servers.memtrace]',
    'command = "memtrace"',
    'args = ["mcp", "--attach-only"]',
    '',
  ].join('\n');
  await writeFile(codexPath, userAuthored);
  const conflict = await syncMemtraceAgentMcpConfigs({
    homedir: home, command: PACKAGED, installationSource: 'orbit-local', workspacePath: 'C:\\Sivants Projects',
  });
  assert.equal(conflict.results.codex.conflict, true);
  assert.equal(await readFile(codexPath, 'utf8'), userAuthored);

  await writeFile(codexPath, userAuthored.replace(', "--attach-only"', ''));
  const migrated = await syncMemtraceAgentMcpConfigs({
    homedir: home, command: PACKAGED, installationSource: 'orbit-local', workspacePath: 'C:\\Sivants Projects',
  });
  assert.equal(migrated.results.codex.changed, true);
  const codex = toml.parse(await readFile(codexPath, 'utf8'));
  assert.deepEqual(codex.mcp_servers.memtrace.args, ['mcp', '--workspace', 'C:\\Sivants Projects', '--attach-only']);
});
