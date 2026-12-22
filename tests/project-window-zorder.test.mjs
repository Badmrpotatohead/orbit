import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const floatingWindowsPath = path.join(projectRoot, 'src/modules/floating-windows.js');
const dashboardPath = path.join(projectRoot, 'src/dashboard.html');

const floatingWindowsSrc = fs.readFileSync(floatingWindowsPath, 'utf8');
const dashboardSrc = fs.readFileSync(dashboardPath, 'utf8');

function extractFn(src, name) {
  const re = new RegExp(`\\bfunction\\s+${name}\\s*\\(`, 'g');
  const match = re.exec(src);
  if (!match) throw new Error(`Function ${name} not found`);
  const sigOpenIdx = src.indexOf('(', match.index);
  if (sigOpenIdx < 0) throw new Error(`Function ${name} signature not found`);
  let parenDepth = 0;
  let sigCloseIdx = -1;
  for (let i = sigOpenIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        sigCloseIdx = i;
        break;
      }
    }
  }
  if (sigCloseIdx < 0) throw new Error(`Function ${name} signature end not found`);
  const openIdx = src.indexOf('{', sigCloseIdx);
  if (openIdx < 0) throw new Error(`Function ${name} body not found`);
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i++];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  return src.slice(match.index, i);
}

function loadWindowOpeners() {
  let uuidSeq = 0;
  const state = {
    windows: [],
    statuses: [
      { slug: 'cindershield', project: 'Cindershield' },
      { slug: 'other', project: 'Other Project' },
    ],
    activeWindowId: 'other-win',
    nextZIndex: 301,
  };
  const sandbox = {
    state,
    WINDOW_Z_MIN: 100,
    WINDOW_Z_MAX: 9500,
    SINGLETON_TYPES: [],
    uuid() {
      uuidSeq += 1;
      return `win-${uuidSeq}`;
    },
    findWindow: (winId) => state.windows.find((w) => w.id === winId) || null,
    _findExistingProjectDetailWindow() {
      return null;
    },
    // openWindow() consults the explicitly-closed set when pruning persisted
    // windows; no project is user-closed in these z-order scenarios.
    isProjectExplicitlyClosed() {
      return false;
    },
    focusWindowCalls: [],
    focusWindow(winId) {
      sandbox.focusWindowCalls.push(winId);
      state.activeWindowId = winId;
    },
    renderAllWindowsCalls: 0,
    renderAllWindows() {
      sandbox.renderAllWindowsCalls += 1;
    },
    saveLayoutDebouncedCalls: 0,
    saveLayoutDebounced() {
      sandbox.saveLayoutDebouncedCalls += 1;
    },
    _animateWindowOpenCalls: [],
    _animateWindowOpen(winId) {
      sandbox._animateWindowOpenCalls.push(winId);
    },
    _getProjectWindowGeometry() {
      return null;
    },
    document: {
      getElementById(id) {
        if (id === 'workspace') return { offsetWidth: 1280, offsetHeight: 800 };
        return null;
      },
    },
    loadChatStateForActiveTab() {},
    openSidebarDrawer() {},
    allocateWindowZIndex() {
      const maxZ = state.windows.reduce((max, win) => Math.max(max, Number(win.zIndex) || 100), 100);
      const next = Math.max(state.nextZIndex, maxZ + 1);
      state.nextZIndex = next + 1;
      return next;
    },
    setTimeoutQueue: [],
    setTimeout(fn, delay) {
      sandbox.setTimeoutQueue.push({ fn, delay });
      return sandbox.setTimeoutQueue.length;
    },
    clearTimeout() {},
    _pdBrowserWebviews: new Map(),
    _pdBrowserNormalizeUrl(url) {
      return url;
    },
    _pdBrowserCreateWebview() {},
    _pdBrowserRender() {},
    _pdBrowserSetErrorState() {},
    _pdBrowserSetCrashState() {},
    _pdBrowserEnsureBounds() {},
    pdKey(winId, instanceId) {
      return `${winId}::${instanceId}`;
    },
    ensurePdTabs(tab) {
      if (!tab.pdTabs) {
        tab.pdTabs = [{ instanceId: 'browser_1', type: 'browser', label: 'Browser' }];
      }
      if (!tab.pdTab) tab.pdTab = 'browser_1';
    },
  };

  const openWindowSrc = extractFn(floatingWindowsSrc, 'openWindow');
  const pdBrowserOpenUrlSrc = extractFn(dashboardSrc, 'pdBrowserOpenUrl');

  vm.runInNewContext(`${openWindowSrc}\n${pdBrowserOpenUrlSrc}`, sandbox, {
    filename: 'project-window-zorder-sandbox.js',
  });

  return sandbox;
}

function drainTimers(sandbox) {
  while (sandbox.setTimeoutQueue.length > 0) {
    const { fn } = sandbox.setTimeoutQueue.shift();
    fn();
  }
}

test('background project window creation stays behind the active window across deferred ticks', () => {
  const sandbox = loadWindowOpeners();
  sandbox.state.windows = [
    {
      id: 'background-win',
      x: 40,
      y: 40,
      width: 500,
      height: 400,
      zIndex: 180,
      minimized: false,
      maximized: false,
      activeTab: 0,
      tabs: [{ id: 'bg-tab', type: 'credits', label: 'Credits' }],
    },
    {
      id: 'other-win',
      x: 80,
      y: 80,
      width: 520,
      height: 420,
      zIndex: 300,
      minimized: false,
      maximized: false,
      activeTab: 0,
      tabs: [{ id: 'other-tab', type: 'projects', label: 'Projects' }],
    },
  ];
  sandbox.state.activeWindowId = 'other-win';

  sandbox.pdBrowserOpenUrl('cindershield', 'http://localhost:3030', { focus: false });
  assert.equal(sandbox.focusWindowCalls.length, 0);
  assert.equal(sandbox.state.activeWindowId, 'other-win');

  drainTimers(sandbox);

  const projectWin = sandbox.state.windows.find((w) => w.tabs.some((t) => t.type === 'project-detail' && t.project === 'cindershield'));
  assert.ok(projectWin, 'background project window should be created');
  assert.equal(sandbox.state.activeWindowId, 'other-win');
  assert.equal(sandbox.focusWindowCalls.length, 0);
  assert.ok(projectWin.zIndex < 300, `expected background project window to stay behind the active window, got ${projectWin.zIndex}`);
  assert.ok(sandbox.renderAllWindowsCalls >= 2, 'initial open and deferred browser wiring should both render');
});
