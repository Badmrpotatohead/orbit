import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const dashboard = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
const dashboardCss = readFileSync(join(process.cwd(), 'src', 'dashboard.css'), 'utf8');
const main = readFileSync(join(process.cwd(), 'electron', 'main.js'), 'utf8');
const preload = readFileSync(join(process.cwd(), 'electron', 'preload.cjs'), 'utf8');

function blockBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function extractFn(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing function: ${name}`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth += 1;
    else if (source[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  assert.equal(depth, 0, `unbalanced function: ${name}`);
  return source.slice(match.index, cursor);
}

function makeDarwinTitlebarApi({ devicePixelRatio = 1 } = {}) {
  const listeners = [];
  const classes = new Set();
  const properties = new Map();
  const window = {
    devicePixelRatio,
    matchMedia(query) {
      const mediaQuery = {
        query,
        addEventListener(_event, listener) { listeners.push({ listener, query }); },
        removeEventListener() {},
      };
      return mediaQuery;
    },
  };
  const document = {
    body: {
      classList: {
        toggle(name, enabled) {
          if (enabled) classes.add(name);
          else classes.delete(name);
        },
      },
      style: { setProperty(name, value) { properties.set(name, value); } },
    },
  };
  const extentDeclaration = dashboard.match(/const DARWIN_TRAFFIC_LIGHT_EXTENT_POINTS\s*=\s*\d+;/)?.[0];
  assert.ok(extentDeclaration, 'missing traffic-light point extent');
  const source = [
    extentDeclaration,
    extractFn(dashboard, 'watchDevicePixelRatioChange'),
    extractFn(dashboard, '_darwinTrafficLightInsetCssPixels'),
    extractFn(dashboard, 'syncDarwinTrafficLightInset'),
    extractFn(dashboard, 'applyDarwinFullScreenState'),
  ].join('\n');
  const api = new Function(
    'window',
    'document',
    '_scheduleResponsiveTitlebarLayout',
    `${source}; return { watchDevicePixelRatioChange, _darwinTrafficLightInsetCssPixels, syncDarwinTrafficLightInset, applyDarwinFullScreenState };`,
  )(window, document, () => {});
  return { api, window, listeners, classes, properties };
}

describe('responsive desktop titlebar', () => {
  it('separates workspace navigation from the brand and right-side controls', () => {
    const titlebar = blockBetween(
      dashboard,
      '<div id="electron-titlebar"',
      '<div id="daily-sum-modal-overlay"',
    );

    assert.match(titlebar, /class="titlebar-brand-group /);
    assert.match(titlebar, /class="coord-mode-switcher"/);
    assert.match(titlebar, /class="titlebar-notification-slot /);
    assert.match(titlebar, /class="titlebar-right-controls"/);
    assert.ok(
      titlebar.indexOf('titlebar-brand-group') < titlebar.indexOf('coord-mode-switcher')
        && titlebar.indexOf('coord-mode-switcher') < titlebar.indexOf('titlebar-right-controls'),
      'workspace navigation should remain between the stable top-row groups in source order',
    );
  });

  it('uses a two-row height when rendered titlebar contents collide and preserves every workspace', () => {
    const responsiveRule = blockBetween(
      dashboardCss,
      'body.compact-titlebar {',
      '.coord-mode-btn {',
    );

    assert.match(responsiveRule, /--titlebar-height:\s*84px/);
    assert.match(responsiveRule, /padding-bottom:\s*36px/);
    assert.match(responsiveRule, /body\.compact-titlebar #electron-titlebar \.coord-mode-switcher\s*\{[\s\S]*?position:\s*absolute/);
    assert.match(responsiveRule, /inset:\s*auto 0 0/);
    assert.match(responsiveRule, /justify-content:\s*flex-start/);
    assert.match(responsiveRule, /overflow-x:\s*auto/);
    assert.match(responsiveRule, /body\.compact-titlebar \.titlebar-brand-group,[\s\S]*?body\.compact-titlebar \.titlebar-right-controls\s*\{[\s\S]*?flex:\s*0 0 auto/);

    const behavior = blockBetween(
      dashboard,
      'function _titlebarNaturalModeWidth(',
      '// State',
    );
    assert.match(behavior, /requiredWidth = brandWidth \+ modeWidth \+ rightWidth \+ notificationWidth \+ 72/);
    assert.match(behavior, /classList\.toggle\('compact-titlebar', width < requiredWidth\)/);
    assert.match(behavior, /new ResizeObserver\(_scheduleResponsiveTitlebarLayout\)/);
    assert.match(behavior, /window\.addEventListener\('resize', _scheduleResponsiveTitlebarLayout\)/);
    assert.match(dashboard, /classList\.remove\('hidden'\);\s*}\s*initResponsiveTitlebarLayout\(\);/);

    for (const id of [
      'coord-mode-btn-mc',
      'coord-mode-btn-image-studio',
      'coord-mode-btn-sweep',
      'coord-mode-btn-coord',
      'coord-mode-btn-benchmark',
      'coord-mode-btn-security',
      'coord-mode-btn-memtrace',
      'coord-mode-btn-atlas',
      'coord-mode-btn-planetarium',
    ]) {
      assert.match(dashboard, new RegExp(`id="${id}"`));
    }
  });

  it('uses native inset traffic lights only for the macOS main window', () => {
    const mainWindow = blockBetween(
      main,
      'win = new BrowserWindow({',
      'win.setMenuBarVisibility(false);',
    );

    assert.match(mainWindow, /process\.platform === 'darwin'/);
    assert.match(mainWindow, /titleBarStyle: 'hiddenInset',[\s\S]*?titleBarOverlay: true/);
    assert.match(mainWindow, /: \{ frame: false \}/);
    assert.doesNotMatch(mainWindow, /frame:\s*true/);
  });

  it('keeps macOS traffic-light spacing safe by default and self-heals fullscreen state', () => {
    const titlebar = blockBetween(
      dashboard,
      '<div id="electron-titlebar"',
      '<div id="daily-sum-modal-overlay"',
    );

    assert.match(preload, /platform:\s*process\.platform/);
    assert.match(preload, /isWindowFullScreen:\s*\(\) => ipcRenderer\.invoke\('window:is-full-screen'\)/);
    assert.match(preload, /onWindowFullScreenChanged:/);
    assert.match(main, /win\.on\('enter-full-screen',[\s\S]*?'window:full-screen-changed', true/);
    assert.match(main, /win\.on\('leave-full-screen',[\s\S]*?'window:full-screen-changed', false/);
    assert.match(dashboard, /runtime\?\.platform === 'darwin'/);
    assert.match(dashboard, /classList\.add\('orbit-darwin'\)/);
    assert.match(dashboard, /classList\.toggle\('orbit-darwin-full-screen', isFullScreen === true\)/);
    assert.match(dashboard, /window\.addEventListener\('focus', refreshDarwinFullScreenState\)/);
    assert.match(dashboard, /applyDarwinFullScreenState\(false\);[\s\S]*?Promise\.resolve\(window\.orbit\.isWindowFullScreen\?\.\(\)\)/);
    assert.match(dashboard, /generation === darwinFullScreenSyncGeneration/);
    assert.doesNotMatch(titlebar, /titlebar-brand-group[^"\n]*\bpl-6\b/);
    assert.match(dashboardCss, /\.titlebar-brand-group\s*\{\s*padding-left:\s*24px/);
    assert.match(dashboardCss, /body\.orbit-darwin \.titlebar-brand-group\s*\{[\s\S]*?env\(titlebar-area-x, var\(--orbit-darwin-traffic-light-inset\)\)/);
    assert.match(dashboardCss, /body\.orbit-darwin\.orbit-darwin-full-screen \.titlebar-brand-group\s*\{\s*padding-left:\s*24px/);
    assert.match(dashboardCss, /body\.orbit-darwin \.titlebar-window-btn,[\s\S]*?body\.orbit-darwin \.titlebar-window-controls-divider\s*\{\s*display:\s*none/);
    assert.match(titlebar, /id="electron-titlebar"[\s\S]*?-webkit-app-region:\s*drag/);
    assert.match(dashboardCss, /\.titlebar-icon-btn\s*\{[\s\S]*?-webkit-app-region:\s*no-drag/);
    assert.match(dashboardCss, /\.coord-mode-switcher\s*\{[\s\S]*?-webkit-app-region:\s*no-drag/);
  });

  it('keeps the wordmark beyond the traffic lights in physical points at every supported scale', () => {
    const { api } = makeDarwinTitlebarApi();
    for (const devicePixelRatio of [0.8, 1, 2]) {
      const wordmarkRect = { x: api._darwinTrafficLightInsetCssPixels(devicePixelRatio) };
      assert.ok(
        wordmarkRect.x * devicePixelRatio >= 70,
        `wordmark must clear 70 points at DPR ${devicePixelRatio}`,
      );
    }
  });

  it('collapses the traffic-light inset in fullscreen and restores it on exit', () => {
    const { api, classes } = makeDarwinTitlebarApi();
    api.applyDarwinFullScreenState(true);
    assert.equal(classes.has('orbit-darwin-full-screen'), true);
    api.applyDarwinFullScreenState(false);
    assert.equal(classes.has('orbit-darwin-full-screen'), false);
  });

  it('re-resolves the point-correct fallback when DPR changes without a reload', () => {
    const harness = makeDarwinTitlebarApi({ devicePixelRatio: 0.8 });
    harness.api.syncDarwinTrafficLightInset();
    harness.api.watchDevicePixelRatioChange(harness.api.syncDarwinTrafficLightInset);
    assert.equal(harness.properties.get('--orbit-darwin-traffic-light-inset'), '97.5px');
    assert.equal(harness.listeners[0].query, '(resolution: 0.8dppx)');

    harness.window.devicePixelRatio = 2;
    harness.listeners[0].listener();
    assert.equal(harness.properties.get('--orbit-darwin-traffic-light-inset'), '39px');
    assert.equal(harness.listeners.length, 2, 'resolution watcher should re-arm after a scale change');
  });
});
