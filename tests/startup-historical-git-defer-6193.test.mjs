import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { scanCanonicalWorktreeDriftsSequentially } from '../src/startup-background-git.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('startup critical path contains no all-project historical Git audit', () => {
  const queueReady = serverSource.indexOf('_bootMarks.initQueue =');
  const appMounted = serverSource.indexOf('_bindFirstApp.use(app);', queueReady);

  assert.ok(queueReady >= 0, 'queue initialization marker must exist');
  assert.ok(appMounted > queueReady, 'full application mount must follow queue initialization');

  const criticalPath = serverSource.slice(queueReady, appMounted);
  assert.doesNotMatch(criticalPath, /detectCanonicalWorktreeDrift\s*\(/);
});

test('canonical drift discovery is not replayed automatically after every restart', () => {
  assert.doesNotMatch(serverSource, /['"]canonical worktree drift audit['"]/);
  assert.doesNotMatch(serverSource, /scanCanonicalWorktreeDriftsSequentially\s*\(/);
});

test('many-project drift inspection never fans out Git work', async () => {
  const projects = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [
    `project-${index}`,
    { path: `C:/repos/project-${index}` },
  ]));
  let active = 0;
  let maxActive = 0;
  let waits = 0;

  const result = await scanCanonicalWorktreeDriftsSequentially({
    projects,
    delayMs: 1,
    wait: async () => { waits += 1; },
    inspect: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return { files: 1 };
    },
  });

  assert.deepEqual(result, { inspected: 64, failures: 0, files: 64 });
  assert.equal(maxActive, 1);
  assert.equal(waits, 63);
});

test('one failed drift inspection does not prevent remaining projects', async () => {
  const visited = [];
  const logged = [];
  const result = await scanCanonicalWorktreeDriftsSequentially({
    projects: {
      orbit: { path: 'C:/repos/orbit' },
      broken: { path: 'C:/repos/broken' },
      worldgen: { path: 'C:/repos/worldgen' },
    },
    delayMs: 0,
    inspect: async ({ project }) => {
      visited.push(project);
      if (project === 'broken') throw new Error('probe failed');
      return { files: 2 };
    },
    log: message => logged.push(message),
  });

  assert.deepEqual(visited, ['orbit', 'broken', 'worldgen']);
  assert.deepEqual(result, { inspected: 3, failures: 1, files: 4 });
  assert.match(logged[0], /project=broken error=probe failed/);
});
