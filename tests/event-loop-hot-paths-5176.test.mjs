import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

async function source(relativePath) {
  return readFile(new URL(`../${relativePath}`, import.meta.url), 'utf8');
}

function between(text, start, end) {
  const from = text.indexOf(start);
  assert.notEqual(from, -1, `missing source marker: ${start}`);
  const to = text.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `missing source marker: ${end}`);
  return text.slice(from, to);
}

test('credits, relay, version, and health polling paths contain no synchronous IO or child process work', async () => {
  const [server, credits, stripe] = await Promise.all([
    source('src/server.js'),
    source('src/credits.js'),
    source('src/routes/stripe.js'),
  ]);

  assert.doesNotMatch(credits, /\b(?:getSecret|isVaultInitialized|readFileSync|statSync|spawnSync|execSync)\b/);
  assert.doesNotMatch(stripe, /\b(?:getSecret|isVaultInitialized|readFileSync|statSync|spawnSync|execSync)\b/);

  const relay = between(server, "app.get('/relay/status'", "app.get('/api/nodes'");
  const version = between(server, "app.get('/version'", '// Gemini Quota Events');
  const health = between(server, 'function sendFastHealth', "app.get('/api/diagnostics/projection-backpressure'");
  for (const hotPath of [relay, version, health]) {
    assert.doesNotMatch(hotPath, /\b(?:getSecret|isVaultInitialized|readFileSync|statSync|spawn|spawnSync|execFile|execSync|getDb)\b/);
  }
});

test('/queue/all reads its database snapshot only through the read-only worker', async () => {
  const [queueRoutes, workerDb] = await Promise.all([
    source('src/routes/queue.js'),
    source('src/queue-all-worker-db.js'),
  ]);
  assert.doesNotMatch(queueRoutes, /_legacyQueueAllHandler|_getQueueAllLegacyRows|readLegacyQueueAllRowsOffThread/);
  assert.match(queueRoutes, /const _queueAllWorkerHandler/);
  assert.doesNotMatch(workerDb, /^import\s+Database\s+from\s+['"]better-sqlite3['"]/m);
  assert.match(workerDb, /createRequire\(import\.meta\.url\)/);
  assert.match(workerDb, /query_only\s*=\s*ON/);
});

test('server-loaded request modules contain no direct synchronous git subprocesses', async () => {
  const paths = [
    'src/server.js',
    'src/mcp-server.js',
    'src/routes/queue.js',
    'src/routes/coordinator.js',
    'src/routes/onboarding.js',
    'src/routes/settings.js',
  ];
  for (const path of paths) {
    const text = await source(path);
    assert.doesNotMatch(text, /spawnSync\(\s*['"]git['"]|execSync\([^\n]*\bgit\b/i, path);
  }
});
