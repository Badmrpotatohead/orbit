import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Memtrace parent startup disables global mining while retaining incremental watchers', async () => {
  const main = await readFile(new URL('../electron/main.js', import.meta.url), 'utf8');
  const start = main.indexOf('function _buildMemtraceSpawnEnvSync()');
  const end = main.indexOf('\nasync function _fallbackImportedMemtraceLicenseToOem()', start);
  assert.ok(start >= 0 && end > start, 'Memtrace spawn environment must remain bounded');
  const spawnEnv = main.slice(start, end);

  assert.match(spawnEnv, /env\.MEMTRACE_START_AUTOINDEX\s*=\s*'0'/);
  assert.match(spawnEnv, /env\.MEMTRACE_CORTEX\s*=\s*'off'/);
  assert.match(spawnEnv, /env\.MEMTRACE_NO_REPLAY\s*=\s*'1'/);
});

test('parent workspace startup does not persist redundant manual watches for every Orbit project', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf("runAfterDashboardIdle(\n    'memtrace project registration startup'");
  const end = server.indexOf("\n  _progress('Ready');", start);
  assert.ok(start >= 0 && end > start, 'Memtrace registration startup block must remain bounded');
  const registration = server.slice(start, end);

  assert.doesNotMatch(registration, /watchRegisteredProjects\(/);
  assert.match(registration, /ensureAllProjectsRegistered\(appConfig\.projects/);
  assert.match(server, /import \{ watchMemtraceProject \} from '\.\/memtrace-watch\.js';/);
});
