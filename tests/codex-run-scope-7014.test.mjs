import './helpers/codex-mcp-sandbox.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import toml from '@iarna/toml';
import { buildOrbitCodexEntry, prepareCodexRunMcpConfig, syncCodexMcpConfig } from '../src/codex-config.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { validateHashedToken, createHashedTokenEntry } from '../src/auth-token-store.js';
import { resolveMcpRequestAuthorization, isMcpToolAllowedForAuthorization } from '../src/mcp-project-auth.js';

test('concurrent queued scopes cannot mutate or inherit the shared operator connection', async () => {
  const codexDir = await mkdtemp(join(process.cwd(), '.orbit/tmp/codex-operator-7014-'));
  const configPath = join(codexDir, 'config.toml');
  await writeFile(configPath, toml.stringify({ model: 'keep-model', approval_policy: 'never',
    mcp_servers: { other: { command: 'keep-tool' }, orbit: { url: 'http://127.0.0.1:1/mcp-v2',
      http_headers: { 'X-Orbit-Project': 'studioanchor-store', 'X-Orbit-Queue-Row-Id': '1502' } } } }));
  const first = await syncCodexMcpConfig({ codexDir, orbitPort: 1, deferConnectionCheck: true });
  const before = await readFile(configPath, 'utf8');
  const beforeStat = await stat(configPath);
  const marker = await readFile(first.managedPath, 'utf8');
  const parsed = toml.parse(before);
  assert.equal(parsed.model, 'keep-model');
  assert.equal(parsed.mcp_servers.other.command, 'keep-tool');
  const token = parsed.mcp_servers.orbit.http_headers.Authorization.slice(7);
  const verified = await validateHashedToken(loadConfig(), token);
  assert.equal(verified.ok, true);
  assert.equal(verified.entry.scope, 'local-mcp');
  assert.deepEqual(Object.keys(parsed.mcp_servers.orbit.http_headers), ['Authorization']);
  if (process.platform !== 'win32') assert.equal(beforeStat.mode & 0o777, 0o600);
  const operator = resolveMcpRequestAuthorization({ tokenEntry: verified.entry, bearerPresented: true, bearerValidated: true,
    isSocketLocal: true, headers: {} });
  assert.equal(operator.authority, 'operator');
  assert.equal(isMcpToolAllowedForAuthorization('orbit_get_project_settings', operator), true);

  const original = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexDir;
  try {
    const scopes = ['studioanchor-store', 'marketing', 'orbit'];
    const entries = await Promise.all(scopes.map((projectSlug, index) => prepareCodexRunMcpConfig({
      projectSlug, queueRowId: 1502 + index, selfReferentialReadOnly: projectSlug === 'orbit',
      orbitPort: 1, deferConnectionCheck: true,
    })));
    for (const [index, result] of entries.entries()) {
      assert.equal(result.configPath, null);
      assert.equal(result.entry.http_headers['X-Orbit-Project'], scopes[index]);
      assert.equal(result.entry.http_headers['X-Orbit-Queue-Row-Id'], String(1502 + index));
      assert.equal(result.entry.http_headers.Authorization, undefined);
      assert.equal(JSON.stringify(result.entry).includes(token), false);
    }
    await assert.rejects(syncCodexMcpConfig({ projectSlug: 'marketing', deferConnectionCheck: true }), /launch override/);
    await assert.rejects(syncCodexMcpConfig({ codexDir, queueRowId: 1502, deferConnectionCheck: true }), /launch override/);
    assert.equal(await readFile(configPath, 'utf8'), before);
    assert.equal(await readFile(first.managedPath, 'utf8'), marker);
    assert.equal((await stat(configPath)).mtimeMs, beforeStat.mtimeMs);
    // Force the same shape as a restart with older credentials in the store:
    // a process-local issuance cache must not replace a persisted valid bearer.
    const legacy = await createHashedTokenEntry({ scope: 'local-mcp', label: 'older local credential' });
    const config = loadConfig();
    config.tokens.unshift(legacy.entry);
    saveConfig(config);
    const refreshed = await syncCodexMcpConfig({ codexDir, orbitPort: 1, deferConnectionCheck: true });
    assert.equal(refreshed.changed, false, 'ordinary global sync must retain the same valid operator credential');
    assert.equal(await readFile(configPath, 'utf8'), before);
    assert.equal(loadConfig().tokens.length, config.tokens.length, 'reuse does not mint another local token');
  } finally {
    if (original === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = original;
  }
});

test('installed Codex isolates each transport without merging desktop authority into the run', async t => {
  const command = process.env.ORBIT_TEST_CODEX_BINARY || 'codex';
  const version = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 10_000 });
  if (version.error?.code === 'ENOENT') { t.skip('Installed Codex unavailable'); return; }
  assert.equal(version.status, 0, version.stderr);
  const codexDir = await mkdtemp(join(process.cwd(), '.orbit/tmp/codex-native-7014-'));
  const path = join(codexDir, 'config.toml');
  const token = 'tok_fake_operator_native_7014';
  for (const desktopTransport of ['http', 'stdio']) for (const transport of ['http', 'stdio']) {
    const before = toml.stringify({ mcp_servers: { orbit: buildOrbitCodexEntry({ transport: desktopTransport, operatorCredential: token }) } });
    await writeFile(path, before);
    const run = await prepareCodexRunMcpConfig({ codexDir, projectSlug: 'marketing', queueRowId: 1502, transport, deferConnectionCheck: true });
    const get = name => {
      const result = spawnSync(command, [...run.overrideArgs, 'mcp', 'get', name, '--json'], {
        env: { ...process.env, CODEX_HOME: codexDir }, encoding: 'utf8', timeout: 10_000,
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    assert.equal(JSON.stringify(get(run.serverName)).includes(token), false);
    assert.equal(get('orbit').enabled, false);
    assert.equal(await readFile(path, 'utf8'), before);
  }
});

test('HTTP and stdio operator credentials cannot be mixed into queued project authority', () => {
  const token = 'tok_operator_fixture_7014';
  for (const transport of ['http', 'stdio']) {
    const entry = buildOrbitCodexEntry({ transport, operatorCredential: token });
    if (transport === 'http') assert.equal(entry.http_headers.Authorization, `Bearer ${token}`);
    else {
      assert.equal(entry.env.ORBIT_MCP_BEARER_TOKEN, token);
      assert.equal(entry.env.ORBIT_MCP_PATH, '/mcp-v2');
    }
    for (const scope of [{ projectSlug: 'marketing' }, { queueRowId: 1502 }, { selfReferentialReadOnly: true }]) {
      assert.throws(() => buildOrbitCodexEntry({ transport, operatorCredential: token, ...scope }), /cannot be attached/);
    }
  }
});
