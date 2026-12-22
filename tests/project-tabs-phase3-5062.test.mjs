import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const floating = await readFile(new URL('src/modules/floating-windows.js', root), 'utf8');
const tabs = await readFile(new URL('src/modules/project-tabs.js', root), 'utf8');
const dashboard = await readFile(new URL('src/dashboard.html', root), 'utf8');
const css = await readFile(new URL('src/dashboard.css', root), 'utf8');

test('project tab activation uses the Phase 2 lifecycle', () => {
  assert.match(floating, /OrbitProjectTabs\.deactivateProjectView\(previousId, panelGroupId\)/);
  assert.match(floating, /OrbitProjectTabs\.activateProjectView\(winId, panelGroupId\)/);
  assert.match(floating, /function activateProjectTab\(projectTabId\)/);
});

test('project tab close stays on the centralized disposal path', () => {
  assert.match(floating, /function closeProjectTab\(projectTabId\)[\s\S]*?_doCloseWindow\(projectTabId\)/);
  assert.match(floating, /OrbitProjectTabs\.disposeProjectView\(winId\)/);
  assert.doesNotMatch(floating, /This project has an active CLI session/);
});

test('picker makes duplicate-project behavior explicit and preserves new-window entry', () => {
  assert.match(floating, /Focus existing tab/);
  assert.match(floating, /Add here/);
  assert.match(floating, /Open new window/);
  assert.match(floating, /projectWindowMode: 'separate'/);
  assert.match(dashboard, /openProjectInNewWindow/);
  assert.match(tabs, /w\.projectWindowMode === 'separate'/);
});

test('tab strip has reachable overflow, focus, close, and no-drag affordances', () => {
  assert.match(css, /\.project-tab-strip[\s\S]*?overflow-x:\s*auto/);
  assert.match(css, /\.project-tab-strip[\s\S]*?scrollbar-width:\s*none/);
  assert.match(css, /\.project-tab-strip::\-webkit-scrollbar[\s\S]*?height:\s*0[\s\S]*?display:\s*none/);
  assert.match(css, /\.project-tab[\s\S]*?min-width:\s*112px[\s\S]*?max-width:\s*220px/);
  assert.match(css, /\.project-tab:focus-visible[\s\S]*?outline:\s*2px solid var\(--theme-color-primary\)/);
  assert.match(css, /\.project-tab-close/);
  assert.match(css, /-webkit-app-region:\s*no-drag/);
  assert.match(floating, /scrollIntoView\(\{ block: 'nearest', inline: 'nearest' \}\)/);
});

test('keyboard shortcuts yield to focused interactive surfaces', () => {
  assert.match(floating, /window\._gbOpen/);
  assert.match(floating, /input, textarea, select/);
  assert.match(floating, /\.xterm, \.monaco-editor/);
  assert.match(floating, /event\.key === 'Tab'/);
  assert.match(floating, /event\.key\.toLowerCase\(\) === 'w'/);
});

test('SSE and resumed polling use Phase 2 routing and refresher hooks', () => {
  assert.match(dashboard, /OrbitProjectTabs\.resolveEventProjectTabId\(evt\)/);
  assert.match(dashboard, /OrbitProjectTabs\.shouldDeferRenderForTab/);
  assert.match(dashboard, /OrbitProjectTabs\.markTabDirty/);
  assert.match(dashboard, /registerTabRefresher\(projectTabId, `queue:/);
  assert.match(dashboard, /registerTabRefresher\(projectTabId, `server-log:/);
  assert.match(dashboard, /registerTabRefresher\(projectTabId, `completions:/);
});
