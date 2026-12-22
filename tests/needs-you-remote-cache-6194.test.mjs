// Prompt #6194 — remote-backup visibility must stay off the Needs You poll hot path.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createNeedsYouRemoteCache } from '../src/needs-you-remote-cache.js';
import { inspectProjectRemoteBackup } from '../src/needs-you-remote-inspection.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';

function git(cwd, args) { return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }); }
function initRepo(root) { git(root, ['init', '-q', '-b', 'main']); git(root, ['config', 'user.email', 'test@orbit.local']); git(root, ['config', 'user.name', 'Orbit Test']); writeFileSync(join(root, 'file.txt'), 'base\n'); git(root, ['add', '--', 'file.txt']); git(root, ['commit', '--no-verify', '-qm', 'base']); }

test('#6194 distinguishes no remote, unreachable remote, and healthy remote', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-needs-you-remote-'));
  try {
    const noRemote = join(root, 'no-remote'); const unreachable = join(root, 'unreachable'); const healthy = join(root, 'healthy'); const bare = join(root, 'bare.git');
    for (const repo of [noRemote, unreachable, healthy]) { mkdirSync(repo); initRepo(repo); }
    git(unreachable, ['remote', 'add', 'origin', join(root, 'missing.git')]); git(root, ['init', '--bare', '-q', bare]); git(healthy, ['remote', 'add', 'origin', bare]);
    assert.equal(inspectProjectRemoteBackup({ project: { path: noRemote } }).state, 'no-remote');
    assert.equal(inspectProjectRemoteBackup({ project: { path: unreachable } }).state, 'unreachable-remote');
    assert.equal(inspectProjectRemoteBackup({ project: { path: healthy } }).state, 'healthy-remote');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#6194 warm remote projection does not re-run inspection and local-only is silent', async () => {
  let calls = 0; const projects = { tracked: { path: process.cwd() }, local: { path: process.cwd(), gitPublish: { mode: 'disabled' } } };
  const cache = createNeedsYouRemoteCache({ inspectProject: async () => { calls += 1; return { hasCommit: true, hasRemote: false, reachable: false, state: 'no-remote' }; }, signatureForProject: () => 'stable' });
  try { cache.inspectProjects(projects); await cache.waitForIdle(); const warm = cache.inspectProjects(projects); assert.equal(calls, 1); assert.equal(warm.remoteStatusByProject.tracked.state, 'no-remote'); assert.equal(warm.remoteStatusByProject.local.state, 'local-only'); } finally { cache.dispose(); }
});

test('#6194 a remote configuration signature change invalidates the cached result', async () => {
  let calls = 0; let signature = 'without-remote';
  const cache = createNeedsYouRemoteCache({ inspectProject: async () => ({ hasCommit: true, hasRemote: ++calls > 1, reachable: calls > 1, state: calls > 1 ? 'healthy-remote' : 'no-remote' }), signatureForProject: () => signature });
  try {
    cache.inspectProjects({ fixture: { path: process.cwd() } }); await cache.waitForIdle();
    signature = 'with-remote'; cache.inspectProjects({ fixture: { path: process.cwd() } }); await cache.waitForIdle();
    assert.equal(calls, 2); assert.equal(cache.inspectProjects({ fixture: { path: process.cwd() } }).remoteStatusByProject.fixture.state, 'healthy-remote');
  } finally { cache.dispose(); }
});

test('#6530 a suppressed remote incident disappears and an actionless remote warning stays in diagnostics', () => {
  const incident = (id, project, suppressed = false) => ({ id, project, condition_id: 'missing-reachable-remote', instance_key: `project:${project}`, entity: project, diagnosis: 'No remote', alarmed_at: '2026-08-10T00:00:00.000Z', suppressed_at: suppressed ? '2026-08-10T01:00:00.000Z' : null });
  const inventory = buildNeedsYouInventory({ incidents: [incident(1, 'worldgen', true), incident(2, 'qubic')] });
  assert.deepEqual(inventory.needsYou, []);
  assert.deepEqual(inventory.reference.map(item => item.project), ['qubic']);
});

test('cold remote inspection is capped at two concurrent projects', async t => {
  let active = 0; let peak = 0; let calls = 0;
  const cache = createNeedsYouRemoteCache({
    maxConcurrency: 2,
    signatureForProject: () => 'stable',
    inspectProject: async () => {
      calls += 1; active += 1; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return { state: 'no-commit', hasCommit: false, reachable: false };
    },
  });
  t.after(() => cache.dispose());
  cache.inspectProjects(Object.fromEntries(Array.from({ length: 40 }, (_, index) => [
    `project-${index}`, { path: join(process.cwd(), `fixture-${index}`) },
  ])));
  await cache.waitForIdle();
  assert.equal(calls, 40);
  assert.ok(peak <= 2, `expected at most two concurrent inspections, saw ${peak}`);
});
