import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { execFileSync } from '../src/managed-child-process.js';
import { createWindowsAgentPtyShellResolver, agentPtyTransportHealth, prepareLegacyAgentOptions } from '../src/agent-pty-shell.js';
import toml from '@iarna/toml';
import { queuedRuleDiscoveryArgs, buildCodexInteractiveArgs } from '../src/agent-cli-spawn.js';
import vm from 'node:vm';
import { prepareAgentPtyEncodedCommand, deleteAgentPromptTempFile } from '../src/server.js';
import { createNodeSyncStatusTracker } from '../src/node-sync-status.js';
import { launchCliWithPtyPolicy, markPtyUnavailableRow } from '../src/pty-launch-policy.js';

function fakeHost({ pwsh = false, legacy = true } = {}) {
  const state = { pwsh, legacy, calls: [], logs: [] };
  const resolver = createWindowsAgentPtyShellResolver({
    env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
    pathExists: path => path.endsWith('pwsh.exe') ? state.pwsh : state.legacy,
    log: line => state.logs.push(line),
    run: async (path) => {
      state.calls.push(path);
      if (path === 'where.exe') return { stdout: '' };
      if (path.endsWith('pwsh.exe') && state.pwsh) return { stdout: '7.3|Standard' };
      if (path.endsWith('powershell.exe') && state.legacy) return { stdout: '5.1.22621.0' };
      throw new Error('shell absent');
    },
  });
  return { state, resolver };
}

test('absent pwsh selects inbox 5.1 and a later install upgrades without restarting', async () => {
  const { state, resolver } = fakeHost();
  const legacy = await resolver();
  assert.equal(legacy.promptFileRequired, true);
  assert.equal(agentPtyTransportHealth(legacy).transport, 'windows-powershell-5.1-prompt-file');
  assert.match(state.logs[0], /using Windows PowerShell 5.1 prompt-file transport/);
  state.pwsh = true;
  const standard = await resolver();
  assert.equal(standard.standardArgPassing, true);
  assert.equal(standard.promptFileRequired, false);
  assert.equal(agentPtyTransportHealth(standard).transport, 'pwsh-standard');
});

test('a fully negative probe is not cached and gives an actionable reason', async () => {
  const { state, resolver } = fakeHost({ legacy: false });
  await assert.rejects(resolver(), /Neither PowerShell.*Install PowerShell 7\.3.*without a restart/);
  state.pwsh = true;
  assert.equal((await resolver()).standardArgPassing, true);
});

test('old or non-Standard pwsh uses the 5.1 fallback', async () => {
  for (const output of ['7.2|Standard', '7.3|Legacy', 'invalid']) {
    const resolver = createWindowsAgentPtyShellResolver({
      pathExists: () => true,
      run: async path => ({ stdout: path === 'where.exe' ? '' : path.endsWith('pwsh.exe') ? output : '5.1.0' }),
    });
    assert.equal((await resolver()).promptFileRequired, true);
  }
});

test('5.1 prompt-file pointer delivers UTF-8 bytes through a real native child', { skip: process.platform !== 'win32' }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "orbit 8331 café's "));
  let prepared;
  try {
    const prompt = '"quotes" \\path\\before\\"quote"\r\nnew line\n非ASCII café 🚀\n---\n';
    const stub = join(directory, 'agent.cjs');
    const received = join(directory, 'received.bin');
    const captured = join(directory, 'argv.json');
    // Simulate the agent following the pointer, without invoking a paid agent.
    writeFileSync(stub, `const fs = require('node:fs'); const [out, capture, flag, value, pointer] = process.argv.slice(2); const start = pointer.indexOf("path '") + 6; const end = pointer.indexOf("'. Read the file IN FULL", start); fs.copyFileSync(pointer.slice(start, end), out); fs.writeFileSync(capture, JSON.stringify({flag, value, pointer}));`);
    const node = execFileSync('where.exe', ['node.exe'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/)[0];
    const { resolver } = fakeHost();
    const shell = await resolver();
    const anchor = 'ORBIT_CODEX_RUN_ANCHOR:orbit:test:8331';
    const args = [stub, received, captured, '--model', 'café-model', prompt];
    prepared = prepareAgentPtyEncodedCommand({ command: node, args, cwd: directory,
      markerFile: join(directory, 'exit.marker'), forcePromptFile: shell.promptFileRequired,
      standardArgPassing: shell.standardArgPassing, oversizedPrompt: { content: prompt, argIndex: args.length - 1, anchor } });
    assert.deepEqual(readFileSync(prepared.generatedPromptFile), Buffer.from(prompt, 'utf8'));
    assert.doesNotMatch(prepared.launchArgs.at(-1), /["\r\n]/);
    assert.ok(prepared.launchArgs.at(-1).includes(anchor));
    const powershell = win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', prepared.encodedCommand],
      { cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.deepEqual(readFileSync(received), Buffer.from(prompt, 'utf8'));
    const actual = JSON.parse(readFileSync(captured, 'utf8'));
    assert.equal(actual.pointer, prepared.launchArgs.at(-1));
    assert.equal(actual.flag, '--model');
    assert.equal(actual.value, 'café-model');
  } finally {
    deleteAgentPromptTempFile(prepared?.generatedPromptFile);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('unsafe remaining arguments refuse with a reason and never enter paid headless', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-8331-unsafe-'));
  try {
    for (const unsafe of ['', 'has"quotes', 'slash\\"quote', 'line\nbreak', 'space slash\\']) {
      let marked;
      const result = await launchCliWithPtyPolicy({
        ptyRequested: true, ptyModule: {},
        spawnPty: () => prepareAgentPtyEncodedCommand({ command: 'node.exe', args: [unsafe, 'prompt'],
          cwd: directory, markerFile: join(directory, 'marker'), forcePromptFile: true,
          oversizedPrompt: { content: 'prompt', argIndex: 1 } }),
        spawnHeadless: () => assert.fail('must never fall back to paid headless'),
        onUnavailable: ({ reason }) => markPtyUnavailableRow({ rowId: 8331, runner: 'codex', diagnosticReason: reason,
          markLaunchNotAccepted: (...args) => { marked = args; } }),
      });
      assert.equal(result.stopped, true);
      assert.match(marked[1], /Orbit couldn't start the agent on this PC:.*cannot safely pass agent argument 1.*Install PowerShell 7\.3/);
      assert.equal(marked[2].retryable, false);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('pwsh Standard keeps small inline prompts unchanged', async () => {
  const { resolver } = fakeHost({ pwsh: true });
  const shell = await resolver();
  const args = ['--model', 'model', 'quoted "prompt"\\\n非ASCII'];
  const prepared = prepareAgentPtyEncodedCommand({ command: 'node.exe', args, cwd: process.cwd(), markerFile: 'marker',
    standardArgPassing: shell.standardArgPassing, forcePromptFile: shell.promptFileRequired,
    oversizedPrompt: { content: args.at(-1), argIndex: args.length - 1 } });
  assert.equal(prepared.launchArgs, args);
  assert.equal(prepared.generatedPromptFile, null);
  assert.match(prepared.shellCommand, /\$PSNativeCommandArgumentPassing = 'Standard'/);
});

test('default Claude JSON settings and Codex TOML overrides retain semantics on 5.1', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-8331-settings-'));
  const preparedRuns = [];
  try {
    const settings = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "C:\\path space\\hook.js"' }] }] } });
    const claude = prepareAgentPtyEncodedCommand({ command: 'claude.exe',
      args: ['--permission-mode', 'bypassPermissions', ...queuedRuleDiscoveryArgs('claude', directory), '--settings', settings, 'prompt'],
      cwd: directory, markerFile: 'marker', forcePromptFile: true, agentLabel: 'claude', oversizedPrompt: { content: 'prompt' } });
    preparedRuns.push(claude);
    assert.equal(claude.generatedArgumentFiles.length, 2);
    assert.equal(readFileSync(claude.launchArgs.at(-2), 'utf8'), settings);
    assert.doesNotMatch(claude.launchArgs.join('\n'), /"/);
    const codexArgs = [...buildCodexInteractiveArgs({ codexCwd: directory, authorityArgs: ['--yolo'] }),
      '-c', 'model_reasoning_effort="high"', '-c', 'mcp_servers.orbit={command="node",args=["C:\\\\path space\\\\mcp.js"],enabled=true}', 'prompt'];
    const codex = prepareAgentPtyEncodedCommand({ command: 'codex.exe', args: codexArgs,
      cwd: directory, markerFile: 'marker', forcePromptFile: true, agentLabel: 'codex', oversizedPrompt: { content: 'prompt' } });
    preparedRuns.push(codex);
    for (let i = 0; i < codexArgs.length - 1; i++) {
      if (codexArgs[i] === '-c') assert.deepEqual(toml.parse(codex.launchArgs[i + 1]), toml.parse(codexArgs[i + 1]));
    }
    assert.doesNotMatch(codex.launchArgs.join('\n'), /"/);
    const unsafe = ['-c', `name="can't rewrite"`];
    assert.deepEqual(prepareLegacyAgentOptions(unsafe, 'codex'), unsafe, 'unrepresentable values remain subject to strict refusal');
  } finally {
    for (const run of preparedRuns) {
      deleteAgentPromptTempFile(run.generatedPromptFile);
      run.generatedArgumentFiles.forEach(deleteAgentPromptTempFile);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('setup transport check renders escaped copy using existing themed primitives', () => {
  const source = readFileSync(new URL('../src/modules/setup-checklist-ui.js', import.meta.url), 'utf8');
  const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
  const context = vm.createContext({ esc: escape, window: {} });
  vm.runInContext(source, context);
  const html = vm.runInContext(`_setupChecklistState = {agentTransport: {available:false, message:'Install PowerShell <fix>'}}; _renderAgentTransportCheck()`, context);
  assert.match(html, /needs attention/);
  assert.match(html, /Install PowerShell &lt;fix>/);
  assert.match(html, /setup-power-desc/);
  assert.doesNotMatch(html, /style=/);
});

test('node sync skips files, missing directories, asar paths and non-checkouts before spawning Git', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-8331-sync-'));
  try {
    const archive = join(directory, 'app.asar');
    writeFileSync(archive, 'packaged app');
    const virtual = join(directory, 'virtual.asar');
    mkdirSync(virtual);
    for (const cwd of [archive, virtual, join(archive, 'src'), join(directory, 'missing'), directory]) {
      const tracker = createNodeSyncStatusTracker({ cwd, runGit: () => assert.fail(`Git spawned in ${cwd}`) });
      await tracker.refresh();
      await tracker.refresh();
      assert.equal(tracker.getStatus().state, 'not_running');
    }
    mkdirSync(join(directory, '.git'));
    let spawns = 0;
    const tracker = createNodeSyncStatusTracker({ cwd: directory, runGit: async (_args, cwd) => {
      assert.ok(existsSync(cwd)); spawns++; return { code: 1 };
    } });
    await tracker.refresh();
    assert.equal(spawns, 1);
    rmSync(directory, { recursive: true, force: true });
    await tracker.refresh();
    assert.equal(spawns, 1, 'removed cwd is never passed to git');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
