import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { ensureGoogleCliMcpConfig } from '../src/antigravity-mcp-config.js';
import { getLocalMcpAutoConfigStatus } from '../src/local-mcp-auto-config.js';

const moduleSource = readFileSync(new URL('../src/modules/mcp-tokens.js', import.meta.url), 'utf8');
const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const preloadSource = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function render(status) {
  const context = {
    clearInterval() {},
    console: { debug() {} },
    document: { getElementById() { return null; } },
    esc: escapeHtml,
    setInterval() { return 1; },
    window: { orbit: { sivants: {} } },
  };
  vm.runInNewContext(moduleSource, context, { filename: 'mcp-tokens.js' });
  context._mcpAccountState.status = status;
  return context.renderMcpConnectionsSection();
}

test('MCP health card shows a rejected hand-authored CLI credential with an actionable remedy', () => {
  const html = render({
    node_mcp_reachable: true,
    this_node_connected: true,
    active_sessions: 1,
    local_mcp: {
      clients: {
        claude: { state: 'rejected' },
      },
      alerts: [{
        label: 'Claude Code',
        entry_name: 'claude_ai_orbit',
        config_hint: '~/.claude/settings.json',
        conflict_reason: 'managed-marker-entry-mismatch',
        probe: { status: 401, ok: false },
      }],
    },
  });

  assert.match(html, /CLI MCP connection needs attention/);
  assert.match(html, /Claude Code/);
  assert.match(html, /hand-authored or was changed outside Orbit/);
  assert.match(html, /credential probe was rejected \(HTTP 401\)/);
  assert.match(html, /Remove the <code>claude_ai_orbit<\/code> entry from <code>~\/\.claude\/settings\.json<\/code>/);
  assert.match(html, /next Orbit sync will write a managed entry/);
  assert.doesNotMatch(html, /managed-marker-entry-mismatch/);
});

test('MCP health card stays quiet for a working hand-authored CLI credential', () => {
  const html = render({
    node_mcp_reachable: true,
    this_node_connected: true,
    active_sessions: 1,
    local_mcp: {
      clients: {
        claude: { state: 'working' },
      },
      alerts: [],
    },
  });

  assert.doesNotMatch(html, /CLI MCP connection needs attention/);
  assert.match(html, /Connected · 1 active session/);
});

test('Electron status plumbing carries local CLI health into the existing MCP health surface', () => {
  assert.match(mainSource, /getLocalMcpAutoConfigStatus/);
  assert.match(mainSource, /local_mcp:\s*localMcp/);
  assert.match(mainSource, /sivants:localMcpStatus/);
  assert.match(preloadSource, /onLocalMcpStatus/);
  assert.match(preloadSource, /sivants:localMcpStatus/);
});

test('Antigravity conflict uses the same rejected-credential health path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-antigravity-status-7421-'));
  const configDir = join(root, '.gemini', 'antigravity-cli');
  await mkdir(configDir, { recursive: true });
  const configPath = join(configDir, 'mcp_config.json');
  const before = `${JSON.stringify({
    mcpServers: {
      orbit: {
        serverUrl: 'https://antigravity-user.example/mcp-v2',
        headers: { Authorization: 'Bearer tok_antigravityrejected9999' },
      },
    },
  }, null, 2)}\n`;
  await writeFile(configPath, before, 'utf8');

  try {
    const result = await ensureGoogleCliMcpConfig({
      mode: 'enabled',
      endpoint: 'https://managed.orbit.sivants.com/mcp-v2',
      credential: 'tok_orbitfreshcredential9999',
      projectSlug: 'orbit',
      configDir,
      fetchImpl: async () => ({ status: 401, ok: false }),
    });
    assert.equal(result.conflict, true);
    assert.deepEqual(result.probe, { status: 401, ok: false });
    assert.equal(getLocalMcpAutoConfigStatus().alerts[0].label, 'Antigravity CLI');
    assert.equal(await readFile(configPath, 'utf8'), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
