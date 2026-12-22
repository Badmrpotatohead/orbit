import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../electron/preload.cjs', import.meta.url), 'utf8');

test('preload focus bridge replays the latest cycle, unsubscribes, and sends a bounded paint ack', () => {
  const ipcRenderer = new EventEmitter();
  const sent = [];
  ipcRenderer.send = (channel, ...args) => sent.push({ channel, args });
  ipcRenderer.sendSync = () => ({ enabled: false, dsn: '' });
  ipcRenderer.invoke = async () => null;
  const exposed = {};
  const contextBridge = {
    exposeInMainWorld: (name, value) => { exposed[name] = value; },
  };
  const context = {
    console,
    process: { argv: ['electron', '--orbit-version=test', '--orbit-node-name=test-node'], platform: 'win32' },
    require: (specifier) => {
      if (specifier === 'electron') return { contextBridge, ipcRenderer };
      throw new Error(`optional module unavailable: ${specifier}`);
    },
  };
  context.globalThis = context;
  vm.runInNewContext(source, context, { filename: 'preload.cjs' });

  const received = [];
  ipcRenderer.emit('orbit:focus-cycle', {}, { id: 'focus-buffered', mainReceivedAt: 10 });
  const unsubscribe = exposed.orbit.focusCycle.subscribe((payload) => received.push(payload.id));
  assert.deepEqual(received, ['focus-buffered']);

  ipcRenderer.emit('orbit:focus-cycle', {}, { id: 'focus-live', mainReceivedAt: 20 });
  assert.deepEqual(received, ['focus-buffered', 'focus-live']);
  assert.equal(unsubscribe(), true);
  ipcRenderer.emit('orbit:focus-cycle', {}, { id: 'focus-after-unsubscribe' });
  assert.deepEqual(received, ['focus-buffered', 'focus-live']);

  assert.equal(exposed.orbit.focusCycle.markPaintReady('focus-live', {
    rendererNotifiedAt: 21,
    firstFrameAt: 22,
    paintReadyAt: 23,
    ignored: 'not-forwarded',
  }), true);
  assert.equal(sent.at(-1).channel, 'orbit:focus-cycle-stage');
  assert.deepEqual(JSON.parse(JSON.stringify(sent.at(-1).args[0])), {
    id: 'focus-live',
    rendererNotifiedAt: 21,
    firstFrameAt: 22,
    paintReadyAt: 23,
  });
  assert.equal(exposed.orbit.focusCycle.markPaintReady('', {}), false);
});
