import '../tests/helpers/codex-mcp-sandbox.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import toml from '@iarna/toml';
import { resolveOrbitPort } from './orbit-port.js';

import { buildOrbitCodexEntry, syncCodexMcpConfig } from './codex-config.js';
import {
  ORBIT_SELF_MCP_PROJECT_HEADER,
  ORBIT_SELF_MCP_SCOPE_HEADER,
  ORBIT_SELF_MCP_SCOPE_READ_ONLY,
} from './orbit-mcp-access.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function createCodexFixture() {
  const root = await mkdtemp(join(tmpdir(), 'orbit-codex-sync-'));
  const codexDir = join(root, '.codex');
  await mkdir(codexDir, { recursive: true });
  return { root, codexDir };
}

test('syncCodexMcpConfig preserves existing TOML and mirrors Orbit-managed MCP servers', async () => {
  const { codexDir } = await createCodexFixture();
  const orbitRoot = dirname(codexDir);
  await mkdir(join(orbitRoot, '.orbit'), { recursive: true });
  await writeFile(join(orbitRoot, '.orbit', 'config.json'), JSON.stringify({ token: 'orbit-test-token' }, null, 2), 'utf8');
  const configPath = join(codexDir, 'config.toml');
  const managedPath = join(codexDir, 'orbit-mcp-managed.json');

  await writeFile(configPath, [
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    '',
    "[projects.'c:\\\\sivants projects\\\\orbit']",
    'trust_level = "trusted"',
    '',
    '[mcp_servers.orbit]',
    'command = "node"',
    'args = ["old-bridge.cjs"]',
    '',
    '[mcp_servers.resend]',
    'command = "node"',
    'args = ["old-resend.cjs"]',
    '',
  ].join('\n'), 'utf8');

  await writeFile(managedPath, JSON.stringify({
    managedNames: ['orbit', 'resend'],
    updatedAt: '2026-05-25T00:00:00.000Z',
  }, null, 2), 'utf8');

  const originalUserProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = orbitRoot;
  try {
    await syncCodexMcpConfig({
      codexDir,
      orbitPort: 4872,
      mcpServers: [
        {
          name: 'resend',
          type: 'stdio',
          command: 'node',
          args: ['scripts/resend-mcp.cjs'],
          env: { API_KEY: 'alpha' },
        },
      ],
    });
  } finally {
    process.env.USERPROFILE = originalUserProfile;
  }

  const parsed = toml.parse(await readFile(configPath, 'utf8'));
  assert.equal(parsed.approval_policy, 'never');
  assert.equal(parsed.sandbox_mode, 'danger-full-access');
  assert.equal(parsed.mcp_servers.memtrace, undefined);
  assert.equal(parsed.mcp_servers.orbit.url, 'http://127.0.0.1:4872/mcp-v2');
  assert.match(parsed.mcp_servers.orbit.http_headers.Authorization, /^Bearer tok_/);
  assert.equal(parsed.mcp_servers.orbit.http_headers['X-Orbit-Project'], undefined);
  assert.equal(parsed.mcp_servers.orbit.startup_timeout_sec, 30);
  assert.equal(parsed.mcp_servers.orbit.trust, 'full');
  assert.equal(parsed.mcp_servers.resend.command, 'node');
  assert.deepEqual(parsed.mcp_servers.resend.args, ['scripts/resend-mcp.cjs']);
  assert.deepEqual(parsed.mcp_servers.resend.env, { API_KEY: 'alpha' });

  const managed = JSON.parse(await readFile(managedPath, 'utf8'));
  assert.deepEqual(managed.managedNames, ['orbit', 'resend']);
});

test('buildOrbitCodexEntry ignores legacy config credentials for loopback', async () => {
  const { root } = await createCodexFixture();
  const orbitDir = join(root, '.orbit');
  await mkdir(orbitDir, { recursive: true });
  await writeFile(join(orbitDir, 'config.json'), JSON.stringify({ token: 'orbit-test-token' }, null, 2), 'utf8');

  const originalUserProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = root;
  try {
    const entry = buildOrbitCodexEntry();
    assert.equal(entry.url, `http://127.0.0.1:${resolveOrbitPort()}/mcp-v2`);
    assert.deepEqual(entry.http_headers, {});
  } finally {
    process.env.USERPROFILE = originalUserProfile;
  }
});

test('buildOrbitCodexEntry can mark spawned self-referential Orbit sessions read-only', async () => {
  const { root } = await createCodexFixture();
  const orbitDir = join(root, '.orbit');
  await mkdir(orbitDir, { recursive: true });
  await writeFile(join(orbitDir, 'config.json'), JSON.stringify({ token: 'orbit-test-token' }, null, 2), 'utf8');

  const originalUserProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = root;
  try {
    const entry = buildOrbitCodexEntry({ selfReferentialReadOnly: true });
    assert.equal(entry.url, `http://127.0.0.1:${resolveOrbitPort()}/mcp-v2`);
    assert.equal(entry.http_headers.Authorization, undefined);
    assert.equal(entry.http_headers[ORBIT_SELF_MCP_SCOPE_HEADER], ORBIT_SELF_MCP_SCOPE_READ_ONLY);
    assert.equal(entry.http_headers[ORBIT_SELF_MCP_PROJECT_HEADER], 'orbit');
  } finally {
    process.env.USERPROFILE = originalUserProfile;
  }
});

test('buildOrbitCodexEntry binds queued runs to their queue row without changing interactive entries', () => {
  const httpEntry = buildOrbitCodexEntry({ projectSlug: 'fixture', queueRowId: 7868 });
  assert.equal(httpEntry.http_headers['X-Orbit-Queue-Row-Id'], '7868');

  const stdioEntry = buildOrbitCodexEntry({ transport: 'stdio', projectSlug: 'fixture', queueRowId: 7868 });
  assert.equal(stdioEntry.env.ORBIT_QUEUE_ROW_ID, '7868');
});

test('syncCodexMcpConfig preserves full Orbit MCP config by default', async () => {
  const { codexDir } = await createCodexFixture();
  const orbitRoot = dirname(codexDir);
  await mkdir(join(orbitRoot, '.orbit'), { recursive: true });
  await writeFile(join(orbitRoot, '.orbit', 'config.json'), JSON.stringify({ token: 'orbit-test-token' }, null, 2), 'utf8');

  const originalUserProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = orbitRoot;
  try {
    await syncCodexMcpConfig({ codexDir });
  } finally {
    process.env.USERPROFILE = originalUserProfile;
  }

  const parsed = toml.parse(await readFile(join(codexDir, 'config.toml'), 'utf8'));
  assert.match(parsed.mcp_servers.orbit.http_headers.Authorization, /^Bearer tok_/);
  assert.equal(parsed.mcp_servers.orbit.http_headers[ORBIT_SELF_MCP_SCOPE_HEADER], undefined);
  assert.equal(parsed.mcp_servers.orbit.http_headers[ORBIT_SELF_MCP_PROJECT_HEADER], undefined);
});

test('syncCodexMcpConfig preserves config and sidecar bytes and mtimes on a no-op', async () => {
  const { root, codexDir } = await createCodexFixture();
  const orbitDir = join(root, '.orbit');
  await mkdir(orbitDir, { recursive: true });
  await writeFile(join(orbitDir, 'config.json'), JSON.stringify({ token: 'orbit-test-token' }, null, 2), 'utf8');

  const originalUserProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = root;
  try {
    const first = await syncCodexMcpConfig({ codexDir });
    assert.equal(first.changed, true);
    const configPath = join(codexDir, 'config.toml');
    const managedPath = join(codexDir, 'orbit-mcp-managed.json');
    const configBytes = await readFile(configPath, 'utf8');
    const managedBytes = await readFile(managedPath, 'utf8');
    const configMtime = (await stat(configPath)).mtimeMs;
    const managedMtime = (await stat(managedPath)).mtimeMs;
    await delay(30);

    const second = await syncCodexMcpConfig({ codexDir });
    assert.equal(second.changed, false);
    assert.equal(await readFile(configPath, 'utf8'), configBytes);
    assert.equal(await readFile(managedPath, 'utf8'), managedBytes);
    assert.equal((await stat(configPath)).mtimeMs, configMtime);
    assert.equal((await stat(managedPath)).mtimeMs, managedMtime);
  } finally {
    process.env.USERPROFILE = originalUserProfile;
  }
});

test('syncCodexMcpConfig rejects malformed MCP input without changing the config file', async () => {
  const { codexDir } = await createCodexFixture();
  const configPath = join(codexDir, 'config.toml');

  const original = [
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    '',
  ].join('\n');
  await writeFile(configPath, original, 'utf8');

  await assert.rejects(
    syncCodexMcpConfig({
      codexDir,
      mcpServers: [
        {
          name: 'bad name',
          type: 'stdio',
          command: 'node',
          args: [],
        },
      ],
    }),
  );

  const after = await readFile(configPath, 'utf8');
  assert.equal(after, original);
});
