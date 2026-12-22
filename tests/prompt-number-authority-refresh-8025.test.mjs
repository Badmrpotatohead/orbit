import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-authority-refresh-8025-${randomUUID()}`);
const primaryNodeId = '33333333-3333-4333-8333-333333333333';
mkdirSync(root, { recursive: true });
writeFileSync(join(root, 'config.json'), JSON.stringify({
  projectsRoot: root,
  projects: { orbit: { path: root, nextPromptNumber: 8025 } },
  settings: {},
}));
process.env.ORBIT_CONFIG_DIR = root;

const queue = await import('../src/queue.js');
const { refreshPromptNumberAuthority } = await import('../src/prompt-number-authority-refresh.js');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const electronSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

await queue.initQueue();
const db = queue.getDb();

function persistedAuthority() {
  return JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).settings.promptNumberAuthorityNodeId;
}

function sourceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `expected ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `expected ${endMarker} after ${startMarker}`);
  return source.slice(start, end);
}

test.after(() => {
  try { db.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

test('set primary refreshes the cached local authority and queues before any roster update', async () => {
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    projectsRoot: root,
    projects: { orbit: { path: root, nextPromptNumber: 8025 } },
    settings: { promptNumberAuthorityNodeId: primaryNodeId },
  }));

  let configureCalls = 0;
  const refreshed = refreshPromptNumberAuthority({
    // This is the immediate post-click state: no relay roster event has arrived.
    getRelayStatus: () => ({ nodes: [] }),
    configurePromptNumberAuthority: (nodes) => {
      configureCalls += 1;
      assert.deepEqual(nodes, []);
      const authorityNodeId = persistedAuthority();
      queue.configurePromptNumberAssignments({
        localNodeId: primaryNodeId,
        authorityNodeId,
        authorityReady: authorityNodeId === primaryNodeId,
      });
    },
  });

  const assignment = await queue.waitForPromptNumberBlockForAllocation('orbit');
  const queued = queue.assignAndEnqueue(
    'orbit',
    '[Orbit] Prompt #NEXT — immediate primary authority refresh fixture',
    null,
    'pending',
    null,
    { promptNumberAssignment: assignment },
  );

  assert.deepEqual(refreshed, { nodeCount: 0 });
  assert.equal(configureCalls, 1);
  assert.equal(queued.promptNumber, '8025');
  assert.equal(db.prepare('SELECT prompt_number FROM prompts WHERE id = ?').get(queued.id).prompt_number, '8025');
});

test('server refresh endpoint is loopback-only and reuses the existing authority configuration', () => {
  assert.match(
    serverSource,
    /app\.post\('\/api\/internal\/prompt-number-authority\/refresh', requireLocalhostStrict, \(_req, res\) => \{[\s\S]*?getRelayStatus,[\s\S]*?configurePromptNumberAuthority: _configurePromptNumberAuthority/s,
  );
});

test('both successful primary writes await the server refresh before returning', () => {
  const bootstrap = sourceBetween(electronSource, 'async function _bootstrapPromptNumberPrimaryIfSingleNode', '\n}\n\nasync function _preflightPromptNumberAuthorityHandoff');
  const setPrimary = sourceBetween(electronSource, "ipcMain.handle('sivants:setPrimaryNode'", "\nipcMain.handle('sivants:renameNode'");

  assert.match(bootstrap, /promptNumberAuthorityNodeId = candidate;[\s\S]*?await _refreshPromptNumberAuthorityRuntime\(\)/);
  assert.match(setPrimary, /promptNumberAuthorityNodeId = cleanId\.toLowerCase\(\);[\s\S]*?await _refreshPromptNumberAuthorityRuntime\(\)/);
});
