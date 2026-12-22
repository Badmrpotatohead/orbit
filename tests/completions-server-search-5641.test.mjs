import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('#5641 completion search is debounced and server-authoritative', () => {
  const search = dashboard.slice(
    dashboard.indexOf('async function _runPdCompletionSearch'),
    dashboard.indexOf('function setCompValidationFilter'),
  );
  assert.match(search, /search: query/);
  assert.match(search, /setTimeout\(\(\) => _runPdCompletionSearch\(winId, query, requestId\), 250\)/);
  assert.match(search, /status: 'complete', total: Number\(raw\?\.total/);
  assert.match(dashboard, /Completion search is warming the server projection/);
  assert.match(search, /_pdCompletionBaseData/);
});

test('#5641 completion route accepts #number and numeric-prefix searches', () => {
  const route = server.slice(
    server.indexOf("app.get('/completions/:project'"),
    server.indexOf("app.post('/completions/:project/refresh'"),
  );
  assert.match(route, /searchQuery\.replace\(\/\^#\//);
  assert.match(route, /num\.startsWith\(numberSearchQuery\)/);
  assert.match(route, /response\.total = total/);
});
