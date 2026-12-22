import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/modules/sse-router.js', import.meta.url), 'utf8');

test('queued SSE events are discarded after a selected-workspace switch', () => {
  let selection = { nodeId: 'main', generation: 0 };
  const frames = [];
  const received = [];
  const context = {
    console, Date, Map, Set, performance: { now: () => 1 },
    requestAnimationFrame: callback => { frames.push(callback); return frames.length; },
    addEventListener: () => {},
    OrbitSelectedWorkspace: {
      capture: () => ({ ...selection }),
      snapshot: () => ({ ...selection }),
      isCurrent: captured => captured.nodeId === selection.nodeId && captured.generation === selection.generation,
    },
  };
  context.globalThis = context;
  vm.runInNewContext(`${source}\nglobalThis.router = _sseRouter;`, context);
  context.router.on('queue-updated', event => received.push(event));
  context.router._dispatch({ type: 'queue-updated', project: 'orbit', workspaceNodeId: 'main' });
  selection = { nodeId: 'mac', generation: 1 };
  frames.shift()();
  assert.equal(received.length, 0);

  context.router._dispatch({ type: 'queue-updated', project: 'orbit', workspaceNodeId: 'mac' });
  selection = { nodeId: 'main', generation: 2 };
  frames.shift()();
  assert.equal(received.length, 0, 'A→B→A in one document must not revive the old batch');
});
