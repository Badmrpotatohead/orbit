import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const windowsSource = readFileSync(new URL('../src/modules/floating-windows.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function functionSource(source, name) {
  const declaration = `function ${name}(`;
  const functionStart = source.indexOf(declaration);
  const start = source.slice(Math.max(0, functionStart - 6), functionStart) === 'async '
    ? functionStart - 6 : functionStart;
  assert.ok(start >= 0, `${name} exists`);
  const open = source.indexOf('{', start);
  let depth = 1;
  let end = open + 1;
  while (depth && end < source.length) {
    if (source[end] === '{') depth++;
    if (source[end] === '}') depth--;
    end++;
  }
  return source.slice(start, end);
}

function classList(...initial) {
  const values = new Set(initial);
  return {
    add: (...classes) => classes.forEach(value => values.add(value)),
    remove: (...classes) => classes.forEach(value => values.delete(value)),
    contains: value => values.has(value),
  };
}

function windowHarness({ hidden = false } = {}) {
  const timers = new Map();
  let nextTimer = 0;
  const events = new Map();
  const canvas = { style: { display: hidden ? 'none' : '' }, getBoundingClientRect: () => hidden || canvas.style.display === 'none' ? { width: 0, height: 0 } : { width: 800, height: 600 } };
  const el = {
    id: 'win-one', style: {}, classList: classList(), offsetHeight: 400,
    getBoundingClientRect: () => canvas.style.display === 'none' || el.style.display === 'none'
      ? { left: 0, top: 0, width: 0, height: 0 }
      : { left: 20, top: 30, width: 500, height: 400 },
    addEventListener: (type, listener) => events.set(type, listener),
    removeEventListener: (type, listener) => { if (events.get(type) === listener) events.delete(type); },
  };
  const win = { id: 'one', minimized: false };
  const state = { windows: [win], activeWindowId: 'one' };
  const document = {
    getElementById: id => id === 'win-one' ? el : null,
    querySelector: selector => selector === '.canvas-zone' ? canvas : { getBoundingClientRect: () => ({ left: 20, top: 600, width: 60, height: 30 }) },
    querySelectorAll: selector => selector === '.orbit-window.window-animating' && el.classList.contains('window-animating') ? [el] : [],
  };
  const context = {
    document, state, window: { matchMedia: () => ({ matches: false }), innerWidth: 1200, innerHeight: 800 },
    MutationObserver: class { observe() {} },
    getComputedStyle: node => ({ display: node.style.display || 'block', transitionDuration: '0.2s', transitionDelay: '0s' }),
    setTimeout: callback => { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearTimeout: id => timers.delete(id),
    findWindow: id => state.windows.find(item => item.id === id),
    applyWindowTransform: (node, _win, transform) => { node.style.transform = transform || 'position'; },
    applyWindowPosition: node => { node.style.transform = 'none'; },
    _formatTranslate: (x, y) => `translate(${x}px, ${y}px)`,
    getActiveProjectDetailTab: () => null,
    renderTaskbar: () => {}, renderAllWindows: () => { el.style.display = ''; },
    focusWindow: () => {}, saveLayoutDebounced: () => {}, loadChatStateForActiveTab: () => {},
    _doCloseWindow: id => { state.windows = state.windows.filter(item => item.id !== id); },
  };
  const shared = windowsSource.slice(windowsSource.indexOf('const WINDOW_ANIMATION_CLASSES'), windowsSource.indexOf('function closeWindow('));
  const api = new Function(...Object.keys(context), `${shared}\n${[
    'minimizeWindow', 'restoreWindow', '_animateWindowOpen',
  ].map(name => functionSource(windowsSource, name)).join('\n')}\nreturn { minimizeWindow, restoreWindow, _animateWindowOpen, healWindowAnimations };`)(...Object.values(context));
  return { ...api, canvas, el, state, timers, runTimers: () => { for (const callback of [...timers.values()]) callback(); } };
}

test('opening in a hidden canvas settles without transitionend and remains clickable', () => {
  const h = windowHarness({ hidden: true });
  h._animateWindowOpen('one');
  assert.equal(h.el.classList.contains('window-animating'), false);
  assert.equal(h.el.style.opacity || '', '');
  assert.equal(h.timers.size, 0);
  h.canvas.style.display = '';
  assert.equal(h.el.classList.contains('window-animating'), false);
});

test('open then minimize and immediate restore settle to one clickable state', async () => {
  const h = windowHarness();
  h._animateWindowOpen('one');
  assert.equal(h.el.classList.contains('window-entering'), true);
  h.minimizeWindow('one');
  assert.equal(h.el.classList.contains('window-entering'), false);
  assert.equal(h.el.classList.contains('window-minimizing'), true);
  await h.restoreWindow('one');
  assert.equal(h.el.classList.contains('window-minimizing'), false);
  assert.equal(h.el.classList.contains('window-restoring'), true);
  h.runTimers();
  assert.equal(h.el.classList.contains('window-animating'), false);
  assert.equal(h.el.classList.contains('window-restoring'), false);
  assert.equal(h.el.style.display, '');
  assert.equal(h.el.style.opacity, '');
  assert.equal(h.state.windows[0].minimized, false);
  assert.equal(h.timers.size, 0);
});

test('returning to a visible canvas clears a stranded animation', () => {
  const h = windowHarness();
  h._animateWindowOpen('one');
  h.canvas.style.display = 'none';
  h.canvas.style.display = '';
  h.healWindowAnimations();
  assert.equal(h.el.classList.contains('window-animating'), false);
  assert.equal(h.timers.size, 0);
});

test('Mission Control finishes all exits after an earlier exit throws', () => {
  const panel = { classList: classList('active') };
  const button = { classList: classList() };
  const canvas = { style: { display: 'none', removeProperty(name) { this[name] = ''; } } };
  const values = new Map([['orbit-top-mode', 'atlas']]);
  const document = {
    querySelectorAll: selector => selector === '.coord-mode-btn' ? [button] : [panel],
    querySelector: () => canvas,
    getElementById: () => button,
  };
  const body = `${functionSource(dashboardSource, 'showMissionControlMode')}; showMissionControlMode(); return { atlas: _atlasModeActive, security: window._securityModeActive };`;
  const result = new Function('document', 'window', 'localStorage', 'requestAnimationFrame', 'console', 'exitSecurityMode', body)(
    document, { _securityModeActive: true }, { setItem: (key, value) => values.set(key, value) }, () => {},
    { error() {} }, () => { throw new Error('exit failed'); },
  );
  assert.equal(result.atlas, false);
  assert.equal(result.security, false);
  assert.equal(panel.classList.contains('active'), false);
  assert.equal(button.classList.contains('active'), true);
  assert.equal(canvas.style.display, '');
  assert.equal(values.get('orbit-top-mode'), 'mission-control');
});

test('opening a project from Atlas exits the full-page mode first', () => {
  const canvas = { style: { display: 'none' } };
  const state = { statuses: [], windows: [], activeWindowId: null };
  let visibleAtOpen = false;
  const body = `${functionSource(windowsSource, '_leaveFullPageModeForProject')}\n${functionSource(windowsSource, 'openOrFocusProjectWindowBySlug')}\nopenOrFocusProjectWindowBySlug('demo');`;
  new Function('document', 'window', 'state', 'forgetExplicitlyClosedProject', 'openWindow', body)(
    { querySelector: () => canvas }, { showMissionControlMode: () => { canvas.style.display = ''; } }, state, () => {},
    () => { visibleAtOpen = canvas.style.display !== 'none'; },
  );
  assert.equal(visibleAtOpen, true);
});

test('focusing an already active project from Atlas does not minimize it', () => {
  const canvas = { style: { display: 'none' } };
  const state = { statuses: [], windows: [{ id: 'one', minimized: false, tabs: [{ type: 'project-detail', project: 'demo' }] }], activeWindowId: 'one' };
  let focused = 0;
  let minimized = 0;
  const body = `${functionSource(windowsSource, '_leaveFullPageModeForProject')}\n${functionSource(windowsSource, 'openOrFocusProjectWindowBySlug')}\nopenOrFocusProjectWindowBySlug('demo');`;
  new Function('document', 'window', 'state', 'forgetExplicitlyClosedProject', 'focusWindow', 'minimizeWindow', body)(
    { querySelector: () => canvas }, { showMissionControlMode: () => { canvas.style.display = ''; } }, state, () => {},
    () => { focused++; }, () => { minimized++; },
  );
  assert.equal(focused, 1);
  assert.equal(minimized, 0);
});

test('restoring an unavailable or failed saved mode falls back to Mission Control', () => {
  const values = new Map([['orbit-top-mode', 'atlas']]);
  let fallbackCount = 0;
  const restore = new Function(
    'document', 'localStorage', 'requestAnimationFrame', 'console', 'enterAtlasMode', 'showMissionControlMode',
    `${functionSource(dashboardSource, 'restoreOrbitTopMode')}; restoreOrbitTopMode();`,
  );
  const storage = { getItem: key => values.get(key) };
  const frame = callback => callback();
  const logger = { error() {} };
  const fallback = () => { fallbackCount++; };
  restore({ getElementById: () => null }, storage, frame, logger, () => {}, fallback);
  const panel = { classList: classList() };
  restore({ getElementById: () => panel }, storage, frame, logger, () => { throw new Error('entry failed'); }, fallback);
  assert.equal(fallbackCount, 2);
});
