// Structural/protocol boundary checks, separate from mocked native modal flow.
// These checks do not certify physical human presence or OS-level automation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBootCdpState, captureMainBootCdpState, validateDevToolsDiagnostic, runDevToolsDiagnostic,
  setRemoteDebuggingPreference, clearRemoteDebuggingActivePort } from '../src/remote-debugging.js';
import { createNativeApprovalController } from '../electron/native-approval-confirmation.js';

// Complete asynchronous imports before registering tests. With force-exit,
// Electron-Node can finish early tests while a later top-level import yields.
const root = mkdtempSync(join(tmpdir(), 'orbit-cdp-refusal-'));
mkdirSync(join(root, 'config'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
writeFileSync(join(root, 'config', 'config.json'), JSON.stringify({ projectsRoot: root, projects: {}, settings: {}, devtools: { remoteDebugging: true } }));
const { mountMcpServer } = await import('../src/mcp-server.js');
const { executeMcpTool } = mountMcpServer({ app: { get() {}, post() {}, use() {}, delete() {} }, config: { projects: {}, settings: {} },
  pkg: { version: 'fixture' }, _qaRegistry: {}, activeCodeProcesses: new Map(),
  getRemoteMcpDevBypassStatus: () => ({ active: false }), getLocalNodeName: () => 'fixture' });
test.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows SQLite handles */ } });

test('boot CDP diagnostics are immutable and unknown boots are conservatively recorded as active', () => {
  const env = { ORBIT_BOOT_CDP_ACTIVE: '1', ORBIT_BOOT_CDP_PORT: '9333' };
  const boot = readBootCdpState(env);
  const config = { devtools: { remoteDebugging: true, remoteDebuggingPortActive: 9333 } };
  setRemoteDebuggingPreference(config, false); clearRemoteDebuggingActivePort(config);
  env.ORBIT_BOOT_CDP_ACTIVE = '0'; env.ORBIT_BOOT_CDP_PORT = '';
  assert.deepEqual(boot, { active: true, port: 9333 });
  assert.throws(() => { boot.active = false; }, TypeError);
  assert.equal(readBootCdpState({}).active, true);
  for (const switches of [['remote-debugging-port'], ['remote-debugging-pipe']]) {
    assert.equal(captureMainBootCdpState({ hasSwitch: key => switches.includes(key), getSwitchValue: () => '0' }).active, true);
  }
});

test('CDP-active/unknown boots reject renderer-supplied consent before authority access', () => {
  const frame = { url: 'http://127.0.0.1:4853/' }, contents = { isDestroyed: () => false, mainFrame: frame };
  const window = { isDestroyed: () => false, isVisible: () => true, isFocused: () => true, webContents: contents };
  for (const boot of [readBootCdpState({}), readBootCdpState({ ORBIT_BOOT_CDP_ACTIVE: '1' })]) {
    const controller = createNativeApprovalController({ getWindow: () => window, getOrigin: () => 'http://127.0.0.1:4853', bootCdpState: boot,
      createService: () => { assert.fail('must not reach service'); }, showMessageBox: () => { assert.fail('must not show dialog'); } });
    for (const payload of [{ action: 'approve', project: 'fixture', rowIds: [1] }, { action: 'enable-policy', project: 'fixture' },
      { action: 'revoke', project: 'fixture', receiptIds: ['fixture-receipt'], previewDigest: 'a'.repeat(64) }]) {
      assert.throws(() => controller.request({ sender: contents, senderFrame: frame }, { ...payload, response: 1 }), /identities/);
    }
  }
});

test('dom_query uses only DOM protocol reads even for script-shaped selector input', async () => {
  const calls = [], selector = 'x");window.orbit.approval.requestNative({}); //';
  const client = {
    Runtime: { evaluate: () => assert.fail('Runtime evaluation forbidden') },
    DOM: { getDocument: async options => { calls.push(['document', options]); return { root: { nodeId: 1 } }; },
      querySelector: async options => { calls.push(['query', options]); return { nodeId: 2 }; },
      getOuterHTML: async options => { calls.push(['html', options]); return { outerHTML: 'x'.repeat(20001) }; } },
  };
  const result = await runDevToolsDiagnostic(client, { action: 'dom_query', selector });
  assert.equal(calls[1][1].selector, selector); assert.equal(result.html.length, 20000); assert.equal(result.truncated, true);
  assert.deepEqual(calls.map(c => c[0]), ['document', 'query', 'html']);
});

test('console/network history never accesses renderer buffers, evaluates source, or interpolates count', async () => {
  const client = new Proxy({}, { get() { assert.fail('history diagnostics must not touch renderer protocol'); } });
  for (const action of ['console_logs', 'network_log']) {
    assert.deepEqual((await runDevToolsDiagnostic(client, { action, count: 20 })).entries, []);
    for (const count of ['1});attack()', NaN, Infinity, 0, 21, 1.5]) assert.throws(() => validateDevToolsDiagnostic({ action, count }), /integer/);
  }
  assert.throws(() => validateDevToolsDiagnostic({ action: 'screenshot', expression: 'attack()' }), /evaluation is disabled/);
});

test('screenshot is a viewport-only named Page protocol operation', async () => {
  const result = await runDevToolsDiagnostic({ Page: { captureScreenshot: async options => {
    assert.deepEqual(options, { format: 'png', captureBeyondViewport: false }); return { data: 'fixture' };
  } } }, { action: 'screenshot' });
  assert.equal(result.data, 'fixture');
});

test('real MCP dispatcher refuses evaluate/expression/count injection before any network connection', async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = () => { assert.fail('evaluation refusal must precede health check/connection'); };
  try {
    for (const args of [{ action: 'evaluate', expression: 'attack()' }, { action: 'dom_query', selector: 'body', expression: 'attack()' },
      { action: 'console_logs', count: '20});attack()' }, { action: 'Runtime.evaluate' }]) {
      const result = await executeMcpTool('orbit_devtools', args);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /disabled|integer|Unknown/);
    }
  } finally { globalThis.fetch = previous; }
});

test('static production wiring captures switches before server spawn and never clears boot authority on settings writes', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const mcp = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  assert.match(main, /await _remoteDebuggingBootstrap;\s*const _nativeApprovalBootCdpState/);
  assert.match(main, /process\.env\.ORBIT_SERVER_MODE\s*\? readBootCdpState\(\) : captureMainBootCdpState/);
  assert.match(main, /bootCdpState: _nativeApprovalBootCdpState/);
  assert.match(server, /const bootCdpState = readBootCdpState\(\)/);
  const dispatcher = mcp.slice(mcp.indexOf("if (name === 'orbit_devtools')"), mcp.indexOf('// ── Godot MCP proxy tools ──', mcp.indexOf("if (name === 'orbit_devtools')")));
  assert.ok(dispatcher.indexOf('validateDevToolsDiagnostic(args)') < dispatcher.indexOf("import('chrome-remote-interface')"));
  assert.doesNotMatch(dispatcher, /Runtime\.evaluate|Runtime\.callFunctionOn|expression:/);
});

test('physical Electron/CDP affirmative-result isolation harness', {
  skip: 'NOT-RUN: physical OS-dialog interaction requires a separate operator check; mocked dialogs and protocol checks do not certify physical human presence.',
}, () => {});
