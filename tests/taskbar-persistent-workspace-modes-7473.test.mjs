import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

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

describe('persistent taskbar across workspace modes (#7473)', () => {
  it('mounts the taskbar as a direct app-grid footer, outside the canvas', () => {
    const canvasStart = dashboard.indexOf('<main class="canvas-zone">');
    const canvasEnd = dashboard.indexOf('</main>', canvasStart);
    const taskbar = dashboard.indexOf('<div id="taskbar"></div>');
    const diagnosticsTemplate = dashboard.indexOf('<template id="diag-panel-template">', taskbar);

    assert.ok(canvasStart >= 0, 'canvas zone should remain the Mission Control host');
    assert.ok(canvasEnd > canvasStart, 'canvas zone should remain well-formed');
    assert.ok(taskbar > canvasEnd, 'taskbar must be outside the canvas zone');
    assert.ok(diagnosticsTemplate > taskbar, 'taskbar should remain a root app-grid child');
    assert.doesNotMatch(dashboard.slice(canvasStart, canvasEnd), /id="taskbar"/);
  });

  it('allocates a dedicated 36px grid row and keeps diagnostics in row 1', () => {
    const gridStyle = blockBetween(dashboard, '  #orbit-app-grid {', '  #diag-panel[hidden]');

    assert.match(gridStyle, /grid-template-columns:\s*minmax\(0, 1fr\) 0/);
    assert.match(gridStyle, /grid-template-rows:\s*minmax\(0, 1fr\) var\(--taskbar-height, 36px\)/);
    assert.match(gridStyle, /#dashboard-main[\s\S]*?grid-column:\s*1[\s\S]*?grid-row:\s*1/);
    assert.match(gridStyle, /#diag-panel[\s\S]*?grid-column:\s*2[\s\S]*?grid-row:\s*1/);
    assert.match(dashboardCss, /#taskbar\s*\{[\s\S]*?grid-column:\s*1 \/ -1;\s*grid-row:\s*2;[\s\S]*?height:\s*var\(--taskbar-height\)/);
  });

  it('constrains every full-canvas panel and shell to the available row', () => {
    const fullCanvasLayout = blockBetween(
      dashboardCss,
      '/* Full-canvas workspace modes are flex siblings',
      '/* Mission Control backdrop easter egg',
    );
    for (const id of [
      'coordinator-mode-panel',
      'benchmark-mode-panel',
      'memtrace-mode-panel',
      'atlas-mode-panel',
      'planetarium-mode-panel',
      'image-studio-mode-panel',
      'sweep-mode-panel',
      'security-mode-panel',
      'triage-mode-panel',
    ]) {
      assert.match(fullCanvasLayout, new RegExp(`#${id}`));
    }
    assert.match(fullCanvasLayout, /height:\s*100%;\s*max-height:\s*100%;/);
    assert.match(fullCanvasLayout, /#security-mode-panel\s*>\s*\.security-mode-shell/);
    assert.match(fullCanvasLayout, /#image-studio-mode-panel\s*>\s*\.image-studio-mode-shell/);
  });

  it('defines the taskbar height in a standalone rule the CSS parser keeps (#7479)', () => {
    // The Z-INDEX CONTRACT comment nests block comments, which invalidates the
    // :root block after it; a variable declared there resolves to nothing.
    assert.match(dashboardCss, /\n\s*:root\s*\{\s*--taskbar-height:\s*36px;\s*\}\s*\n\s*body\.is-electron\s*\{/);
    const contractBlock = blockBetween(dashboardCss, 'Z-INDEX CONTRACT', '  body.is-electron {');
    const declarations = contractBlock.match(/--taskbar-height:\s*36px/g) || [];
    assert.equal(declarations.length, 1, 'exactly one definition, in the standalone rule');
  });

  it('aligns the footer with the resizable sidebar and lets the sidebar reach the bottom', () => {
    assert.match(dashboardCss, /#taskbar\s*\{\s*margin-left:\s*var\(--sidebar-width\);\s*min-width:\s*0/);
    assert.match(dashboardCss, /#left-sidebar-panel\s*\{[^}]*bottom:\s*0;/);
    assert.match(dashboardCss, /body\.sidebar-collapsed\s*\{\s*--sidebar-width:\s*40px/);
  });

  it('matches the footer offset selector against the actual page structure (#8134)', () => {
    const markup = dashboard.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
    const dom = new JSDOM(markup);
    try {
      const footer = dom.window.document.getElementById('taskbar');
      const offsetRule = dashboardCss.match(/([^{}]+)\{\s*margin-left:\s*var\(--sidebar-width\);\s*min-width:\s*0;\s*\}/);
      assert.ok(offsetRule, 'sidebar offset rule exists');
      const selector = offsetRule[1].replace(/\/\*[\s\S]*?\*\//g, '').trim();
      assert.ok(footer.matches(selector), `footer must match ${selector}`);
      assert.match(dashboardCss, /body:not\(\.is-electron\) #taskbar\s*\{\s*margin-left:\s*0/);
    } finally { dom.window.close(); }
  });

  it('keeps fixed shell surfaces and the calendar above the footer clearance', () => {
    for (const pattern of [
      /\.shell-icon-strip\s*\{[\s\S]*?bottom:\s*var\(--taskbar-height\)/,
      /#all-projects-drawer\s*\{[\s\S]*?bottom:\s*var\(--taskbar-height\)/,
      /#right-panel-overlay\s*\{[\s\S]*?bottom:\s*var\(--taskbar-height\)/,
      /#code-output-panel\s*\{\s*bottom:\s*var\(--taskbar-height\)/,
      /#apd-backdrop\s*\{[\s\S]*?bottom:\s*var\(--taskbar-height\)/,
      /\.sidebar-drawer\s*\{[\s\S]*?bottom:\s*var\(--taskbar-height\)/,
      /#drawer-backdrop\s*\{[\s\S]*?bottom:\s*var\(--taskbar-height\)/,
      /#taskbar-calendar-popup\s*\{[\s\S]*?bottom:\s*calc\(var\(--taskbar-height\) \+ 4px\)/,
    ]) assert.match(dashboardCss, pattern);
    assert.match(dashboardCss, /#orbit-app-grid\s*\{\s*padding-bottom:\s*56px/);
    assert.match(dashboardCss, /\.has-shell\s*\{\s*padding-bottom:\s*0/);
  });

  it('retains taskbar, clock, Apollo, calendar, and restore hooks', () => {
    assert.match(dashboard, /function renderTaskbar\(/);
    assert.match(dashboard, /renderTaskbar[\s\S]*?getElementById\('taskbar'\)/);
    assert.match(dashboard, /id="taskbar-clock-widget"/);
    assert.match(dashboard, /taskbar-calendar-popup/);
    assert.match(dashboard, /apollo-taskbar-item/);
    assert.match(floatingWindows, /function restoreWindow\(/);
    assert.match(floatingWindows, /function restoreWindow\([\s\S]*?renderTaskbar\(\)/);
  });
});
