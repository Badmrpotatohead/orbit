// #8617 — `orbit connect --dry-run` and the start command's port resolution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { planLocalMcpAutoConfig } from '../src/local-mcp-auto-config.js';
import { formatConnectPlan, runConnect } from '../src/connect-command.js';
import { resolveStartPort } from '../src/orbit-port.js';

function scratchHome() {
  return mkdtempSync(join(tmpdir(), 'orbit-8617-'));
}

test('dry run plans adds for a fresh home and writes nothing', async () => {
  const home = scratchHome();
  try {
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'mcp_config.json'), '{}');
    const out = await runConnect({ dryRun: true, port: 4911, syncOptions: { homedir: home, loadConfig: () => ({}) } });
    assert.equal(out.ok, true);
    assert.equal(out.result.plan.claude.action, 'add');
    assert.equal(out.result.plan.codex.action, 'add');
    assert.equal(out.result.plan.gemini.action, 'add');
    assert.match(out.lines.join('\n'), /127\.0\.0\.1:4911\/mcp-v2/);
    assert.doesNotMatch(out.lines.join('\n'), /tok_|Bearer/);
    assert.equal(existsSync(join(home, '.claude')), false);
    assert.equal(existsSync(join(home, '.codex')), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('dry run reports a user-authored orbit entry as a conflict and skips a missing Gemini', async () => {
  const home = scratchHome();
  try {
    mkdirSync(join(home, '.claude'), { recursive: true });
    const settings = { mcpServers: { claude_ai_orbit: { type: 'url', url: 'https://example.test/mine' }, other: { type: 'url', url: 'https://other.test' } } };
    const before = JSON.stringify(settings);
    writeFileSync(join(home, '.claude', 'settings.json'), before);
    const planned = await planLocalMcpAutoConfig({ homedir: home, loadConfig: () => ({}), orbitPort: 4912 });
    assert.equal(planned.plan.claude.action, 'conflict');
    assert.equal(planned.plan.gemini.action, 'skip');
    assert.equal(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'), before);
    assert.match(formatConnectPlan(planned).join('\n'), /leave your own "claude_ai_orbit" entry untouched/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('start port: --port, then ORBIT_PORT, then saved settings, then default', () => {
  const env = { ORBIT_PORT: '5001' };
  assert.deepEqual(resolveStartPort({ portOption: '5002', env, config: { port: 5003 } }), { port: 5002, source: 'the --port option' });
  assert.equal(resolveStartPort({ env, config: { port: 5003 } }).port, 5001);
  assert.equal(resolveStartPort({ env: {}, config: { port: 5003 } }).port, 5003);
  assert.equal(resolveStartPort({ env: {}, config: { settings: { port: 5004 } } }).port, 5004);
  assert.equal(resolveStartPort({ env: {}, config: { port: 'junk' } }).port, 4853);
  assert.equal(resolveStartPort({ env: {} }).source, 'the default');
});
