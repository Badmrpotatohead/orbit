import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const dashboard = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
const dashboardCss = readFileSync(join(process.cwd(), 'src', 'dashboard.css'), 'utf8');
const floatingWindows = readFileSync(join(process.cwd(), 'src', 'modules', 'floating-windows.js'), 'utf8');

function blockBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

describe('Image Studio full-canvas mode', () => {
  it('places Image Studio second and Sweep third in the top mode nav', () => {
    const nav = blockBetween(dashboard, '<div class="coord-mode-switcher"', '<!-- Center notification container');
    const missionControl = nav.indexOf('id="coord-mode-btn-mc"');
    const imageStudio = nav.indexOf('id="coord-mode-btn-image-studio"');
    const sweep = nav.indexOf('id="coord-mode-btn-sweep"');
    const coordinator = nav.indexOf('id="coord-mode-btn-coord"');

    assert.ok(missionControl >= 0 && missionControl < imageStudio, 'Image Studio should follow Mission Control');
    assert.ok(imageStudio < sweep, 'Image Studio should precede Sweep');
    assert.ok(sweep < coordinator, 'Sweep should precede Coordinator');
    assert.match(nav, /coord-mode-btn-image-studio[^>]+onclick="enterImageStudioMode\(\)"/);
  });

  it('hosts Image Studio in an uncapped full-canvas panel with explainer chrome', () => {
    const panel = blockBetween(
      dashboard,
      '<!-- IMAGE STUDIO MODE CENTER PANEL (#5307)',
      '<!-- SWEEP MODE CENTER PANEL (#5291)',
    );

    assert.match(panel, /#image-studio-mode-panel\s*\{[\s\S]*?display:\s*none/);
    assert.match(panel, /margin-left:\s*var\(--canvas-margin-left\)/);
    assert.match(panel, /margin-right:\s*var\(--canvas-margin-right\)/);
    assert.match(panel, /#image-studio-mode-panel\.active\s*\{\s*display:\s*flex/);
    assert.match(panel, /class="image-studio-mode-shell"/);
    assert.match(panel, /id="image-studio-mode-frame"/);
    assert.match(panel, /#image-studio-mode-frame\s*\{[\s\S]*?flex:\s*1;[\s\S]*?width:\s*100%;[\s\S]*?height:\s*100%;[\s\S]*?border:\s*0/);
    assert.match(panel, /allow="clipboard-write"/);
    assert.match(panel, /openOrbitPanelExplainer\('image-studio'\)/);
    assert.doesNotMatch(panel, /allowfullscreen|fullscreen|max-width|min\(1300px/);
  });

  it('retires the drawer, sidebar tool, resize handle, and drawer renderer hooks', () => {
    const retiredDashboardPatterns = [
      /id="nav-image-studio"/,
      /id="image-studio-drawer"/,
      /id="image-studio-drawer-body"/,
      /id="image-studio-drawer-close"/,
      /id="image-studio-resize-handle"/,
      /toggleSidebarDrawer\('image-studio'\)/,
      /openSidebarDrawer\('image-studio'\)/,
      /closeSidebarDrawer\('image-studio'\)/,
      /reloadEmbeddedDrawerFrame\('image-studio'\)/,
      /case 'image-studio':/,
      /'image-studio':\s*\{\s*id:\s*'image-studio-frame'/,
      /id="image-studio-frame"/,
      /initImageStudioDrawerResize/,
      /imgstudio-panel-/,
    ];
    for (const pattern of retiredDashboardPatterns) assert.doesNotMatch(dashboard, pattern);

    assert.doesNotMatch(dashboardCss, /#image-studio-frame|#image-studio-resize-handle/);
    assert.doesNotMatch(dashboard, /class="sidebar-drawer drawer-fullpanel"/);
    assert.match(dashboardCss, /\.sidebar-drawer\.drawer-fullpanel/,
      'shared full-panel CSS remains for a dedicated follow-up cleanup');

    const closeInit = blockBetween(dashboard, 'function initDrawerCloseButtons()', 'function initRightPanelResize()');
    assert.doesNotMatch(closeInit, /['"]image-studio['"]/);
  });

  it('deactivates peer modes and restores Image Studio from persisted top-mode state', () => {
    const enterImageStudio = blockBetween(dashboard, 'function enterImageStudioMode()', 'function exitImageStudioMode(');
    for (const exitName of ['exitCoordinatorMode', 'exitMemtraceMode', 'exitBenchmarkMode', 'exitAtlasMode', 'exitPlanetariumMode', 'exitSweepMode']) {
      assert.match(enterImageStudio, new RegExp(exitName));
    }
    assert.match(enterImageStudio, /localStorage\.setItem\('orbit-top-mode', 'image-studio'\)/);
    assert.match(enterImageStudio, /canvas\.style\.display = 'none'/);
    assert.match(enterImageStudio, /panel\.classList\.add\('active'\)/);
    assert.match(enterImageStudio, /coord-mode-btn-image-studio'\)\?\.classList\.add\('active'\)/);
    assert.match(enterImageStudio, /renderImageStudioView\(\)/);

    const restore = blockBetween(dashboard, 'function restoreOrbitTopMode()', '// ── Atlas mode');
    assert.match(restore, /'image-studio': \['image-studio-mode-panel', \(\) => enterImageStudioMode\(\)\]/);
    assert.match(restore, /enterImageStudioMode\(\)/);

    for (const [start, end] of [
      ['function enterMemtraceMode()', 'var _benchmarkModeActive'],
      ['function enterBenchmarkMode()', 'function showMissionControlMode()'],
      ['function enterAtlasMode()', 'function exitAtlasMode('],
      ['function enterPlanetariumMode()', 'function exitPlanetariumMode('],
      ['function enterSweepMode()', 'function exitSweepMode('],
    ]) {
      assert.match(blockBetween(dashboard, start, end), /exitImageStudioMode/);
    }
    assert.match(blockBetween(dashboard, 'function showMissionControlMode()', 'function exitMemtraceMode('), /exitImageStudioMode/);
  });

  it('reuses the established startup IPC through one persistent loading promise', () => {
    const render = blockBetween(
      dashboard,
      'async function renderImageStudioView(',
      '// #5291 — Sweep full-canvas mode host',
    );

    assert.match(render, /if \(_imageStudioModeLoadPromise\) return _imageStudioModeLoadPromise/);
    assert.equal((render.match(/'image-studio:ensure-server'/g) || []).length, 1,
      'renderer should have one sidecar-start call site');
    assert.match(render, /Date\.now\(\) \+ 20000/);
    assert.match(render, /safeFetch\('\/image-studio\/status'\)/);
    assert.match(render, /frame\.setAttribute\('src', iframeSrc\)/);
    assert.match(render, /retryImageStudioMode\(\)/);
    assert.doesNotMatch(render, /_activeDrawer|drawer-body/);
  });

  it('routes legacy entry points into the mode and removes the floating-window host', () => {
    // #8579: the Apollo chat action handlers (handleOpenPanel, open_image_studio)
    // went with the desktop chat; the SSE route below is the remaining entry.
    assert.match(dashboard, /_sseRouter\.on\('apollo-open-panel'[\s\S]*?enterImageStudioMode\(\)/);
    assert.match(dashboard, /getElementById\('image-studio-mode-frame'\)/);

    assert.doesNotMatch(floatingWindows, /\{ type: 'image-studio', icon:/);
    assert.doesNotMatch(floatingWindows, /renderImageStudioIntoPanel|imgstudio-panel-/);
    assert.match(floatingWindows, /if \(type === 'image-studio'\)[\s\S]*?enterImageStudioMode\(\)/,
      'legacy openWindow calls should redirect into the mode');
    assert.match(blockBetween(floatingWindows, 'function addTabToWindow(', 'function showTabPicker('),
      /type === 'image-studio'[\s\S]*?enterImageStudioMode\(\)/,
      'legacy add-tab calls should redirect into the mode');
    assert.match(floatingWindows, /filter\(tab => tab\?\.type !== 'image-studio'\)/,
      'persisted legacy tabs should be removed during layout restore');
  });
});
