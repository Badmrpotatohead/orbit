import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { extractRoutesFromSource } from './helpers/route-auth-inventory-extract.mjs';

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const source = readFileSync(join(srcDir, 'server.js'), 'utf8');

test('#8213 standalone Apollo Live inherits dashboard authentication', () => {
  const routes = extractRoutesFromSource(source, 'src/server.js');
  const route = routes.find((row) => row.method === 'GET' && row.path === '/apollo-live.html');
  assert.ok(route);
  assert.deepEqual(route.guards, ['_requireDashboardAuth']);
});

test('#8213 standalone page sends the fixed bundled file without stale caching', () => {
  const start = source.indexOf("  app.get('/apollo-live.html',");
  const end = source.indexOf("  app.get('/mobile/version',", start);
  let handler;
  runInNewContext(source.slice(start, end), {
    app: { get: (_path, _guard, callback) => { handler = callback; } },
    _requireDashboardAuth() {}, join, __dirname: srcDir,
  });
  const result = {};
  const res = {
    headersSent: false,
    set(name, value) { result[name] = value; return this; },
    type(value) { result.type = value; return this; },
    sendFile(path, options, callback) { result.path = path; result.options = options; result.callback = callback; return this; },
    status(value) { result.status = value; return this; },
    end() { result.ended = true; },
  };
  handler({}, res);
  assert.equal(result.path, join(srcDir, 'apollo-live.html'));
  assert.equal(result.type, 'html');
  assert.equal(result['Cache-Control'], 'no-store, no-cache, must-revalidate');
  assert.equal(result.options.etag, false);
  assert.equal(result.options.lastModified, false);
  assert.equal(result.options.dotfiles, 'allow');
  result.callback(new Error('missing file'));
  assert.equal(result.status, 404);
  assert.equal(result.ended, true);
});
