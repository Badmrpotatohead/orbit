import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const dashboard = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
const dashboardCss = readFileSync(join(process.cwd(), 'src', 'dashboard.css'), 'utf8');

function blockBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

describe('collapsible Tools sidebar pane', () => {
  it('keeps Projects flexible while Tools remains a shrink-to-content footer pane', () => {
    const sidebar = blockBetween(
      dashboard,
      '<div id="left-sidebar-panel">',
      '<!-- SETTINGS SIDEBAR',
    );

    assert.match(sidebar, /<nav class="flex-1 min-h-0 overflow-y-auto/);
    assert.match(sidebar, /<div id="sidebar-footer" class="shrink-0/);
    assert.match(sidebar, /id="nav-tools-section"[^>]+onclick="toggleSidebarTools\(\)"/);
    assert.match(sidebar, /aria-expanded="true" aria-controls="sidebar-tools-body"/);
    assert.match(sidebar, /id="sidebar-tools-body"/);

    const toolsStart = sidebar.indexOf('id="sidebar-tools-body"');
    const toolsEnd = sidebar.indexOf('id="logout-btn"');
    const toolBody = sidebar.slice(toolsStart, toolsEnd);
    for (const id of ['nav-settings', 'nav-audits', 'nav-vault', 'nav-memtrace', 'nav-quota', 'nav-credits', 'nav-mobile-setup', 'nav-global-browser', 'nav-qubic']) {
      assert.match(toolBody, new RegExp(`id="${id}"`));
    }
    assert.doesNotMatch(toolBody, /id="server-status-bar"|id="sidebar-toggle-btn"/);
  });

  it('persists and restores the Tools-only state without invoking a project rerender', () => {
    const behavior = blockBetween(
      dashboard,
      'function _applySidebarToolsCollapsed(',
      '// State',
    );

    assert.match(behavior, /body\.hidden = collapsed/);
    assert.match(behavior, /orbit-sidebar-tools-collapsed/);
    assert.match(behavior, /function initSidebarToolsCollapse\(\)/);
    assert.doesNotMatch(behavior, /renderSidebar\(/);
    assert.match(dashboard, /initSidebarCollapse\(\);\s*initSidebarToolsCollapse\(\);/);
  });

  it('shows a rotating disclosure chevron and fully removes collapsed rows from layout', () => {
    assert.match(dashboard, /<span>Tools<\/span>\s*<span class="material-symbols-outlined sidebar-tools-chevron"/);
    assert.match(dashboardCss, /\.sidebar-tools-chevron\s*\{[\s\S]*?margin-left:\s*auto/);
    assert.match(dashboardCss, /\.sidebar-tools-toggle\.is-open \.sidebar-tools-chevron\s*\{[\s\S]*?rotate\(90deg\)/);
    assert.match(dashboardCss, /#sidebar-tools-body\[hidden\]\s*\{\s*display:\s*none !important/);
  });
});
