import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const dashboard = readFileSync(join(process.cwd(), 'src/dashboard.html'), 'utf8');
const mode = readFileSync(join(process.cwd(), 'src/modules/triage-mode.js'), 'utf8');
const css = readFileSync(join(process.cwd(), 'src/modules/triage-mode.css'), 'utf8');

function fixture() {
  const dom = new JSDOM(`<!doctype html><main class="canvas-zone"></main>
    <button class="coord-mode-btn active" id="coord-mode-btn-mc"></button>
    <button class="coord-mode-btn" id="coord-mode-btn-triage"></button>
    <main id="triage-mode-panel"></main>
    <div id="drawer-backdrop"></div><div id="apd-backdrop"></div>
    <div id="global-browser-overlay"></div><div id="right-panel-overlay"></div>`,
    { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const calls = [];
  let subscriber;
  dom.window.ResizeObserver = class { observe() {} disconnect() {} };
  dom.window.orbit = { triage: {
    getState: async () => ({ canGoBack: true, canGoForward: false }),
    show: async (bounds) => { calls.push(['show', bounds]); subscriber?.({ loading: false, canGoBack: true, canGoForward: false }); },
    hide: async () => { calls.push(['hide']); },
    navigate: async (options) => {
      calls.push(['navigate', options]);
      return { loading: true, error: null };
    },
    onState: (callback) => { subscriber = callback; return () => { subscriber = undefined; }; },
  } };
  dom.window.showMissionControlMode = () => {};
  dom.window.eval(mode);
  const originalRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
  dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
    return this.id === 'triage-mode-view' ? { left: 42, top: 61, width: 700, height: 510 } : originalRect.call(this);
  };
  return { dom, calls, window: dom.window, document: dom.window.document };
}

const frame = () => new Promise((resolve) => setTimeout(resolve, 25));

test('Triage is a persistent mode with Orbit chrome', () => {
  assert.match(dashboard, /id="coord-mode-btn-triage" onclick="enterTriageMode\(\)"/);
  assert.match(dashboard, /triage: \['triage-mode-panel', \(\) => enterTriageMode\(\)\]/);
  assert.match(dashboard, /<script src="modules\/triage-mode\.js"><\/script>/);
  assert.match(css, /#triage-mode-panel\.active\s*\{\s*display:\s*flex/);
  assert.doesNotMatch(mode, /iframe|localStorage\.setItem\([^\n]*link/i);
});

test('Pipeline opening and resizing reserves space without unloading Triage', async () => {
  const { dom, calls, window, document } = fixture();
  try {
    const panel = document.getElementById('triage-mode-panel');
    panel.getBoundingClientRect = () => ({ left: 42, right: 1024, top: 0, bottom: 600, width: 982, height: 600 });
    const rail = document.getElementById('right-panel-overlay');
    let width = 400;
    Object.defineProperty(rail, 'offsetWidth', { get: () => width });
    rail.style.right = '24px';
    window.enterTriageMode();
    await frame();
    rail.classList.add('open');
    await frame();
    assert.equal(panel.style.getPropertyValue('--triage-available-width'), '558px');
    width = 500;
    rail.style.width = '500px';
    await frame();
    assert.equal(panel.style.getPropertyValue('--triage-available-width'), '458px');
    assert.equal(calls.filter(([action]) => action === 'hide').length, 0);
    rail.classList.remove('open');
    rail.dispatchEvent(new window.Event('transitionend'));
    await frame();
    assert.equal(panel.style.getPropertyValue('--triage-available-width'), '982px');
  } finally { dom.window.close(); }
});

test('enter, blocker, and exit control the native view without reloading it', async () => {
  const { dom, calls, window, document } = fixture();
  try {
    window.enterTriageMode();
    await frame();
    assert.equal(document.getElementById('triage-mode-panel').classList.contains('active'), true);
    assert.equal(window.localStorage.getItem('orbit-top-mode'), 'triage');
    assert.ok(calls.some(([action, bounds]) => action === 'show' && bounds.width === 700));
    await frame();
    assert.equal(calls.filter(([action]) => action === 'show').length, 1, 'native state emission must not cause repeated show calls');
    document.getElementById('drawer-backdrop').classList.add('visible');
    await frame();
    assert.ok(calls.some(([action]) => action === 'hide'));
    document.getElementById('drawer-backdrop').classList.remove('visible');
    await frame();
    assert.ok(calls.filter(([action]) => action === 'show').length >= 2);
    window.exitTriageMode();
    assert.equal(window.localStorage.getItem('orbit-top-mode'), 'mission-control');
    assert.equal(document.getElementById('triage-mode-panel').classList.contains('active'), false);
  } finally { dom.window.close(); }
});

test('Connect Triage sends only a narrow navigation action', async () => {
  const { dom, calls, window, document } = fixture();
  try {
    window.enterTriageMode();
    document.getElementById('triage-mode-connect').click();
    await frame();
    assert.ok(calls.some(([action, options]) => action === 'navigate' && options.action === 'connect' && Object.keys(options).length === 1));
    assert.equal(document.querySelector('input, form'), null);
  } finally { dom.window.close(); }
});

test('an Orbit modal without an ARIA role still covers the native inbox', async () => {
  const { dom, calls, window, document } = fixture();
  try {
    window.enterTriageMode();
    await frame();
    const modal = document.createElement('div');
    modal.id = 'modal';
    modal.getBoundingClientRect = () => ({ left: 100, top: 100, right: 500, bottom: 500, width: 400, height: 400 });
    document.body.append(modal);
    await frame();
    assert.equal(calls.at(-1)[0], 'hide');
    modal.hidden = true;
    await frame();
    assert.equal(calls.at(-1)[0], 'show');
  } finally { dom.window.close(); }
});
