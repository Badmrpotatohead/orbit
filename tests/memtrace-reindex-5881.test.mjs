import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const panelSource = readFileSync(new URL('../src/modules/memtrace-panel.js', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function escJsAttr(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function loadPanelContext() {
  const context = {
    console,
    esc: (value) => String(value ?? ''),
    escJsAttr,
    AbortController,
    URL,
    fetch,
    setTimeout,
    clearTimeout,
    renderMemtraceView: () => {},
    state: {
      statuses: [
        { slug: 'indexed', project: 'Indexed', path: '/projects/indexed' },
        { slug: 'unindexed', project: 'Unindexed', path: '/projects/unindexed' },
      ],
    },
  };
  context.window = context;
  vm.runInNewContext(panelSource, context, { filename: 'memtrace-panel.js' });
  context.renderMemtraceView = () => {};
  return context;
}

test('Memtrace project rows render Reindex only for indexed projects', () => {
  const ctx = loadPanelContext();
  ctx._memtraceProjectsIndexList = [
    { slug: 'indexed', name: 'Indexed', path: '/projects/indexed', indexState: 'indexed', nodeCount: 12 },
    { slug: 'unindexed', name: 'Unindexed', path: '/projects/unindexed', indexState: 'not-indexed', nodeCount: 0 },
  ];

  const html = ctx._memtraceProjectsListHtml();
  const indexedRow = html.slice(html.indexOf('Indexed'), html.indexOf('Unindexed'));
  const unindexedRow = html.slice(html.indexOf('Unindexed'));
  assert.match(indexedRow, /memtraceReindexProject\('indexed','\/projects\/indexed'\)/);
  assert.doesNotMatch(indexedRow, /memtraceRegisterProject/);
  assert.match(unindexedRow, /memtraceRegisterProject\('unindexed','\/projects\/unindexed'\)/);
  assert.doesNotMatch(unindexedRow, /memtraceReindexProject/);
  assert.match(indexedRow, /title="Rebuild this project's index from scratch"/);
});

test('Memtrace reindex route validates the configured project and never invokes workspace registration', () => {
  const routeStart = serverSource.indexOf("app.post('/api/memtrace/reindex'");
  const routeEnd = serverSource.indexOf("app.post('/api/memtrace/cleanup/:tool'", routeStart);
  const route = serverSource.slice(routeStart, routeEnd);

  assert.ok(routeStart > 0, 'scoped reindex route exists');
  assert.match(route, /_resolveConfiguredMemtraceProject\(requestedSlug, requestedPath\)/);
  assert.match(route, /path must resolve to a configured project/);
  assert.match(route, /reindexMemtraceProject\(project, options\)/);
  assert.doesNotMatch(route, /ensureAllProjectsRegistered/);
});

test('Memtrace reindex route defers against active prompts and deduplicates concurrent requests', () => {
  const routeStart = serverSource.indexOf("app.post('/api/memtrace/reindex'");
  const routeEnd = serverSource.indexOf("app.post('/api/memtrace/cleanup/:tool'", routeStart);
  const route = serverSource.slice(routeStart, routeEnd);

  assert.match(route, /_memtraceReindexInFlight\.has\(project\.slug\)/);
  assert.match(route, /_memtraceReindexInFlight\.add\(project\.slug\)/);
  assert.match(route, /if \(!gate\.idle\)/);
  assert.match(route, /phase: 'deferred'/);
  assert.match(route, /queueIdle: _memtraceQueueIdleGate/);
});

test('Memtrace reindex completion refreshes the project index list and displayed node count', () => {
  assert.match(panelSource, /_sseRouter\.on\('memtrace-reindex-progress'/);
  assert.match(panelSource, /_memtraceProjectsLastFetchAt = 0;[\s\S]{0,120}void _memtraceFetchProjectsIndexList\(\)/);
  assert.match(panelSource, /nodeCount: stats\.nodeCount/);
});
