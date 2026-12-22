import './helpers/codex-mcp-sandbox.mjs';
import { resolveOrbitPort } from '../src/orbit-port.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import toml from '@iarna/toml';

import {
  BROKEN_ORBIT_AUTO_MCP_URL,
  CLAUDE_LOCAL_MCP_SERVER_NAME,
  getLocalMcpAutoConfigStatus,
  isJwtShapedToken,
  isValidOrbitMcpToken,
  LOCAL_MCP_TOKEN_SCOPE,
  MCP_TOKEN_NEAR_EXPIRY_SKEW_MS,
  probeOrbitMcpBearer,
  resolveLocalMcpCredential,
  syncLocalMcpAutoConfig,
  writeClaudeLocalMcpConfig,
  writeCodexLocalMcpConfig,
  writeGeminiLocalMcpConfig,
} from '../src/local-mcp-auto-config.js';
import { inspectMcpTokenForWrite } from '../src/mcp-token-validation.js';

const TOK = 'tok_localmcpauthtest9999';
const JWT = 'aaa.bbb.ccc';

function jwtWithExp(expSeconds) {
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url');
  return `aaa.${payload}.ccc`;
}

function sampleJwtEntry(extra = {}) {
  return {
    type: 'url',
    url: BROKEN_ORBIT_AUTO_MCP_URL,
    headers: { Authorization: `Bearer ${JWT}` },
    ...extra,
  };
}

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'orbit-local-mcp-6504-'));
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  return {
    home,
    claude: join(home, '.claude.json'),
    claudeManaged: join(home, '.claude', 'orbit-local-mcp-managed.json'),
    codex: join(home, '.codex', 'config.toml'),
    codexManaged: join(home, '.codex', 'orbit-local-mcp-managed.json'),
    gemini: join(home, '.gemini', 'antigravity-cli', 'mcp_config.json'),
    geminiManaged: join(home, '.gemini', 'antigravity-cli', 'orbit-local-mcp-managed.json'),
  };
}

function assertNoSecrets(text, secrets) {
  const body = String(text || '');
  for (const secret of secrets) {
    assert.equal(body.includes(secret), false, 'must not persist or leak a secret value');
  }
}

test('isValidOrbitMcpToken accepts tok_ values and rejects JWT-shaped bearers', () => {
  assert.equal(isValidOrbitMcpToken(TOK), true);
  assert.equal(isValidOrbitMcpToken('tok_0123456789abcdef'), true);
  assert.equal(isValidOrbitMcpToken(JWT), false);
  assert.equal(isValidOrbitMcpToken(''), false);
  assert.equal(isValidOrbitMcpToken('not-a-token'), false);
  assert.equal(isJwtShapedToken(JWT), true);
  assert.equal(isJwtShapedToken(TOK), false);
});

test('Claude writer preserves memtrace and other user servers', async () => {
  const paths = await makeHome();
  await writeFile(paths.claude, `${JSON.stringify({
    extra: 'keep-me',
    mcpServers: {
      memtrace: { command: 'memtrace', args: ['mcp'] },
      godot: { command: 'node', args: ['godot.js'] },
    },
  }, null, 2)}\n`, 'utf8');

  const result = await writeClaudeLocalMcpConfig({
    settingsPath: paths.claude,
    managedPath: paths.claudeManaged,
    endpoint: 'https://example.orbit.sivants.com/mcp-v2',
    credential: TOK,
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);

  const written = JSON.parse(await readFile(paths.claude, 'utf8'));
  assert.equal(written.extra, 'keep-me');
  assert.deepEqual(written.mcpServers.memtrace, { command: 'memtrace', args: ['mcp'] });
  assert.deepEqual(written.mcpServers.godot, { command: 'node', args: ['godot.js'] });
  assert.equal(written.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].url, 'https://example.orbit.sivants.com/mcp-v2');
  assert.equal(written.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].headers.Authorization, `Bearer ${TOK}`);
  assert.equal(written.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].headers['X-Orbit-Project'], undefined);
});

test('Claude writer replaces the broken JWT localhost entry and refuses a user-authored one', async () => {
  const paths = await makeHome();
  await writeFile(paths.claude, `${JSON.stringify({
    mcpServers: {
      memtrace: { command: 'memtrace' },
      [CLAUDE_LOCAL_MCP_SERVER_NAME]: sampleJwtEntry(),
    },
  }, null, 2)}\n`, 'utf8');

  const replaced = await writeClaudeLocalMcpConfig({
    settingsPath: paths.claude,
    managedPath: paths.claudeManaged,
    endpoint: 'http://127.0.0.1:4853/mcp-v2',
    credential: TOK,
  });
  assert.equal(replaced.ok, true);
  const afterReplace = JSON.parse(await readFile(paths.claude, 'utf8'));
  assert.equal(afterReplace.mcpServers.memtrace.command, 'memtrace');
  assert.equal(isJwtShapedToken(afterReplace.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].headers.Authorization.replace('Bearer ', '')), false);
  assert.equal(afterReplace.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].headers.Authorization, `Bearer ${TOK}`);

  const userAuthored = {
    type: 'url',
    url: 'https://user-tunnel.example/mcp-v2',
    headers: {
      Authorization: 'Bearer tok_usercorrectedtoken1',
      'X-Orbit-Project': 'hereforit',
    },
  };
  await writeFile(paths.claude, `${JSON.stringify({
    mcpServers: {
      memtrace: { command: 'memtrace' },
      [CLAUDE_LOCAL_MCP_SERVER_NAME]: userAuthored,
    },
  }, null, 2)}\n`, 'utf8');
  await writeFile(paths.claudeManaged, '{not-valid-json', 'utf8');
  const before = await readFile(paths.claude, 'utf8');
  const conflict = await writeClaudeLocalMcpConfig({
    settingsPath: paths.claude,
    managedPath: paths.claudeManaged,
    endpoint: 'http://127.0.0.1:4853/mcp-v2',
    credential: TOK,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.reason, 'user-authored-orbit-entry');
  assert.equal(await readFile(paths.claude, 'utf8'), before);
});

test('Claude writer rejects a JWT credential instead of writing it', async () => {
  const paths = await makeHome();
  await assert.rejects(
    () => writeClaudeLocalMcpConfig({
      settingsPath: paths.claude,
      managedPath: paths.claudeManaged,
      endpoint: 'http://127.0.0.1:4853/mcp-v2',
      credential: JWT,
    }),
    /tok_ credential/,
  );
});

test('Codex writer updates only the orbit table and preserves siblings', async () => {
  const paths = await makeHome();
  await writeFile(paths.codex, `${toml.stringify({
    approval_policy: 'never',
    mcp_servers: {
      memtrace: { command: 'memtrace' },
      orbit: {
        url: BROKEN_ORBIT_AUTO_MCP_URL,
        headers: { Authorization: `Bearer ${JWT}` },
      },
    },
  })}\n`, 'utf8');

  const result = await writeCodexLocalMcpConfig({
    configPath: paths.codex,
    managedPath: paths.codexManaged,
    endpoint: 'https://example.orbit.sivants.com/mcp-v2',
    credential: TOK,
  });
  assert.equal(result.ok, true);
  const parsed = toml.parse(await readFile(paths.codex, 'utf8'));
  assert.equal(parsed.approval_policy, 'never');
  assert.equal(parsed.mcp_servers.memtrace.command, 'memtrace');
  assert.equal(parsed.mcp_servers.orbit.url, `http://127.0.0.1:${resolveOrbitPort()}/mcp-v2`);
  assert.equal(parsed.mcp_servers.orbit.http_headers.Authorization, `Bearer ${TOK}`);
  assert.equal(parsed.mcp_servers.orbit.http_headers['X-Orbit-Project'], undefined);
});

test('Codex writer leaves a user-authored orbit server untouched', async () => {
  const paths = await makeHome();
  const original = `${toml.stringify({
    mcp_servers: {
      orbit: { command: 'user-orbit', args: ['stdio'] },
    },
  })}\n`;
  await writeFile(paths.codex, original, 'utf8');
  const result = await writeCodexLocalMcpConfig({
    configPath: paths.codex,
    managedPath: paths.codexManaged,
    endpoint: 'http://127.0.0.1:4853/mcp-v2',
    credential: TOK,
  });
  assert.equal(result.conflict, true);
  assert.equal(await readFile(paths.codex, 'utf8'), original);
});

test('Gemini writer updates orbit only and skips a missing file', async () => {
  const paths = await makeHome();
  const missing = await writeGeminiLocalMcpConfig({
    configPath: join(paths.home, 'missing-gemini.json'),
    managedPath: paths.geminiManaged,
    endpoint: 'http://127.0.0.1:4853/mcp-v2',
    credential: TOK,
  });
  assert.equal(missing.ok, true);
  assert.equal(missing.reason, 'gemini-config-missing');

  await writeFile(paths.gemini, `${JSON.stringify({
    keep: true,
    mcpServers: {
      extra: { command: 'keep-me' },
      orbit: {
        url: BROKEN_ORBIT_AUTO_MCP_URL,
        headers: { Authorization: `Bearer ${JWT}` },
      },
    },
  }, null, 2)}\n`, 'utf8');
  const result = await writeGeminiLocalMcpConfig({
    configPath: paths.gemini,
    managedPath: paths.geminiManaged,
    endpoint: 'https://example.orbit.sivants.com/mcp-v2',
    credential: TOK,
  });
  assert.equal(result.ok, true);
  const written = JSON.parse(await readFile(paths.gemini, 'utf8'));
  assert.equal(written.keep, true);
  assert.equal(written.mcpServers.extra.command, 'keep-me');
  assert.equal(written.mcpServers.orbit.url, 'https://example.orbit.sivants.com/mcp-v2');
  assert.equal(written.mcpServers.orbit.headers.Authorization, `Bearer ${TOK}`);
});

test('sync uses the resolved tunnel endpoint, mints a tok_ token, and rotates on 401', async () => {
  const paths = await makeHome();
  await writeFile(paths.claude, `${JSON.stringify({
    mcpServers: {
      memtrace: { command: 'memtrace' },
      [CLAUDE_LOCAL_MCP_SERVER_NAME]: sampleJwtEntry(),
    },
  }, null, 2)}\n`, 'utf8');
  await writeFile(paths.codex, `${toml.stringify({
    mcp_servers: {
      extras: { command: 'keep' },
      orbit: {
        url: BROKEN_ORBIT_AUTO_MCP_URL,
        headers: { Authorization: `Bearer ${JWT}` },
      },
    },
  })}\n`, 'utf8');
  await writeFile(paths.gemini, `${JSON.stringify({
    mcpServers: {
      extras: { command: 'keep' },
      orbit: {
        url: BROKEN_ORBIT_AUTO_MCP_URL,
        headers: { Authorization: `Bearer ${JWT}` },
      },
    },
  }, null, 2)}\n`, 'utf8');

  const config = {
    port: 4853,
    tokens: [],
    tunnel: { url: 'https://620063a76e8c8dd0.orbit.sivants.com' },
  };
  const logs = [];
  let probes = 0;
  const result = await syncLocalMcpAutoConfig({
    loadConfig: () => config,
    saveConfig: (next) => { Object.assign(config, next); },
    homedir: paths.home,
    logger: (line) => logs.push(String(line)),
    fetchImpl: async () => {
      probes += 1;
      return { status: probes === 1 ? 401 : 200, ok: probes !== 1 };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.endpoint, 'https://620063a76e8c8dd0.orbit.sivants.com/mcp-v2');
  assert.equal(config.tokens.length, 1);
  assert.equal(config.tokens[0].scope, LOCAL_MCP_TOKEN_SCOPE);
  assert.equal(probes, 2);

  const claude = JSON.parse(await readFile(paths.claude, 'utf8'));
  const gemini = JSON.parse(await readFile(paths.gemini, 'utf8'));
  const codex = toml.parse(await readFile(paths.codex, 'utf8'));
  const claudeAuth = claude.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].headers.Authorization;
  const claudeToken = claudeAuth.replace(/^Bearer\s+/i, '');
  assert.equal(isValidOrbitMcpToken(claudeToken), true);
  assert.equal(isJwtShapedToken(claudeToken), false);
  assert.equal(claude.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].url, result.endpoint);
  assert.equal(claude.mcpServers.memtrace.command, 'memtrace');
  assert.equal(codex.mcp_servers.orbit.url, `http://127.0.0.1:${resolveOrbitPort()}/mcp-v2`);
  assert.equal(codex.mcp_servers.extras.command, 'keep');
  assert.equal(gemini.mcpServers.orbit.url, result.endpoint);
  assert.equal(gemini.mcpServers.extras.command, 'keep');
  assert.equal(Object.prototype.hasOwnProperty.call(claude.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].headers, 'X-Orbit-Project'), false);

  const persisted = [
    await readFile(paths.claudeManaged, 'utf8'),
    await readFile(join(paths.home, '.codex', 'orbit-mcp-managed.json'), 'utf8'),
    await readFile(paths.geminiManaged, 'utf8'),
    JSON.stringify(config),
    logs.join('\n'),
  ].join('\n');
  assertNoSecrets(persisted, [claudeToken]);
  assert.equal(JSON.stringify(config.tokens[0]).includes(claudeToken), false);
});

test('probeOrbitMcpBearer reports HTTP status without throwing on network failure', async () => {
  const ok = await probeOrbitMcpBearer('http://127.0.0.1:9/mcp-v2', TOK, {
    fetchImpl: async () => ({ status: 401, ok: false }),
  });
  assert.equal(ok.status, 401);
  const failed = await probeOrbitMcpBearer('http://127.0.0.1:9/mcp-v2', TOK, {
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.equal(failed.skipped, true);
});

test('config rewrite replaces an expired bearer and never writes a near-expiry credential', async () => {
  const paths = await makeHome();
  const now = Date.parse('2026-09-11T00:00:00.000Z');
  const expired = jwtWithExp(Math.floor((now - 18 * 24 * 60 * 60 * 1000) / 1000));
  const near = jwtWithExp(Math.floor((now + MCP_TOKEN_NEAR_EXPIRY_SKEW_MS - 1) / 1000));
  await writeFile(paths.claude, `${JSON.stringify({
    mcpServers: {
      [CLAUDE_LOCAL_MCP_SERVER_NAME]: sampleJwtEntry({
        headers: { Authorization: `Bearer ${expired}` },
      }),
    },
  }, null, 2)}\n`, 'utf8');

  assert.equal(inspectMcpTokenForWrite(expired, { now }).reason, 'expired');
  assert.equal(inspectMcpTokenForWrite(near, { now }).reason, 'near-expiry');

  const calls = [];
  const fresh = 'tok_refresh7392fresh9999';
  const result = await syncLocalMcpAutoConfig({
    loadConfig: () => ({ orbitMcpEndpoint: 'http://127.0.0.1:4853/mcp-v2', tokens: [] }),
    saveConfig: () => {},
    homedir: paths.home,
    probe: false,
    resolveCredential: async ({ rotate }) => {
      calls.push(Boolean(rotate));
      return rotate ? fresh : near;
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [false, true]);
  const written = JSON.parse(await readFile(paths.claude, 'utf8'));
  const writtenToken = written.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].headers.Authorization.replace(/^Bearer\s+/i, '');
  assert.equal(writtenToken, fresh);
  assert.deepEqual(inspectMcpTokenForWrite(writtenToken, { now }), {
    ok: true,
    reason: 'no-expiry',
    expiresAt: null,
  });
  assert.equal(inspectMcpTokenForWrite(expired, { now }).ok, false);
});

test('failed credential refresh leaves stale config untouched and surfaces unauthenticated state', async () => {
  const paths = await makeHome();
  const stale = jwtWithExp(Math.floor((Date.parse('2026-09-11T00:00:00.000Z') - 60_000) / 1000));
  const before = `${JSON.stringify({
    mcpServers: {
      [CLAUDE_LOCAL_MCP_SERVER_NAME]: sampleJwtEntry({
        headers: { Authorization: `Bearer ${stale}` },
      }),
    },
  }, null, 2)}\n`;
  await writeFile(paths.claude, before, 'utf8');
  const logs = [];
  const result = await syncLocalMcpAutoConfig({
    loadConfig: () => ({ orbitMcpEndpoint: 'http://127.0.0.1:4853/mcp-v2', tokens: [] }),
    saveConfig: () => {},
    homedir: paths.home,
    probe: false,
    logger: (line) => logs.push(String(line)),
    resolveCredential: async () => stale,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'credential-unavailable');
  assert.equal(await readFile(paths.claude, 'utf8'), before);
  assert.match(logs.join('\n'), /unauthenticated/i);
});

test('sync probes a rejected hand-authored Claude entry and records an operator alert without rewriting it', async () => {
  const paths = await makeHome();
  const userToken = 'tok_userauthoredlocal9999';
  const before = `${JSON.stringify({
    mcpServers: {
      [CLAUDE_LOCAL_MCP_SERVER_NAME]: {
        type: 'url',
        url: 'https://user-tunnel.example/mcp-v2',
        headers: { Authorization: `Bearer ${userToken}` },
      },
    },
  }, null, 2)}\n`;
  await writeFile(paths.claude, before, 'utf8');
  await writeFile(paths.codex, `${toml.stringify({ mcp_servers: {} })}\n`, 'utf8');

  let probes = 0;
  const result = await syncLocalMcpAutoConfig({
    loadConfig: () => ({ orbitMcpEndpoint: 'http://127.0.0.1:4853/mcp-v2', tokens: [] }),
    saveConfig: () => {},
    homedir: paths.home,
    includeGemini: false,
    resolveCredential: async () => 'tok_orbitfreshcredential9999',
    fetchImpl: async () => {
      probes += 1;
      return { status: probes === 1 ? 200 : 401, ok: probes === 1 };
    },
  });

  assert.equal(result.results.claude.conflict, true);
  assert.deepEqual(result.results.claude.probe, { status: 401, ok: false });
  assert.equal(result.localMcp.alerts.length, 1);
  assert.equal(result.localMcp.alerts[0].label, 'Claude Code');
  assert.equal(result.localMcp.alerts[0].config_hint, '~/.claude.json');
  assert.equal(probes, 2);
  assert.equal(await readFile(paths.claude, 'utf8'), before);
  assert.equal(getLocalMcpAutoConfigStatus().alerts.length, 1);
});

test('sync does not alert for a working hand-authored Claude entry', async () => {
  const paths = await makeHome();
  const before = `${JSON.stringify({
    mcpServers: {
      [CLAUDE_LOCAL_MCP_SERVER_NAME]: {
        type: 'url',
        url: 'https://user-tunnel.example/mcp-v2',
        headers: { Authorization: 'Bearer tok_userworkinglocal9999' },
      },
    },
  }, null, 2)}\n`;
  await writeFile(paths.claude, before, 'utf8');
  await writeFile(paths.codex, `${toml.stringify({ mcp_servers: {} })}\n`, 'utf8');

  const result = await syncLocalMcpAutoConfig({
    loadConfig: () => ({ orbitMcpEndpoint: 'http://127.0.0.1:4853/mcp-v2', tokens: [] }),
    saveConfig: () => {},
    homedir: paths.home,
    includeGemini: false,
    resolveCredential: async () => 'tok_orbitfreshcredential9999',
    fetchImpl: async () => ({ status: 200, ok: true }),
  });

  assert.equal(result.results.claude.conflict, true);
  assert.deepEqual(result.results.claude.probe, { status: 200, ok: true });
  assert.deepEqual(result.localMcp.alerts, []);
  assert.equal(result.localMcp.clients.claude.state, 'working');
  assert.equal(await readFile(paths.claude, 'utf8'), before);
});

test('sync records the probe outcome for each global CLI configuration without warning on unprobeable Codex entries', async () => {
  const paths = await makeHome();
  await writeFile(paths.claude, `${JSON.stringify({
    mcpServers: {
      [CLAUDE_LOCAL_MCP_SERVER_NAME]: {
        type: 'url',
        url: 'https://claude-user.example/mcp-v2',
        headers: { Authorization: 'Bearer tok_clauderejectedlocal9999' },
      },
    },
  }, null, 2)}\n`, 'utf8');
  await writeFile(paths.codex, `${toml.stringify({
    mcp_servers: { orbit: { command: 'user-orbit', args: ['stdio'] } },
  })}\n`, 'utf8');
  await writeFile(paths.gemini, `${JSON.stringify({
    mcpServers: {
      orbit: {
        url: 'https://gemini-user.example/mcp-v2',
        headers: { Authorization: 'Bearer tok_geminiworkinglocal9999' },
      },
    },
  }, null, 2)}\n`, 'utf8');

  const responses = [
    { status: 200, ok: true },
    { status: 401, ok: false },
    { status: 200, ok: true },
  ];
  const result = await syncLocalMcpAutoConfig({
    loadConfig: () => ({ orbitMcpEndpoint: 'http://127.0.0.1:4853/mcp-v2', tokens: [] }),
    saveConfig: () => {},
    homedir: paths.home,
    resolveCredential: async () => 'tok_orbitfreshcredential9999',
    fetchImpl: async () => responses.shift() || { status: 200, ok: true },
  });

  assert.equal(result.localMcp.clients.claude.state, 'rejected');
  assert.equal(result.localMcp.clients.codex.state, 'unverified');
  assert.equal(result.localMcp.clients.gemini.state, 'working');
  assert.equal(result.localMcp.clients.gemini.label, 'Gemini / Antigravity CLI');
  assert.deepEqual(result.localMcp.alerts.map((alert) => alert.cli), ['claude']);
});

test('#8351 all managed CLI formats recover the existing validated bearer and preserve user modifications', async () => {
  const {createHashedTokenEntry}=await import('../src/auth-token-store.js');
  for (const cli of ['claude','codex','gemini']) {
    const paths=await makeHome();
    const issued=await createHashedTokenEntry({scope:'local-mcp'});
    const config={tokens:[issued.entry]};
    const options={credential:issued.token,endpoint:'http://127.0.0.1:9/mcp-v2',orbitPort:9};
    if (cli==='claude') await writeClaudeLocalMcpConfig({...options,settingsPath:paths.claude,managedPath:paths.claudeManaged});
    if (cli==='codex') await writeCodexLocalMcpConfig({...options,configPath:paths.codex});
    if (cli==='gemini') {
      await writeFile(paths.gemini,'{"mcpServers":{}}');
      await writeGeminiLocalMcpConfig({...options,configPath:paths.gemini,managedPath:paths.geminiManaged});
    }
    if (cli==='codex') {
      // Existing deployments have only managedNames, without a fingerprint.
      const markerPath=join(paths.home,'.codex','orbit-mcp-managed.json');
      const marker=JSON.parse(await readFile(markerPath,'utf8'));
      delete marker.localOrbitEntryFingerprint;
      await writeFile(markerPath,JSON.stringify(marker));
    }
    const loadConfig=()=>structuredClone(config);let saves=0;
    const saveConfig=next=>{saves++;Object.assign(config,next);};
    const recovered=await resolveLocalMcpCredential({loadConfig,saveConfig,homedir:paths.home});
    assert.equal(recovered,issued.token,cli); assert.equal(saves,0,cli);
    const path=paths[cli];
    const current=await readFile(path,'utf8');
    if (cli==='codex') {
      const parsed=toml.parse(current);parsed.mcp_servers.orbit.url='https://user.example/mcp-v2';await writeFile(path,toml.stringify(parsed));
    } else {
      const parsed=JSON.parse(current);parsed.mcpServers[cli==='claude'?'claude_ai_orbit':'orbit'].url='https://user.example/mcp-v2';await writeFile(path,JSON.stringify(parsed));
    }
    const before=await readFile(path,'utf8');
    const result=cli==='codex' ? await writeCodexLocalMcpConfig({...options,configPath:path})
      : cli==='claude' ? await writeClaudeLocalMcpConfig({...options,settingsPath:path,managedPath:paths.claudeManaged})
      : await writeGeminiLocalMcpConfig({...options,configPath:path,managedPath:paths.geminiManaged});
    assert.equal(result.conflict,true,cli);assert.equal(await readFile(path,'utf8'),before,cli);
    console.log(`issuance counts: managed ${cli} recovery=0; user edit preserved`);
  }
});

test('#8351 concurrent resolver calls coalesce even when loadConfig returns fresh snapshots', async () => {
  const paths=await makeHome();const config={tokens:[]};let saves=0;
  const loadConfig=()=>structuredClone(config);
  const saveConfig=next=>{saves++;Object.assign(config,next);};
  const results=await Promise.all(Array.from({length:8},()=>resolveLocalMcpCredential({loadConfig,saveConfig,homedir:paths.home})));
  assert.equal(results.every(Boolean),true);
  assert.equal(new Set(results).size,1);
  assert.equal(saves,1);assert.equal(config.tokens.length,1);
  console.log('issuance counts: 8 concurrent fresh-snapshot resolvers=1');
});

// #8642 - Claude Code ignores type "url" in ~/.claude/settings.json. It reads
// user-scope servers from ~/.claude.json with type "http".
test('#8642 Claude entry is type http in ~/.claude.json and merges beside other servers', async () => {
  const paths = await makeHome();
  assert.equal(paths.claude.endsWith('settings.json'), false);
  await writeFile(paths.claude, `${JSON.stringify({
    numStartups: 7,
    projects: { 'C:/x': { allowedTools: [] } },
    mcpServers: { memtrace: { type: 'stdio', command: 'memtrace', args: ['mcp'], env: {} } },
  }, null, 2)}\n`, 'utf8');
  const options = { settingsPath: paths.claude, managedPath: paths.claudeManaged, endpoint: 'http://127.0.0.1:4853/mcp-v2', credential: TOK };

  const first = await writeClaudeLocalMcpConfig(options);
  assert.equal(first.ok, true);
  const written = JSON.parse(await readFile(paths.claude, 'utf8'));
  assert.deepEqual(written.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME], {
    type: 'http',
    url: 'http://127.0.0.1:4853/mcp-v2',
    headers: { Authorization: `Bearer ${TOK}` },
  });
  assert.equal(written.numStartups, 7);
  assert.deepEqual(written.projects, { 'C:/x': { allowedTools: [] } });
  assert.deepEqual(written.mcpServers.memtrace, { type: 'stdio', command: 'memtrace', args: ['mcp'], env: {} });

  // Re-running Connect updates the same entry in place and adds no duplicate.
  const second = await writeClaudeLocalMcpConfig({ ...options, credential: 'tok_localmcpauthtest0000' });
  assert.equal(second.changed, true);
  const updated = JSON.parse(await readFile(paths.claude, 'utf8'));
  assert.deepEqual(Object.keys(updated.mcpServers).sort(), [CLAUDE_LOCAL_MCP_SERVER_NAME, 'memtrace']);
  assert.equal(updated.mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].headers.Authorization, 'Bearer tok_localmcpauthtest0000');
  const again = await writeClaudeLocalMcpConfig({ ...options, credential: 'tok_localmcpauthtest0000' });
  assert.equal(again.changed, false);
});

test('#8642 Connect removes only the Orbit-written entry from the old settings.json', async () => {
  const paths = await makeHome();
  const legacy = join(paths.home, '.claude', 'settings.json');
  const oldEntry = { type: 'url', url: 'http://127.0.0.1:4853/mcp-v2', headers: { Authorization: `Bearer ${TOK}` } };
  await writeFile(legacy, `${JSON.stringify({
    theme: 'dark',
    mcpServers: { [CLAUDE_LOCAL_MCP_SERVER_NAME]: oldEntry, other: { command: 'keep' } },
  }, null, 2)}\n`, 'utf8');
  const { createHash } = await import('node:crypto');
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  await writeFile(paths.claudeManaged, JSON.stringify({
    version: 1, managedBy: 'orbit-local-mcp', names: [CLAUDE_LOCAL_MCP_SERVER_NAME],
    entryFingerprint: createHash('sha256').update(JSON.stringify(canon(oldEntry))).digest('hex'),
  }), 'utf8');

  const result = await writeClaudeLocalMcpConfig({
    settingsPath: paths.claude, managedPath: paths.claudeManaged, legacySettingsPath: legacy,
    endpoint: 'http://127.0.0.1:4853/mcp-v2', credential: TOK,
  });
  assert.equal(result.ok, true);
  const after = JSON.parse(await readFile(legacy, 'utf8'));
  assert.deepEqual(after, { theme: 'dark', mcpServers: { other: { command: 'keep' } } });
  assert.equal(JSON.parse(await readFile(paths.claude, 'utf8')).mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].type, 'http');

  // A user-authored entry of the same name in settings.json is left alone.
  const userEntry = { type: 'url', url: 'https://user.example/mcp-v2', headers: { Authorization: 'Bearer tok_userwrotethis0001' } };
  await writeFile(legacy, `${JSON.stringify({ mcpServers: { [CLAUDE_LOCAL_MCP_SERVER_NAME]: userEntry } })}\n`, 'utf8');
  const before = await readFile(legacy, 'utf8');
  await writeClaudeLocalMcpConfig({
    settingsPath: paths.claude, managedPath: paths.claudeManaged, legacySettingsPath: legacy,
    endpoint: 'http://127.0.0.1:4853/mcp-v2', credential: 'tok_localmcpauthtest0000',
  });
  assert.equal(await readFile(legacy, 'utf8'), before);
});

test('#8642 Claude writer prefers the CLI and falls back to the file when it fails', async () => {
  const paths = await makeHome();
  const calls = [];
  const options = { settingsPath: paths.claude, managedPath: paths.claudeManaged, endpoint: 'http://127.0.0.1:4853/mcp-v2', credential: TOK };
  // A CLI stand-in that behaves like `claude mcp add`: it writes the file itself.
  const fakeCli = async (args) => {
    calls.push(args);
    if (args[1] !== 'add') return;
    const sep = args.indexOf('--');
    const headers = {};
    for (let i = 0; i < sep; i += 1) if (args[i] === '--header') { const [k, ...v] = args[i + 1].split(': '); headers[k] = v.join(': '); }
    await writeFile(paths.claude, `${JSON.stringify({ mcpServers: { [args[sep + 1]]: { type: args[args.indexOf('--transport') + 1], url: args[sep + 2], headers } } })}\n`, 'utf8');
  };
  const viaCli = await writeClaudeLocalMcpConfig({ ...options, runClaudeCli: fakeCli });
  assert.equal(viaCli.ok, true);
  assert.deepEqual(calls.map((c) => c[1]), ['remove', 'add']);
  assert.deepEqual(calls[1].slice(0, 5), ['mcp', 'add', '--transport', 'http', '--scope']);
  assert.equal(JSON.parse(await readFile(paths.claude, 'utf8')).mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].type, 'http');

  const paths2 = await makeHome();
  const fallback = await writeClaudeLocalMcpConfig({
    ...options, settingsPath: paths2.claude, managedPath: paths2.claudeManaged,
    runClaudeCli: async () => { throw new Error('claude not installed'); },
  });
  assert.equal(fallback.ok, true);
  assert.equal(JSON.parse(await readFile(paths2.claude, 'utf8')).mcpServers[CLAUDE_LOCAL_MCP_SERVER_NAME].type, 'http');
});

test('setup connects only the agent the user selected', async () => {
  const paths = await makeHome();
  const result = await syncLocalMcpAutoConfig({
    onlyAgent: 'codex',
    loadConfig: () => ({ orbitMcpEndpoint: 'http://127.0.0.1:4853/mcp-v2' }),
    saveConfig: () => {},
    homedir: paths.home,
    probe: false,
    resolveCredential: async () => TOK,
  });
  assert.ok(result.ok);
  assert.deepEqual(Object.keys(result.results), ['codex']);
  assert.match(await readFile(paths.codex, 'utf8'), /mcp_servers\.orbit/);
  await assert.rejects(readFile(paths.claude), { code: 'ENOENT' });
  await assert.rejects(readFile(paths.gemini), { code: 'ENOENT' });
});
