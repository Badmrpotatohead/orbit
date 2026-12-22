import './helpers/codex-mcp-sandbox.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { formatConnectReport, runConnect } from '../src/connect-command.js';
import {
  CLAUDE_LOCAL_MCP_SERVER_NAME,
  isValidOrbitMcpToken,
  LOCAL_MCP_TOKEN_SCOPE,
} from '../src/local-mcp-auto-config.js';

const root = process.cwd();
const source = (path) => readFileSync(join(root, path), 'utf8');

test('sign-in has no invite code field, code screen or code plumbing (#8501)', () => {
  const dashboard = source('src/dashboard.html');
  const firstLaunch = dashboard.slice(0, dashboard.indexOf('Invite Codes (#1312)'));
  const setup = source('electron/setup.html');
  const main = source('electron/main.js');
  const preload = source('electron/preload.cjs');

  for (const [name, text] of [['dashboard first launch', firstLaunch], ['setup', setup], ['main', main], ['preload', preload]]) {
    assert.doesNotMatch(text, /invite[-_ ]?code|alpha[-_ ]?code|OrbitInviteCode/i, name);
  }
  assert.equal(existsSync(join(root, 'src/modules/invite-code-ui.js')), false);

  // The OAuth buttons are never held back, and sign-in sends no code.
  assert.match(firstLaunch, /function _updateFirstLaunchGuideLink\(path\) \{[\s\S]*?_setFirstLaunchOauthButtonsDisabled\(false\);\s*\}/);
  assert.match(firstLaunch, /choosePath\?\.\(path, \{ provider, termsVersion \}\)/);
  assert.match(main, /startOAuth\(\{ isFirstTime, provider, termsVersion \}\)/);
  // The Alpha Tester Guide link survives the field it used to sit in.
  assert.match(firstLaunch, /id="flo-invite-guide-link"/);
});

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'orbit-connect-8500-'));
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  return home;
}

test('orbit connect writes a loopback entry with a local token and no Sivants session', async () => {
  const home = await makeHome();
  // No tunnel, no account, no JWT anywhere: a never-signed-in install.
  const config = { port: 4853, tokens: [] };
  let probes = 0;
  const outcome = await runConnect({
    port: 4853,
    serverRunning: true,
    syncOptions: {
      loadConfig: () => config,
      saveConfig: (next) => { Object.assign(config, next); },
      homedir: home,
      fetchImpl: async () => { probes += 1; return { status: 200, ok: true }; },
    },
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.result.endpoint, 'http://127.0.0.1:4853/mcp-v2');
  assert.equal(config.tokens.length, 1);
  assert.equal(config.tokens[0].scope, LOCAL_MCP_TOKEN_SCOPE);
  assert.ok(probes >= 1, 'a running server is probed with the new token');

  const claude = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8'));
  const entry = claude.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME];
  assert.equal(entry.url, 'http://127.0.0.1:4853/mcp-v2');
  const token = entry.headers.Authorization.replace(/^Bearer\s+/i, '');
  assert.equal(isValidOrbitMcpToken(token), true);

  const printed = outcome.lines.join('\n');
  assert.match(printed, /Claude Code: connected/);
  assert.match(printed, /Codex: connected/);
  assert.match(printed, /Gemini: not found on this computer, skipped/);
  assert.equal(printed.includes(token), false, 'the token is never printed');
});

test('orbit connect still writes entries when Orbit is stopped, and says so', async () => {
  const home = await makeHome();
  const config = { port: 4853, tokens: [] };
  let probes = 0;
  const outcome = await runConnect({
    serverRunning: false,
    includeGemini: false,
    syncOptions: {
      loadConfig: () => config,
      saveConfig: (next) => { Object.assign(config, next); },
      homedir: home,
      fetchImpl: async () => { probes += 1; throw new Error('connection refused'); },
    },
  });
  assert.equal(outcome.ok, true);
  assert.equal(probes, 0, 'a stopped server is not probed');
  assert.equal(outcome.result.results.gemini, undefined);
  assert.match(outcome.lines.join('\n'), /Orbit is not running\. Start it/);
});

test('connect report explains a failure without a client list', () => {
  assert.deepEqual(
    formatConnectReport({ ok: false, reason: 'credential-unavailable', results: {} }),
    ['Orbit could not create a local access token. Run `orbit init` if this computer has no Orbit config yet.'],
  );
  const conflict = formatConnectReport({
    ok: false,
    reason: 'sync-complete',
    endpoint: 'http://127.0.0.1:4853/mcp-v2',
    results: { claude: { ok: false, changed: false, conflict: true, reason: 'user-authored' } },
  });
  assert.match(conflict.join('\n'), /Claude Code: left your own "orbit" entry untouched/);
});
