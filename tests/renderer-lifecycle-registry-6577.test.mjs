import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
require(path.join(root, 'src', 'modules', 'renderer-lifecycle-registry.js'));
const registry = globalThis.OrbitRendererLifecycleRegistry;

test('Prompt 6577 disposes every owned resource without retaining the owner', () => {
  registry.resetForTests();
  const target = new EventTarget();
  let listenerCalls = 0;
  registry.listen('panel:test', target, 'change', () => { listenerCalls += 1; });
  const calls = { observer: 0, source: 0, worker: 0, port: 0, terminal: 0, addon: 0 };
  registry.observe('panel:test', 'mutation-observer', { disconnect() { calls.observer += 1; } });
  registry.register('panel:test', 'event-source', { close() { calls.source += 1; } });
  registry.register('panel:test', 'worker', { terminate() { calls.worker += 1; } });
  registry.register('panel:test', 'message-port', { close() { calls.port += 1; } });
  registry.register('panel:test', 'terminal', { dispose() { calls.terminal += 1; } });
  registry.register('panel:test', 'terminal-addon', { dispose() { calls.addon += 1; } });
  target.dispatchEvent(new Event('change'));
  assert.equal(listenerCalls, 1);
  const result = registry.dispose('panel:test');
  assert.equal(result.remaining, 0);
  assert.equal(registry.assertOwnerZero('panel:test'), true);
  assert.deepEqual(calls, { observer: 1, source: 1, worker: 1, port: 1, terminal: 1, addon: 1 });
  target.dispatchEvent(new Event('change'));
  assert.equal(listenerCalls, 1);
  assert.equal(registry.snapshot().owners.some((owner) => owner.owner === 'panel:test'), false);
});

test('Prompt 6577 supports suspend, resume, singleton bounds, and once-listener release', () => {
  registry.resetForTests();
  const resource = {
    suspended: 0,
    resumed: 0,
    suspend() { this.suspended += 1; },
    resume() { this.resumed += 1; },
  };
  const first = registry.register('window:test', 'cached-panel-tree', resource, {
    singletonKey: 'body', suspendMethod: 'suspend', resumeMethod: 'resume',
  });
  const second = registry.register('window:test', 'cached-panel-tree', {}, { singletonKey: 'body' });
  assert.equal(first, second);
  assert.equal(registry.suspend('window:test'), true);
  assert.equal(registry.resume('window:test'), true);
  assert.equal(resource.suspended, 1);
  assert.equal(resource.resumed, 1);

  const target = new EventTarget();
  registry.listen('window:test', target, 'ready', () => {}, { once: true });
  assert.equal(registry.snapshot().owners.find((owner) => owner.owner === 'window:test').counts.listener, 1);
  target.dispatchEvent(new Event('ready'));
  assert.equal(registry.snapshot().owners.find((owner) => owner.owner === 'window:test').counts.listener, 0);
  registry.dispose('window:test');
});

test('Prompt 6577 keeps diagnostic history bounded and resource-free after disposal', () => {
  registry.resetForTests();
  for (let index = 0; index < 300; index += 1) {
    const owner = `cycle:${index}`;
    registry.register(owner, 'terminal', { dispose() {} });
    registry.dispose(owner);
  }
  const snapshot = registry.snapshot();
  assert.equal(snapshot.owners.length, 0);
  assert.equal(snapshot.disposedOwners.length, 256);
  assert.ok(snapshot.disposedOwners.every((entry) => !('resource' in entry) && !('ref' in entry)));
});

test('Prompt 6577 production seams and hidden Electron authority are present', () => {
  const dashboard = readFileSync(path.join(root, 'src', 'dashboard.html'), 'utf8');
  const sse = readFileSync(path.join(root, 'src', 'modules', 'sse-router.js'), 'utf8');
  const pipeline = readFileSync(path.join(root, 'src', 'modules', 'pipeline.js'), 'utf8');
  const windows = readFileSync(path.join(root, 'src', 'modules', 'floating-windows.js'), 'utf8');
  const soak = readFileSync(path.join(root, 'scripts', 'performance-recovery-renderer-soak-electron.mjs'), 'utf8');
  const soakBootstrap = readFileSync(path.join(root, 'scripts', 'performance-recovery-renderer-soak-electron.cjs'), 'utf8');
  assert.match(dashboard, /renderer-lifecycle-registry\.js/);
  assert.match(dashboard, /'terminal', term/);
  assert.match(dashboard, /'resize-observer', ro/);
  assert.match(sse, /'sse:global', 'event-source'/);
  assert.match(pipeline, /'pipeline:global', 'animation-frame'/);
  assert.match(pipeline, /'pipeline:global', 'intersection-observer'/);
  assert.match(windows, /OrbitRendererLifecycleRegistry\.dispose\(`window:/);
  assert.match(soak, /new BrowserWindow\(/);
  assert.match(soak, /show: false/);
  assert.match(soak, /better-sqlite3/);
  assert.match(soak, /historyRows/);
  assert.match(soak, /lifecycleCycles/);
  assert.doesNotMatch(soak, /jsdom/i);
  assert.match(soakBootstrap, /performance-recovery-renderer-soak-electron\.mjs/);
});
