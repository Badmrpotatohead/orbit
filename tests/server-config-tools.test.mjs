import assert from 'node:assert/strict';
import test from 'node:test';

import { registerServerConfigEntry, unregisterServerConfigEntry } from '../src/server-config.js';

const PROJECT_ROOT = 'C:\\Sivants Projects\\Orbit';

function makeHarness(initialServers = []) {
  let diskConfig = {
    projects: {
      orbit: {
        path: PROJECT_ROOT,
        servers: initialServers,
      },
    },
  };
  const liveConfig = JSON.parse(JSON.stringify(diskConfig));
  const events = [];
  return {
    liveConfig,
    events,
    load: () => JSON.parse(JSON.stringify(diskConfig)),
    save: (nextConfig) => {
      diskConfig = JSON.parse(JSON.stringify(nextConfig));
    },
    emit: (event) => events.push(event),
    get diskConfig() {
      return diskConfig;
    },
  };
}

test('registerServerConfigEntry rejects duplicates unless overwrite is true', () => {
  const h = makeHarness([{ name: 'web', command: 'npm run dev', port: 3000, cwd: '.' }]);

  assert.throws(
    () => registerServerConfigEntry('orbit', { name: 'web', command: 'npm start' }, h),
    /overwrite:true/,
  );

  const result = registerServerConfigEntry('orbit', {
    name: 'web',
    command: 'npm start',
    port: 3001,
    cwd: '.',
    overwrite: true,
  }, { ...h, overwrite: true });

  assert.equal(result.ok, true);
  assert.equal(result.servers.length, 1);
  assert.equal(result.servers[0].command, 'npm start');
  assert.equal(h.liveConfig.projects.orbit.servers[0].command, 'npm start');
});

test('registerServerConfigEntry rejects cwd escaping the project root', () => {
  const h = makeHarness();

  assert.throws(
    () => registerServerConfigEntry('orbit', {
      name: 'escape',
      command: 'npm run dev',
      cwd: '..',
    }, h),
    /cwd must resolve inside the project directory/,
  );
});

test('registerServerConfigEntry warns but writes when a registered server already claims the port', () => {
  const h = makeHarness([{ name: 'api', command: 'npm run api', port: 5173, cwd: '.' }]);

  const result = registerServerConfigEntry('orbit', {
    name: 'web',
    command: 'npm run dev',
    port: 5173,
    cwd: '.',
  }, h);

  assert.equal(result.ok, true);
  assert.equal(result.servers.length, 2);
  assert.deepEqual(result.warnings, ["Port 5173 is already claimed by registered server 'api'."]);
  assert.equal(h.events.at(-1).type, 'server-config-changed');
});

test('unregisterServerConfigEntry refuses running servers and removes stopped entries', () => {
  const h = makeHarness([{ name: 'web', command: 'npm run dev', port: 3000, cwd: '.' }]);

  assert.throws(
    () => unregisterServerConfigEntry('orbit', 'web', {
      ...h,
      getStatuses: () => [{ name: 'web', status: 'running' }],
      removeFromState: () => assert.fail('running server should not be removed from state'),
    }),
    /Stop it before unregistering/,
  );

  let removed = null;
  const result = unregisterServerConfigEntry('orbit', 'web', {
    ...h,
    getStatuses: () => [{ name: 'web', status: 'stopped' }],
    removeFromState: (slug, name) => {
      removed = { slug, name };
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.servers, []);
  assert.deepEqual(removed, { slug: 'orbit', name: 'web' });
  assert.deepEqual(h.liveConfig.projects.orbit.servers, []);
});
