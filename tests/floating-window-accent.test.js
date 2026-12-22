import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const floatingWindowsSrc = readFileSync(resolve(projectRoot, 'src/modules/floating-windows.js'), 'utf8');
const dashboardSrc = readFileSync(resolve(projectRoot, 'src/dashboard.html'), 'utf8');

function extractFn(src, name) {
  const re = new RegExp(`\\bfunction\\s+${name}\\s*\\(`, 'g');
  const match = re.exec(src);
  if (!match) throw new Error(`Function ${name} not found`);
  const openIdx = src.indexOf('{', match.index);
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

function makeResolver(state) {
  const src = extractFn(floatingWindowsSrc, '_resolveProjectWindowAccent');
  return new Function('state', `${src}; return _resolveProjectWindowAccent;`)(state);
}

function makeSyncer(state, document) {
  const src = extractFn(dashboardSrc, '_syncPendingWindowAccents');
  return new Function('state', 'document', `${src}; return _syncPendingWindowAccents;`)(state, document);
}

test('_resolveProjectWindowAccent keeps gray fallback pending until a project color exists', () => {
  const resolveAccent = makeResolver({ statuses: [] });
  const projectWin = { tabs: [{ type: 'project-detail', project: 'alpha' }], activeTab: 0 };

  assert.deepEqual(resolveAccent(projectWin), {
    color: '#6B7280',
    pending: true,
    resolved: false,
  });

  const missingProjectAccent = makeResolver({
    statuses: [{ slug: 'beta', color: '#ff00ff' }],
  });

  assert.deepEqual(missingProjectAccent(projectWin), {
    color: '#6B7280',
    pending: false,
    resolved: false,
  });

  const pendingAccent = makeResolver({
    statuses: [{ slug: 'alpha' }],
  });

  assert.deepEqual(pendingAccent(projectWin), {
    color: '#6B7280',
    pending: true,
    resolved: false,
  });

  const resolvedAccent = makeResolver({
    statuses: [{ slug: 'alpha', color: '#123456' }],
  });

  assert.deepEqual(resolvedAccent(projectWin), {
    color: '#123456',
    pending: false,
    resolved: true,
  });
});

test('_syncPendingWindowAccents preserves pending markers until a project color is available', () => {
  const dom = new JSDOM(
    '<!DOCTYPE html><html><body><div id="win-1" data-pending-color="1"><div class="win-titlebar"></div></div></body></html>',
    { runScripts: 'outside-only' },
  );
  const state = {
    statuses: [{ slug: 'alpha' }],
    windows: [{ id: '1', tabs: [{ type: 'project-detail', project: 'alpha' }], activeTab: 0 }],
  };

  const syncPendingWindowAccents = makeSyncer(state, dom.window.document);
  const winEl = dom.window.document.getElementById('win-1');
  const titlebar = winEl.querySelector('.win-titlebar');

  syncPendingWindowAccents();
  assert.equal(winEl.hasAttribute('data-pending-color'), true);
  assert.equal(titlebar.classList.contains('proj-color-titlebar'), false);
  // #7108 themed the gray fallback: --theme-longtail-dec382a342 is #6B7280 in the light theme.
  assert.equal(titlebar.style.backgroundColor, 'var(--theme-longtail-dec382a342)');

  state.statuses[0].color = '#123456';
  syncPendingWindowAccents();
  assert.equal(winEl.hasAttribute('data-pending-color'), false);
  assert.equal(titlebar.classList.contains('proj-color-titlebar'), true);
  assert.equal(titlebar.style.backgroundColor, 'rgb(18, 52, 86)');
});

test('dashboard disk fallback carries project color metadata when available', () => {
  assert.match(dashboardSrc, /color:\s*proj\.color/);
  assert.match(dashboardSrc, /colorIndex:\s*proj\.colorIndex/);
});
