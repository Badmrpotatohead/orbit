import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createPluginBridge, readHostTheme, observeHostTheme, PLUGIN_THEME_TOKENS } from '../src/modules/plugin-bridge.js';

test('theme load, request and change use only registered iframe windows, including opaque origins', async () => {
  let reads = 0;
  let mode = 'light';
  const received = [];
  const source = { postMessage: (data, target) => received.push({ data, target }) };
  const stranger = { postMessage: () => assert.fail('unregistered window received a theme') };
  const bridge = createPluginBridge({ getTheme: () => { reads++; return { mode, tokens: { '--parchment-surface': '#fff' } }; } });
  await bridge.handleMessage({ source: stranger, origin: 'http://localhost:3000', data: { type: 'orbit:theme-request', pluginId: 'apollo' } });
  assert.equal(reads, 0);
  bridge.registerPanel('apollo', source);
  assert.deepEqual(received[0], { data: { type: 'orbit:theme', mode: 'light', tokens: { '--parchment-surface': '#fff' } }, target: '*' });
  await bridge.handleMessage({ source, origin: 'null', data: { type: 'orbit:theme-request' } });
  assert.equal(received.length, 2);
  mode = 'dark';
  bridge.broadcastTheme();
  assert.equal(received.at(-1).data.mode, 'dark');
  bridge.registerPanel('apollo', source); // Tray re-registers after iframe load.
  assert.equal(received.length, 4);
  bridge.unregisterByWindow(source);
  await bridge.handleMessage({ source, data: { type: 'orbit:theme-request' } });
  bridge.broadcastTheme();
  assert.equal(received.length, 4);
});

test('theme requests never invoke privileged bridge handlers or weaken their source scope', async () => {
  const calls = [];
  const received = [];
  const source = { postMessage: data => received.push(data) };
  const bridge = createPluginBridge({ getTheme: () => ({ mode: 'light', tokens: {} }),
    getSecret: id => { calls.push(id); return 'test-value'; } });
  bridge.registerPanel('apollo', source);
  await bridge.handleMessage({ source: {}, data: { type: 'plugin:getSecret', pluginId: 'apollo', key: 'key' } });
  await bridge.handleMessage({ source, data: { type: 'orbit:theme-request', key: 'key' } });
  assert.deepEqual(calls, []);
  await bridge.handleMessage({ source, data: { type: 'plugin:getSecret', pluginId: 'other', key: 'key', requestId: 3 } });
  assert.deepEqual(calls, ['apollo']);
  assert.equal(received.at(-1).type, 'plugin:response');
  assert.equal(received.at(-1).requestId, 3);
});

test('theme snapshot reads the real Orbit light/dark palette and reacts to host and system changes', async () => {
  const css = readFileSync(new URL('../src/theme-tokens.css', import.meta.url), 'utf8');
  const dom = new JSDOM('<!doctype html><html class="light"><head></head><body></body></html>');
  try {
    const style = dom.window.document.createElement('style');
    style.textContent = css;
    dom.window.document.head.append(style);
    const root = dom.window.document.documentElement;
    const light = readHostTheme(dom.window);
    assert.equal(light.mode, 'light');
    assert.equal(light.tokens['--parchment-surface'], '#ffffff');
    assert.deepEqual(Object.keys(light.tokens).sort(), [...PLUGIN_THEME_TOKENS].sort());
    let mediaListener;
    let removed;
    dom.window.matchMedia = () => ({
      addEventListener: (name, fn) => { assert.equal(name, 'change'); mediaListener = fn; },
      removeEventListener: (name, fn) => { removed = fn; },
    });
    const snapshots = [];
    const stop = observeHostTheme(dom.window, { broadcastTheme: () => snapshots.push(readHostTheme(dom.window)) });
    root.className = 'dark';
    root.dataset.themePreference = 'system';
    await Promise.resolve();
    assert.equal(snapshots.at(-1).mode, 'dark');
    assert.notEqual(snapshots.at(-1).tokens['--parchment-surface'], light.tokens['--parchment-surface']);
    // Orbit's resolver updates root after a system event. Snapshot is deferred
    // until listeners complete and therefore uses the rendered result.
    mediaListener();
    root.className = 'light';
    await Promise.resolve();
    assert.equal(snapshots.at(-1).mode, 'light');
    stop();
    assert.equal(removed, mediaListener);
    const count = snapshots.length;
    root.className = 'dark';
    await Promise.resolve();
    assert.equal(snapshots.length, count);
  } finally { dom.window.close(); }
});
