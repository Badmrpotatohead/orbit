import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const floatingWindowsSrc = readFileSync(resolve(projectRoot, 'src/modules/floating-windows.js'), 'utf8');
const dashboardCss = readFileSync(resolve(projectRoot, 'src/dashboard.css'), 'utf8');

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

function makeBuildWindowTransform({ workspace = { x: 295, y: 48 } } = {}) {
  const source = [
    extractFn(floatingWindowsSrc, '_snapCssPixel'),
    extractFn(floatingWindowsSrc, '_formatCssPx'),
    extractFn(floatingWindowsSrc, '_formatTranslate'),
    extractFn(floatingWindowsSrc, '_getWindowViewportPosition'),
    extractFn(floatingWindowsSrc, 'buildWindowTransform'),
  ].join('\n');

  return new Function('window', 'getWorkspaceViewportOffset', `${source}; return buildWindowTransform;`)(
    {},
    () => ({ ...workspace, width: 2000, height: 1200 }),
  );
}

function makeWindowPositioningApi({ workspace = { x: 295, y: 48 }, devicePixelRatio = 1 } = {}) {
  const source = [
    extractFn(floatingWindowsSrc, '_snapCssPixel'),
    extractFn(floatingWindowsSrc, '_formatCssPx'),
    extractFn(floatingWindowsSrc, '_formatTranslate'),
    extractFn(floatingWindowsSrc, '_getWindowViewportPosition'),
    extractFn(floatingWindowsSrc, 'buildWindowTransform'),
    extractFn(floatingWindowsSrc, 'applyWindowPosition'),
    extractFn(floatingWindowsSrc, 'applyWindowTransform'),
  ].join('\n');

  return new Function(
    'window',
    'getWorkspaceViewportOffset',
    `${source}; return { applyWindowPosition, applyWindowTransform };`,
  )(
    { devicePixelRatio },
    () => ({ ...workspace, width: 2000, height: 1200 }),
  );
}

function extractCssRule(src, selector) {
  const idx = src.indexOf(selector);
  assert.notEqual(idx, -1, `${selector} rule must exist`);
  const openIdx = src.indexOf('{', idx);
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i++];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  return src.slice(idx, i);
}

test('floating window transform snaps fractional project-window positions to whole CSS pixels', () => {
  const buildWindowTransform = makeBuildWindowTransform({ workspace: { x: 295, y: 48 } });
  const transform = buildWindowTransform({ x: 353.5555419921875, y: 33.55554962158203 });

  assert.equal(transform, 'translate(649px, 82px)');
  assert.doesNotMatch(transform, /translate3d/);
  assert.doesNotMatch(transform, /\.\d+px/);
});

test('floating window transform remains on whole CSS pixels at fractional display scales', () => {
  const buildWindowTransform = makeBuildWindowTransform({ workspace: { x: 295.333, y: 48.444 } });
  const transform = buildWindowTransform({ x: 353.5555419921875, y: 33.55554962158203 });
  const match = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(transform);

  assert.ok(match, `unexpected transform: ${transform}`);
  assert.equal(Number.isInteger(Number(match[1])), true);
  assert.equal(Number.isInteger(Number(match[2])), true);
  assert.doesNotMatch(transform, /translate3d/);
});

test('floating window animation offsets are also whole CSS pixels', () => {
  const source = [
    extractFn(floatingWindowsSrc, '_snapCssPixel'),
    extractFn(floatingWindowsSrc, '_formatCssPx'),
    extractFn(floatingWindowsSrc, '_formatTranslate'),
    extractFn(floatingWindowsSrc, '_getWindowViewportPosition'),
    extractFn(floatingWindowsSrc, 'buildWindowTransform'),
  ].join('\n');
  const buildWindowTransform = new Function('window', 'getWorkspaceViewportOffset', `${source}; return buildWindowTransform;`)(
    {},
    () => ({ x: 0.2, y: 0.7, width: 2000, height: 1200 }),
  );
  const transform = buildWindowTransform({ x: 10.4, y: 20.6 }, 'translate(30px, 41px) scale(0.1)');

  assert.equal(transform, 'translate(11px, 21px) translate(30px, 41px) scale(0.1)');
  assert.doesNotMatch(transform, /translate\([^)]*\.\d+px/);
});

test('idle project windows commit snapped left/top and clear their temporary transform', () => {
  const { applyWindowPosition } = makeWindowPositioningApi();
  const el = { style: {} };

  applyWindowPosition(el, { x: 353.5555419921875, y: 33.55554962158203 });

  assert.deepEqual(el.style, {
    left: '649px',
    top: '82px',
    transform: 'none',
  });
});

test('temporary movement transform hands off to left/top without a coordinate jump', () => {
  const { applyWindowPosition, applyWindowTransform } = makeWindowPositioningApi({
    workspace: { x: 295.333, y: 48.444 },
  });
  const el = { style: {} };
  const win = { x: 353.5555419921875, y: 33.55554962158203 };

  applyWindowTransform(el, win);
  const movingTransform = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(el.style.transform);
  assert.ok(movingTransform, `unexpected movement transform: ${el.style.transform}`);
  const movingViewportPosition = {
    x: Number(el.style.left.slice(0, -2)) + Number(movingTransform[1]),
    y: Number(el.style.top.slice(0, -2)) + Number(movingTransform[2]),
  };

  applyWindowPosition(el, win);
  const restingViewportPosition = {
    x: Number(el.style.left.slice(0, -2)),
    y: Number(el.style.top.slice(0, -2)),
  };

  assert.deepEqual(movingViewportPosition, restingViewportPosition);
  assert.equal(el.style.transform, 'none');
});

test('restored project-window positions stay CSS-pixel snapped across supported zoom factors', () => {
  const persisted = { x: 353.5555419921875, y: 33.55554962158203 };

  for (const devicePixelRatio of [0.9, 1, 1.1]) {
    const { applyWindowPosition } = makeWindowPositioningApi({
      workspace: { x: 295.333, y: 48.444 },
      devicePixelRatio,
    });
    const el = { style: {} };

    applyWindowPosition(el, persisted);

    assert.equal(el.style.left, '649px', `unexpected left at DPR ${devicePixelRatio}`);
    assert.equal(el.style.top, '82px', `unexpected top at DPR ${devicePixelRatio}`);
    assert.equal(el.style.transform, 'none', `unexpected transform at DPR ${devicePixelRatio}`);
  }
});

test('render, restore, and window animations all return settled windows to left/top positioning', () => {
  const renderWindowElement = extractFn(floatingWindowsSrc, 'renderWindowElement');
  const patchWindowShell = extractFn(floatingWindowsSrc, '_patchWindowShell');

  assert.match(renderWindowElement, /applyWindowPosition\(el, win\)/);
  assert.doesNotMatch(renderWindowElement, /applyWindowTransform\(el, win\)/);
  assert.match(patchWindowShell, /applyWindowPosition\(el, win\)/);

  for (const functionName of ['minimizeWindow', 'restoreWindow', '_animateWindowOpen']) {
    const lifecycleSource = extractFn(floatingWindowsSrc, functionName);
    assert.match(
      lifecycleSource,
      /_beginWindowAnimation\(el,[\s\S]*applyWindowPosition\(el, win\)/,
      `${functionName} must clear its temporary transform when the animation settles`,
    );
  }
});

test('dragging uses a temporary transform and pointer release commits the exact settled position', () => {
  const win = {
    id: 'project-window',
    x: 353.5555419921875,
    y: 33.55554962158203,
    width: 900,
    height: 680,
  };
  const classes = new Set();
  const el = {
    style: {},
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
    },
  };
  const listeners = new Map();
  const document = {
    getElementById: id => id === 'win-project-window' ? el : null,
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  const saved = [];
  let layoutSaveCount = 0;
  const source = [
    'let _wsOffsetCache = null;',
    'let _renderAllWindowsPending = false;',
    extractFn(floatingWindowsSrc, 'findWindow'),
    extractFn(floatingWindowsSrc, '_snapCssPixel'),
    extractFn(floatingWindowsSrc, '_formatCssPx'),
    extractFn(floatingWindowsSrc, '_formatTranslate'),
    extractFn(floatingWindowsSrc, '_getWindowViewportPosition'),
    extractFn(floatingWindowsSrc, 'buildWindowTransform'),
    extractFn(floatingWindowsSrc, 'applyWindowPosition'),
    extractFn(floatingWindowsSrc, 'applyWindowTransform'),
    extractFn(floatingWindowsSrc, 'onTitlebarPointerDown'),
  ].join('\n');
  const onTitlebarPointerDown = new Function(
    'window',
    'document',
    'state',
    'focusWindow',
    'getWorkspaceViewportOffset',
    'getActiveProjectDetailTab',
    '_saveProjectWindowGeometry',
    'saveLayoutDebounced',
    `${source}; return onTitlebarPointerDown;`,
  )(
    {},
    document,
    { windows: [win] },
    () => {},
    () => ({ x: 295.333, y: 48.444, width: 2000, height: 1200 }),
    () => ({ project: 'orbit' }),
    (_project, geometry) => saved.push({ x: geometry.x, y: geometry.y }),
    () => { layoutSaveCount++; },
  );

  onTitlebarPointerDown({
    target: { closest: () => null },
    currentTarget: { setPointerCapture: () => {} },
    pointerId: 1,
    clientX: 100,
    clientY: 100,
    preventDefault: () => {},
    stopPropagation: () => {},
  }, win.id);
  listeners.get('pointermove')({ clientX: 133.6, clientY: 127.4 });

  assert.equal(classes.has('is-moving'), true);
  assert.equal(el.style.left, '0px');
  assert.equal(el.style.top, '0px');
  assert.match(el.style.transform, /^translate\(\d+px, \d+px\)$/);

  listeners.get('pointerup')({});

  assert.equal(classes.has('is-moving'), false);
  assert.equal(el.style.left, '682px');
  assert.equal(el.style.top, '109px');
  assert.equal(el.style.transform, 'none');
  assert.deepEqual(saved, [{ x: win.x, y: win.y }]);
  assert.equal(layoutSaveCount, 1);
});

test('idle floating windows are not permanently promoted to transform compositing layers', () => {
  const orbitWindowRule = extractCssRule(dashboardCss, '.orbit-window');
  const movingRule = extractCssRule(dashboardCss, '.orbit-window.is-moving');

  assert.doesNotMatch(orbitWindowRule, /will-change\s*:\s*transform/);
  assert.match(movingRule, /will-change\s*:\s*transform/);
});

test('project CLI session tab numbers use the lighter crisp text weight', () => {
  const strongRule = extractCssRule(dashboardCss, '.pw-cli-session-tab-text strong {');

  assert.match(strongRule, /font-size:\s*10\.5px/);
  assert.match(strongRule, /font-weight:\s*700/);
  assert.doesNotMatch(strongRule, /font-weight:\s*800/);
});

function makeProjectWindowGeometryApi({ workspace = { x: 0, y: 0, width: 1280, height: 900 }, innerWidth = 1280, innerHeight = 900, devicePixelRatio = 1 } = {}) {
  const source = [
    'const PROJECT_WINDOW_MIN_WIDTH = 560;',
    'const PROJECT_WINDOW_MIN_HEIGHT = 360;',
    'const PROJECT_WINDOW_DEFAULT_MAX_WIDTH = 900;',
    'const PROJECT_WINDOW_DEFAULT_MAX_HEIGHT = 680;',
    'const PROJECT_WINDOW_EDGE_PADDING = 24;',
    extractFn(floatingWindowsSrc, '_getDevicePixelRatio'),
    extractFn(floatingWindowsSrc, '_snapDimensionToDevicePixel'),
    extractFn(floatingWindowsSrc, '_getProjectWindowViewport'),
    extractFn(floatingWindowsSrc, '_getDefaultProjectWindowGeometry'),
    extractFn(floatingWindowsSrc, '_normalizeProjectWindowGeometry'),
    extractFn(floatingWindowsSrc, '_clampProjectWindowGeometryToViewport'),
  ].join('\n');

  return new Function(
    'window',
    'getWorkspaceViewportOffset',
    `${source}; return { getProjectWindowViewport: _getProjectWindowViewport, getDefaultProjectWindowGeometry: _getDefaultProjectWindowGeometry, normalizeProjectWindowGeometry: _normalizeProjectWindowGeometry, clampProjectWindowGeometryToViewport: _clampProjectWindowGeometryToViewport };`,
  )(
    { innerWidth, innerHeight, devicePixelRatio },
    () => ({ ...workspace }),
  );
}

function makeDeviceAlignedCssPxFormatter(devicePixelRatio) {
  const source = [
    extractFn(floatingWindowsSrc, '_getDevicePixelRatio'),
    extractFn(floatingWindowsSrc, '_snapDimensionToDevicePixel'),
    extractFn(floatingWindowsSrc, '_formatDeviceAlignedCssPx'),
  ].join('\n');

  return new Function('window', `${source}; return _formatDeviceAlignedCssPx;`)({ devicePixelRatio });
}

test('project window geometry rejects tiny or off-screen bounds and defaults to a centered floor size', () => {
  const geometryApi = makeProjectWindowGeometryApi({ workspace: { x: 0, y: 0, width: 1280, height: 900 } });

  const defaultGeometry = geometryApi.getDefaultProjectWindowGeometry();
  assert.ok(defaultGeometry.width >= 560, `expected default width >= 560, got ${defaultGeometry.width}`);
  assert.ok(defaultGeometry.height >= 360, `expected default height >= 360, got ${defaultGeometry.height}`);
  assert.equal(defaultGeometry.x, Math.round((1280 - defaultGeometry.width) / 2));
  assert.equal(defaultGeometry.y, Math.round((900 - defaultGeometry.height) / 2));

  assert.equal(
    geometryApi.normalizeProjectWindowGeometry({ x: 40, y: 40, width: 320, height: 200 }),
    null,
    'tiny bounds should be rejected',
  );
  assert.equal(
    geometryApi.normalizeProjectWindowGeometry({ x: -1, y: 40, width: 700, height: 500 }),
    null,
    'off-screen bounds should be rejected',
  );

  const clamped = geometryApi.clampProjectWindowGeometryToViewport(null, {
    x: 950,
    y: 700,
    width: 1400,
    height: 1000,
  });
  assert.ok(clamped.width >= 560, `expected clamped width >= 560, got ${clamped.width}`);
  assert.ok(clamped.height >= 360, `expected clamped height >= 360, got ${clamped.height}`);
  assert.ok(clamped.x >= 0 && clamped.y >= 0, 'clamped bounds should remain on-screen');
  assert.ok(clamped.x + clamped.width <= 1280, 'clamped width should fit the viewport');
  assert.ok(clamped.y + clamped.height <= 900, 'clamped height should fit the viewport');
});

test('project window dimensions snap to whole physical pixels at fractional DPR', () => {
  const geometryApi = makeProjectWindowGeometryApi({
    workspace: { x: 0, y: 0, width: 1800, height: 1200 },
    innerWidth: 1800,
    innerHeight: 1200,
    devicePixelRatio: 0.8999999761581422,
  });
  const geometry = geometryApi.normalizeProjectWindowGeometry({ x: 40, y: 40, width: 1302, height: 1000 });

  assert.ok(geometry, 'valid persisted geometry should be restored');
  assert.equal(Math.round(geometry.width * 0.8999999761581422), geometry.width * 0.8999999761581422);
  assert.equal(Math.round(geometry.height * 0.8999999761581422), geometry.height * 0.8999999761581422);
  assert.notEqual(geometry.width, 1302, 'snapping must use device pixels, not CSS-pixel integers');
  assert.match(floatingWindowsSrc, /function _watchProjectWindowDevicePixelRatio\(/);
  assert.match(floatingWindowsSrc, /function _resnapOpenProjectWindowDimensions\(/);
});

test('device-aligned CSS dimensions retain enough precision at fractional DPRs', () => {
  for (const devicePixelRatio of [0.8999999761581421, 1.100000023841858]) {
    const formatDeviceAlignedCssPx = makeDeviceAlignedCssPxFormatter(devicePixelRatio);
    const width = formatDeviceAlignedCssPx(1562 / devicePixelRatio);
    const height = formatDeviceAlignedCssPx(1205 / devicePixelRatio);

    assert.match(width, /^\d+\.\d{8}$/);
    assert.match(height, /^\d+\.\d{8}$/);
    assert.ok(Math.abs(Number(width) * devicePixelRatio - Math.round(Number(width) * devicePixelRatio)) < 0.001);
    assert.ok(Math.abs(Number(height) * devicePixelRatio - Math.round(Number(height) * devicePixelRatio)) < 0.001);
    assert.notEqual(width, '1735.56', 'CSS serialization must not truncate aligned dimensions to two decimals');
  }
});

test('restored project geometry fits a 1024×640 viewport even when the workspace overflows', () => {
  const workspace = { x: 302, y: 48, width: 900, height: 720 };
  const geometryApi = makeProjectWindowGeometryApi({ workspace, innerWidth: 1024, innerHeight: 640 });
  const geometry = geometryApi.clampProjectWindowGeometryToViewport(null, {
    x: 123, y: 75, width: 820, height: 620,
  });
  assert.ok(workspace.x + geometry.x + geometry.width <= 1024);
  assert.ok(workspace.y + geometry.y + geometry.height <= 640);
  assert.ok(geometry.width >= 560 && geometry.height >= 360);
});
