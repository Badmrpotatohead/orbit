import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const dashboard = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');

function blockBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = dashboard.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return dashboard.slice(start, end);
}

describe('Sweep full-canvas mode', () => {
  it('places Sweep directly after Mission Control in the top mode nav', () => {
    const nav = blockBetween('<div class="coord-mode-switcher"', '<!-- Center notification container');
    const missionControl = nav.indexOf('id="coord-mode-btn-mc"');
    const sweep = nav.indexOf('id="coord-mode-btn-sweep"');
    const coordinator = nav.indexOf('id="coord-mode-btn-coord"');

    assert.ok(missionControl >= 0 && missionControl < sweep, 'Sweep should follow Mission Control');
    assert.ok(sweep < coordinator, 'Sweep should precede Coordinator');
    assert.match(nav, /coord-mode-btn-sweep[^>]+onclick="enterSweepMode\(\)"/);
  });

  it('hosts Sweep in an uncapped full-canvas panel with explainer chrome', () => {
    const panel = blockBetween('<!-- SWEEP MODE CENTER PANEL (#5291)', '<!-- Coordinator slide-in toast -->');

    assert.match(panel, /#sweep-mode-panel\s*\{[\s\S]*?display:\s*none/);
    assert.match(panel, /margin-left:\s*var\(--canvas-margin-left\)/);
    assert.match(panel, /margin-right:\s*var\(--canvas-margin-right\)/);
    assert.match(panel, /#sweep-mode-panel\.active\s*\{\s*display:\s*flex/);
    assert.match(panel, /class="sweep-mode-shell"/);
    assert.match(panel, /id="sweep-mode-frame"/);
    assert.match(panel, /#sweep-mode-frame\s*\{[\s\S]*?flex:\s*1;[\s\S]*?width:\s*100%;[\s\S]*?height:\s*100%;[\s\S]*?border:\s*0/);
    assert.match(panel, /openOrbitPanelExplainer\('sweep'\)/);
    assert.doesNotMatch(panel, /max-width|min\(1300px/);
  });

  it('retires every Sweep drawer and sidebar navigation hook', () => {
    const retiredPatterns = [
      /id="nav-sweep"/,
      /id="sweep-drawer"/,
      /id="sweep-drawer-body"/,
      /id="sweep-drawer-close"/,
      /toggleSidebarDrawer\('sweep'\)/,
      /closeSidebarDrawer\('sweep'\)/,
      /reloadEmbeddedDrawerFrame\('sweep'\)/,
      /case 'sweep':/,
      /sweep:\s*'nav-sweep'/,
      /id="sweep-frame"/,
    ];
    for (const pattern of retiredPatterns) assert.doesNotMatch(dashboard, pattern);

    const closeInit = blockBetween('function initDrawerCloseButtons()', 'function initRightPanelResize()');
    assert.doesNotMatch(closeInit, /['"]sweep['"]/);
  });

  it('deactivates every peer mode and restores Sweep from persisted top-mode state', () => {
    const enterSweep = blockBetween('function enterSweepMode()', 'function exitSweepMode(');
    for (const exitName of ['exitCoordinatorMode', 'exitMemtraceMode', 'exitBenchmarkMode', 'exitAtlasMode', 'exitPlanetariumMode']) {
      assert.match(enterSweep, new RegExp(exitName));
    }
    assert.match(enterSweep, /localStorage\.setItem\('orbit-top-mode', 'sweep'\)/);
    assert.match(enterSweep, /canvas\.style\.display = 'none'/);
    assert.match(enterSweep, /panel\.classList\.add\('active'\)/);
    assert.match(enterSweep, /coord-mode-btn-sweep'\)\?\.classList\.add\('active'\)/);
    assert.match(enterSweep, /renderSweepView\(\)/);

    const restore = blockBetween('function restoreOrbitTopMode()', '// ── Atlas mode');
    assert.match(restore, /sweep: \['sweep-mode-panel', \(\) => enterSweepMode\(\)\]/);
    assert.match(restore, /enterSweepMode\(\)/);

    for (const [start, end] of [
      ['function enterMemtraceMode()', 'var _benchmarkModeActive'],
      ['function enterBenchmarkMode()', 'function showMissionControlMode()'],
      ['function enterAtlasMode()', 'function exitAtlasMode('],
      ['function enterPlanetariumMode()', 'function exitPlanetariumMode('],
    ]) {
      assert.match(blockBetween(start, end), /exitSweepMode/);
    }
  });

  it('reuses one health-gated startup promise and persistent mode iframe', () => {
    const render = blockBetween('async function renderSweepView(', '// ─────────────────────────────────────────────────────────────\n// New Project Wizard');

    assert.match(render, /if \(_sweepModeLoadPromise\) return _sweepModeLoadPromise/);
    assert.equal((render.match(/'sweep:open'/g) || []).length, 1, 'renderer should have one sidecar-start call site');
    assert.match(render, /Date\.now\(\) \+ 25000/);
    assert.match(render, /\/viewer\/index\.html/);
    assert.match(render, /SWEEP_EMBED_PORT}\/viewer\/index\.html\?orbit_embedded=1/);
    assert.doesNotMatch(render, /SWEEP_EMBED_PORT}\/\?orbit_embedded=1/);
    assert.match(render, /frame\.setAttribute\('src', src\)/);
    assert.match(render, /retrySweepMode\(\)/);
    assert.doesNotMatch(render, /_activeDrawer/);
  });
});
