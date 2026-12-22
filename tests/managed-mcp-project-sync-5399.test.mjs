import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import {
  MANAGED_MCP_PROJECTION_FILENAME,
  projectManagedMcpServer,
  syncManagedMcpServersForConfiguredProjects,
  syncManagedMcpServersForProject,
} from '../src/managed-mcp-project-sync.js';

const roots = [];

async function projectRoot() {
  const parent = join(process.cwd(), '.tmp-managed-mcp-5399');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'project-'));
  roots.push(root);
  return root;
}

function runpod(enabled = true) {
  return {
    name: 'runpod',
    type: 'stdio',
    command: 'node',
    args: ['C:/Orbit/src/runpod-mcp-bridge.cjs'],
    env: {},
    enabled,
    managedBy: 'orbit',
    disabledTools: ['delete-network-volume'],
  };
}

test.after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  await rm(join(process.cwd(), '.tmp-managed-mcp-5399'), { recursive: true, force: true });
});

test('boot projection translates the managed array into a map without secrets or clobbering hand entries', async () => {
  const root = await projectRoot();
  const configPath = join(root, '.mcp.json');
  const initial = {
    mcpServers: {
      orbit: { type: 'http', url: 'https://orbit.invalid/mcp-v2', headers: { Authorization: 'Bearer [VAULT:sivants-jwt]' } },
      handmade: { type: 'stdio', command: 'handmade', args: [] },
    },
    operatorSetting: true,
  };
  await writeFile(configPath, `${JSON.stringify(initial, null, 2)}\n`, 'utf8');

  const config = {
    projects: { fixture: { path: root } },
    mcpServers: [runpod(), { name: 'not-managed', type: 'stdio', command: 'ignored', args: [], env: {} }],
  };
  const first = await syncManagedMcpServersForConfiguredProjects(config);
  assert.equal(first.targets[0].changed, true);

  const bytes = await readFile(configPath, 'utf8');
  const parsed = JSON.parse(bytes);
  assert.equal(Array.isArray(parsed.mcpServers), false);
  assert.deepEqual(parsed.mcpServers.runpod, {
    type: 'stdio',
    command: 'node',
    args: ['C:/Orbit/src/runpod-mcp-bridge.cjs'],
  });
  assert.deepEqual(parsed.mcpServers.orbit, initial.mcpServers.orbit);
  assert.deepEqual(parsed.mcpServers.handmade, initial.mcpServers.handmade);
  assert.equal(parsed.mcpServers['not-managed'], undefined);
  assert.equal(parsed.operatorSetting, true);
  assert.doesNotMatch(bytes, /RUNPOD_API_KEY|disabledTools|managedBy|rp_[A-Za-z0-9]/i);

  const markerPath = join(root, MANAGED_MCP_PROJECTION_FILENAME);
  const markerBytes = await readFile(markerPath, 'utf8');
  const configMtime = (await stat(configPath)).mtimeMs;
  const markerMtime = (await stat(markerPath)).mtimeMs;
  const second = await syncManagedMcpServersForConfiguredProjects(config);
  assert.equal(second.targets[0].changed, false);
  assert.equal(await readFile(configPath, 'utf8'), bytes);
  assert.equal(await readFile(markerPath, 'utf8'), markerBytes);
  assert.equal((await stat(configPath)).mtimeMs, configMtime);
  assert.equal((await stat(markerPath)).mtimeMs, markerMtime);
});

test('enabled false removes only a previously projected entry', async () => {
  const root = await projectRoot();
  const configPath = join(root, '.mcp.json');
  await writeFile(configPath, '{"mcpServers":{"handmade":{"command":"keep","args":[]}}}\n', 'utf8');
  await syncManagedMcpServersForProject(root, [runpod()]);
  await syncManagedMcpServersForProject(root, [runpod(false)]);
  const parsed = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(parsed.mcpServers.runpod, undefined);
  assert.deepEqual(parsed.mcpServers.handmade, { command: 'keep', args: [] });
});

test('enabled false does not create an empty project config when nothing was projected', async () => {
  const root = await projectRoot();
  const result = await syncManagedMcpServersForProject(root, [runpod(false)]);
  assert.equal(result.changed, false);
  await assert.rejects(readFile(join(root, '.mcp.json'), 'utf8'), /ENOENT/);
});

test('same-name hand entries survive both enable and disable projections', async () => {
  const root = await projectRoot();
  const configPath = join(root, '.mcp.json');
  const handmade = { type: 'stdio', command: 'operator-runpod', args: ['--custom'] };
  await writeFile(configPath, `${JSON.stringify({ mcpServers: { runpod: handmade } }, null, 2)}\n`, 'utf8');
  const enabled = await syncManagedMcpServersForProject(root, [runpod()]);
  assert.deepEqual(enabled.conflicts, ['runpod']);
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')).mcpServers.runpod, handmade);
  await syncManagedMcpServersForProject(root, [runpod(false)]);
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')).mcpServers.runpod, handmade);
});

test('legacy Orbit ownership migrates safely so enabled false can remove an old projection', async () => {
  const root = await projectRoot();
  const configPath = join(root, '.mcp.json');
  const legacyMarkerPath = join(root, '.orbit', 'claude-code-mcp-managed.json');
  const projected = projectManagedMcpServer(runpod()).entry;
  await mkdir(join(root, '.orbit'), { recursive: true });
  await writeFile(configPath, `${JSON.stringify({ mcpServers: { runpod: projected } }, null, 2)}\n`, 'utf8');
  await writeFile(legacyMarkerPath, `${JSON.stringify({ managedBy: 'orbit', names: ['runpod'] }, null, 2)}\n`, 'utf8');
  await syncManagedMcpServersForProject(root, [runpod(false)]);
  assert.equal(JSON.parse(await readFile(configPath, 'utf8')).mcpServers.runpod, undefined);
});

test('operator edits revoke ownership so later managed removal cannot delete the entry', async () => {
  const root = await projectRoot();
  const configPath = join(root, '.mcp.json');
  await syncManagedMcpServersForProject(root, [runpod()]);
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.mcpServers.runpod.args.push('--operator-edit');
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  await syncManagedMcpServersForProject(root, [runpod(false)]);
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')).mcpServers.runpod.args, [
    'C:/Orbit/src/runpod-mcp-bridge.cjs',
    '--operator-edit',
  ]);
});

test('managed env values remain vault indirections and resolved values are rejected', () => {
  const projected = projectManagedMcpServer({
    name: 'safe', managedBy: 'orbit', type: 'stdio', command: 'node', args: [], env: { TOKEN: '{vault:service-key}' },
  });
  assert.deepEqual(projected.entry.env, { TOKEN: '[VAULT:service-key]' });
  assert.throws(() => projectManagedMcpServer({
    name: 'unsafe', managedBy: 'orbit', type: 'stdio', command: 'node', args: [], env: { TOKEN: 'resolved-secret' },
  }), /resolved values are never projected/);
});

test('array-shaped project mcpServers is rejected instead of silently changing shape', async () => {
  const root = await projectRoot();
  await writeFile(join(root, '.mcp.json'), '{"mcpServers":[]}\n', 'utf8');
  await assert.rejects(syncManagedMcpServersForProject(root, [runpod()]), /must be an object map/);
});

test('#5396 deny enforcement remains ordered before boot projection', async () => {
  const source = await readFile(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const denyRegistration = source.indexOf('ensureRunpodMcpServer(_bootCfg)');
  const managedProjection = source.indexOf('syncManagedMcpServersForConfiguredProjects(_bootCfg)');
  assert.ok(denyRegistration >= 0, 'RunPod policy registration must exist');
  assert.ok(managedProjection > denyRegistration, 'managed projection must run only after RunPod policy registration');
});
