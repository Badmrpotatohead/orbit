import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  createRelayMoveProjectRemoteCache,
  RELAY_MOVE_PROJECT_REMOTE_TTL_MS,
} from '../src/relay-move-project-remote-cache.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const server = readFileSync(join(repoRoot, 'src/server.js'), 'utf8');

test('concurrent move-target lookups share one worker git lookup per project path', async () => {
  let lookupCount = 0;
  let finishLookup;
  const cache = createRelayMoveProjectRemoteCache({
    lookup: () => {
      lookupCount += 1;
      return new Promise(resolve => { finishLookup = resolve; });
    },
  });

  const requests = Array.from({ length: 20 }, () => cache.get('C:/projects/Orbit'));
  assert.equal(lookupCount, 1);
  finishLookup('git@github.com:Example/Orbit.git');
  assert.deepEqual(await Promise.all(requests), Array(20).fill('github.com/example/orbit'));
  assert.equal(lookupCount, 1);
  assert.equal(RELAY_MOVE_PROJECT_REMOTE_TTL_MS, 10 * 60 * 1000);
});

test('move-target resolver has no synchronous subprocess path and awaits the worker cache', () => {
  const start = server.indexOf('async function _relayMoveTargetsForRow(row) {');
  assert.notEqual(start, -1);
  const end = server.indexOf('\n  }\n\n  app.get(\'/api/prompts/:id/move-targets\'', start);
  assert.notEqual(end, -1);
  const resolver = server.slice(start, end);
  assert.doesNotMatch(resolver, /execFileSync|spawnSync|execSync/);
  assert.match(resolver, /await _relayMoveProjectRemoteCache\.get\(localProject\?\.path\)/);

  const routeStart = server.indexOf("app.get('/api/prompts/:id/move-targets'");
  const routeEnd = server.indexOf("app.get('/api/prompts/:id/move-preflight'", routeStart);
  const route = server.slice(routeStart, routeEnd);
  assert.match(route, /async \(req, res\)/);
  assert.match(route, /targets: await _relayMoveTargetsForRow\(row\)/);
});

test('move POST awaits target resolution and passes the normalized remote into the move', () => {
  const routeStart = server.indexOf("app.post('/api/prompts/:id/move-to-node'");
  const routeEnd = server.indexOf("app.post('/relay/send'", routeStart);
  const route = server.slice(routeStart, routeEnd);
  assert.match(route, /const target = \(await _relayMoveTargetsForRow\(row\)\)\.find/);
  assert.match(route, /_relayPromptMove\.startMove\([\s\S]*?projectRemote: target\.projectRemote \|\| null/);
  assert.ok(route.indexOf('await _relayMoveTargetsForRow') < route.indexOf('_relayPromptMove.startMove'));
});
