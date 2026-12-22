import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  COMMAND_CODE_PROVIDER_ID,
  defaultHarnessForProvider,
  getCodingRunnerDefinition,
} from '../src/coding-runner-registry.js';
import { buildCommandCodeArgs } from '../src/agent-cli-spawn.js';
import { commandCodeAuthority, PERMISSION_POSTURES } from '../src/harness-permissions.js';
import { detectCommandCodeCli } from '../src/native-harness-runners.js';
import { commandCodeModels, parseCommandCodeModelList } from '../src/agent-sessions/runner-model-catalog.js';
import { writeClaudeProjectMcpConfig } from '../src/claude-project-mcp-config.js';

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settingsRoute = await readFile(new URL('../src/routes/settings.js', import.meta.url), 'utf8');
const spawnSource = await readFile(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
const discoverySource = await readFile(new URL('../src/cli-discovery.js', import.meta.url), 'utf8');

test('#7809 — Command Code is a first-class runner and never aliases the Windows shell', () => {
  const definition = getCodingRunnerDefinition(COMMAND_CODE_PROVIDER_ID);
  assert.equal(definition.label, 'Command Code');
  assert.deepEqual(definition.providers, ['commandcode']);
  assert.deepEqual(definition.executableNames, ['commandcode', 'command-code']);
  assert.equal(definition.executableNames.includes('cmd'), false);
  assert.equal(defaultHarnessForProvider('commandcode'), 'commandcode');
  assert.deepEqual(definition.capabilities, {
    queuedHeadless: true, pty: true, shell: true, mcp: true, worktrees: true, streaming: true,
  });
});

test('#7809 — Command Code arguments preserve authority and prompt boundaries for PTY and headless runs', () => {
  const authority = commandCodeAuthority({ posture: PERMISSION_POSTURES.FULL_ACCESS, boundary: 'workspace-only' });
  assert.deepEqual(authority.args, ['--yolo']);
  assert.equal(authority.invocationMode, 'headless-print');

  const headless = buildCommandCodeArgs({
    prefixArgs: ['cli-entry.mjs'], authorityArgs: authority.args,
    model: 'openai/gpt-5.4', effort: 'high', prompt: 'make it so',
  });
  assert.deepEqual(headless.slice(0, 2), ['cli-entry.mjs', '--trust']);
  assert.ok(headless.includes('--print'));
  assert.ok(headless.includes('--tools-all'));
  assert.deepEqual(headless.slice(-2), ['high', 'make it so']);

  const interactive = buildCommandCodeArgs({ authorityArgs: ['--yolo'], model: 'claude-sonnet-5', prompt: 'inspect', interactive: true });
  assert.equal(interactive.includes('--print'), false);
  assert.equal(interactive.at(-1), 'inspect');
});

test('#7809 — live-list parser keeps model ids and rejects CLI help/footer lines', () => {
  const stdout = [
    '\u001b[32mOpenAI\u001b[0m',
    'openai/gpt-5.4     GPT 5.4',
    'gpt-6-astra        Astra',
    '',
    'Pass the full id, or just the short name after the last "/":',
    'cmdc --model gpt-5.4',
    'Docs:  https://commandcode.ai/docs/reference/cli/models',
  ].join('\n');
  const models = parseCommandCodeModelList(stdout);
  assert.deepEqual(models.map(model => model.id), ['openai/gpt-5.4', 'gpt-6-astra']);
  assert.equal(models.every(model => model.maker === 'OpenAI' && model.provider === 'commandcode'), true);
  assert.equal(commandCodeModels({ stdout }).source, 'commandcode-list-models');
});

test('#7809 — command-code alias discovery unwraps an npm shim without invoking cmd.exe', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-command-code-'));
  try {
    const entry = join(root, 'node_modules', 'command-code', 'dist', 'index.mjs');
    const shim = join(root, 'command-code.cmd');
    await mkdir(join(root, 'node_modules', 'command-code', 'dist'), { recursive: true });
    await writeFile(entry, '', 'utf8');
    await writeFile(shim, '@ECHO off\n"node" "%~dp0\\node_modules\\command-code\\dist\\index.mjs" %*\n', 'utf8');
    const calls = [];
    const detection = detectCommandCodeCli({
      configuredPath: shim,
      env: { PATH: '' },
      platform: 'win32',
      spawnSyncImpl(command, args) {
        calls.push({ command, args });
        return { status: 0, stdout: '1.58.0\n', stderr: '' };
      },
    });
    assert.equal(detection.cliDetected, true);
    assert.equal(detection.command, process.execPath);
    assert.equal(detection.commandArgs[0], entry);
    assert.deepEqual(calls[0].args, [entry, '--version']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('#7809 — Command Code project MCP config carries the HTTP transport and read-only self headers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-command-code-mcp-'));
  try {
    const result = await writeClaudeProjectMcpConfig({
      projectRoot: root,
      projectSlug: 'orbit',
      mode: 'enabled',
      endpoint: 'http://127.0.0.1:4853/mcp-v2',
      credential: 'command-code-test-token',
      includeProjectHeader: false,
      selfReferentialReadOnly: true,
    });
    assert.equal(result.ok, true);
    const config = JSON.parse(await readFile(join(root, '.mcp.json'), 'utf8'));
    assert.equal(config.mcpServers.orbit.type, 'http');
    assert.equal(config.mcpServers.orbit.transport, 'http');
    assert.equal(config.mcpServers.orbit.enabled, true);
    assert.equal(config.mcpServers.orbit.headers['X-Orbit-Agent-MCP-Scope'], 'read-only');
    assert.equal(config.mcpServers.orbit.headers['X-Orbit-Agent-Project'], 'orbit');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('#7809 — Settings, spawn, MCP, and Usage surfaces retain the Command Code contracts', () => {
  assert.match(settingsRoute, /\/api\/settings\/command-code-models/);
  assert.match(settingsRoute, /discoverCli\('commandcodeModels'\)/);
  assert.match(discoverySource, /commandcodeModels:[\s\S]*?'command-code\.exe', 'command-code\.cmd'/);
  assert.match(dashboard, /Command Code — fixed/);
  assert.match(dashboard, /usage not reported/);
  assert.match(dashboard, /id: 'commandCode', name: 'Command Code'/);
  assert.match(spawnSource, /provider: 'commandcode'/);
  assert.match(spawnSource, /buildCommandCodeArgs/);
  assert.match(spawnSource, /resolvedCommandCodePrefixArgs/);
});
