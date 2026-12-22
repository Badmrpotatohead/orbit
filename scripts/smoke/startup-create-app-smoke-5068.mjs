import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const isolatedOrbitDir = process.env.ORBIT_CONFIG_DIR;
assert.ok(isolatedOrbitDir, 'Electron smoke wrapper must provide an isolated ORBIT_CONFIG_DIR');
process.env.ORBIT_SANDBOX = '1';
const unhandled = [];
const onUnhandled = reason => unhandled.push(reason);
process.on('unhandledRejection', onUnhandled);
let server;

try {
  mkdirSync(isolatedOrbitDir, { recursive: true });
  const projectsRoot = join(isolatedOrbitDir, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  // createApp consults the canonical disk config for prompt-number authority.
  // Keep that read inside this disposable sandbox instead of allowing the
  // sandbox projects-root guard to reject a missing launcher config.
  writeFileSync(join(isolatedOrbitDir, 'config.json'), JSON.stringify({
    projectsRoot,
    projects: {},
    settings: {
      port: 0,
      requireQueueApproval: true,
      promptReview: { enabled: false },
      remoteMcpDevBypass: { enabled: false },
    },
    modelTiers: {},
  }, null, 2));
  const { initQueue } = await import('../../src/queue.js');
  const { createApp } = await import('../../src/server.js');
  await initQueue();
  const app = await createApp({
    projectsRoot,
    projects: {},
    settings: { port: 0, requireQueueApproval: true, promptReview: { enabled: false }, remoteMcpDevBypass: { enabled: false } },
    modelTiers: {},
  });
  assert.equal(typeof app, 'function');
  const routePaths = [];
  const walk = stack => {
    for (const layer of stack || []) {
      if (layer.route?.path) routePaths.push(layer.route.path);
      if (layer.handle?.stack) walk(layer.handle.stack);
    }
  };
  walk(app.router?.stack || app._router?.stack);
  assert.ok(routePaths.includes('/api/health'));
  assert.ok(routePaths.includes('/api/prompts/:id/clean-worktree-resolution'));
  assert.ok(routePaths.some(path => String(path).includes('queue')));

  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.on('error', reject);
  });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  assert.equal(response.ok, true);
  assert.equal(typeof await response.json(), 'object');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  console.log(JSON.stringify({ ok: true, smoke: 'startup-create-app-5068', electronCompatible: true }));
} finally {
  process.off('unhandledRejection', onUnhandled);
  if (server) await new Promise(resolve => server.close(resolve));
}

// createApp owns production watchers/timers. This is an isolated smoke process,
// so exit after every assertion and cleanup has completed.
process.exit(0);
