import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const parser = readFileSync(new URL('../src/parser.js', import.meta.url), 'utf8');
const watcher = readFileSync(new URL('../src/watcher.js', import.meta.url), 'utf8');
const floatingWindows = readFileSync(new URL('../src/modules/floating-windows.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('PROMPT #6537 keeps routine status parsing off completion archives', () => {
  const statusParser = parser.slice(parser.indexOf('export async function parseCompletionLogAsync'), parser.indexOf('export async function inferStatusAsync'));
  assert.match(statusParser, /readActiveCompletionLogHead/);
  assert.doesNotMatch(statusParser, /readCompletionLog|parseMergedCompletionEntries/);
  assert.match(parser, /const STATUS_LOG_HEAD_BYTES = 128 \* 1024/);
});

test('PROMPT #6537 bounds project watches to completion log targets', () => {
  const startWatcher = watcher.slice(watcher.indexOf('export async function startWatcher'), watcher.lastIndexOf('\n}'));
  assert.match(startWatcher, /watchPaths\.push\(completionLogPath\)/);
  assert.doesNotMatch(startWatcher, /watchPaths\.push\(project\.path\)/);
  assert.doesNotMatch(startWatcher, /watchPaths\.push\(contextPath\)/);
});

test('PROMPT #6537 suppresses empty-layout save scheduling before warning output', () => {
  const saveLayout = floatingWindows.slice(floatingWindows.indexOf('async function saveLayout'), floatingWindows.indexOf('const _explicitlyClosedWindowIds'));
  const guard = saveLayout.indexOf('if (state.windows.length === 0 && !allowEmpty) return _layoutSaveTail');
  const warning = saveLayout.indexOf('saveLayout skipped');
  assert.ok(guard >= 0, 'empty layout must return without scheduling a save');
  assert.ok(warning > guard, 'the warning guard must remain behind the no-op return');
});

test('PROMPT #6537 paginates desktop completion cards and fetches more on demand', () => {
  const refresh = dashboard.slice(dashboard.indexOf('async function loadPdCompletionsContent'), dashboard.indexOf('async function requestArchiveGrooming'));
  assert.match(refresh, /const requestedCount = Math\.max\(COMP_PAGE_SIZE/);
  assert.doesNotMatch(refresh, /count=0&firstPaint=1/);
  const loadMore = dashboard.slice(dashboard.indexOf('async function loadMoreCompletions'), dashboard.indexOf('function renderMcpOperationsSection'));
  assert.match(loadMore, /count=\$\{nextCount\}&firstPaint=1/);
  assert.match(loadMore, /hasMore:/);
  const route = server.slice(server.indexOf("app.get('/completions/:project'"), server.indexOf("app.post('/completions/:project/refresh'"));
  const firstPaint = route.slice(route.indexOf('if (firstPaint)'), route.indexOf('const number ='));
  assert.match(firstPaint, /total,/);
  assert.match(firstPaint, /hasMore:/);
});
