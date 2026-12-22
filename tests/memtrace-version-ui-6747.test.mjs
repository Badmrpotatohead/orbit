import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../src/modules/memtrace-panel.js', import.meta.url), 'utf8');
const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function blockBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test('sidebar markup keeps the original Memtrace label and status dot without a version', () => {
  const nav = blockBetween(dashboardSource, '<button id="nav-memtrace"', '</button>');
  assert.match(nav, /<span class="sidebar-nav-label">Memtrace<\/span>\s*<span id="nav-memtrace-dot" class="ml-auto w-2 h-2 rounded-full bg-outline-variant\/40 shrink-0"><\/span>/);
  assert.doesNotMatch(nav, /version|update available/i);
  assert.doesNotMatch(panelSource, /nav-memtrace-version|_memtraceUpdateSidebarVersion/);
});

test('panel header omits unknown versions and uses the same subtle update indicator', () => {
  const render = blockBetween(panelSource, 'function renderMemtraceView(body)', 'function _applyMemtraceStatus(data)');
  assert.match(render, /const versionLabel = s\.version \? `v\$\{/);
  assert.match(render, /const versionBadgeHtml = versionLabel/);
  assert.match(render, /aria-label="Update available"/);
  assert.match(render, /\$\{versionBadgeHtml\}/);
  assert.doesNotMatch(render, /indexing\.\.\./);
});

test('existing health probes cache the daemon version while recurring polls stay on repos', () => {
  const healthProbe = blockBetween(mainSource, 'function _probeMemtraceHealth(', '// Cheap liveness probe: GET /api/repos.');
  assert.match(healthProbe, /typeof parsed\.version === 'string'/);
  assert.match(healthProbe, /_memtraceStatus = \{ \.\.\._memtraceStatus, version: runningVersion \}/);

  const mainPoll = blockBetween(mainSource, 'async function _pollMemtraceStatus()', 'async function startImageStudio()');
  assert.match(mainPoll, /_readMemtraceReposStatus/);
  assert.match(mainPoll, /version: _memtraceStatus\.version \|\| null/);
  assert.doesNotMatch(mainPoll, /_probeMemtraceHealth/);

  const rendererPoll = blockBetween(panelSource, 'async function _fetchMemtraceStatus()', 'async function _initMemtraceStatus()');
  assert.match(rendererPoll, /_memtraceLoadMainProcessStatus\(\)/);
  assert.match(rendererPoll, /mainStatusVersion/);
  assert.doesNotMatch(rendererPoll, /['"]\/api\/health['"]/);
});

test('update latch is process-local, rejects overlap verbatim, and always clears after a request', () => {
  const updateRoute = blockBetween(serverSource, 'let memtraceUpdateInProgress = false;', "app.post('/api/memtrace/config'");
  assert.match(updateRoute, /status\(409\)\.json\(\{ ok: false, blocked: true, error: 'Memtrace update already in progress\.' \}\)/);
  assert.match(updateRoute, /finally\s*\{\s*memtraceUpdateInProgress = false;/);
  assert.doesNotMatch(serverSource.slice(0, serverSource.indexOf('export function createApp')), /memtraceUpdateInProgress/);
});

test('renderer receives transient workspace identity refusal from the enable IPC path', () => {
  const handler = blockBetween(mainSource, "ipcMain.handle('memtrace:setEnabled'", "ipcMain.handle('memtrace:restartDaemon'");
  assert.match(handler, /_memtraceStatus\.state === 'workspace-identity-unavailable'/);
  assert.match(handler, /reason: 'workspace-identity-unavailable'/);
});
