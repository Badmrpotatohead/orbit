import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  MEMTRACE_LIMIT_KEYS,
  parseMemtraceSettingsOutput,
  selectMemtraceLimitSettings,
  validateMemtraceLimitValue,
} from '../src/memtrace-settings-limits.js';

const fixture = readFileSync(new URL('./fixtures/memtrace-settings-list-banner.txt', import.meta.url), 'utf8');

test('settings JSON parser ignores the update banner and CPU line', () => {
  const parsed = parseMemtraceSettingsOutput(fixture, '');
  assert.deepEqual(selectMemtraceLimitSettings(parsed).map(setting => setting.key), MEMTRACE_LIMIT_KEYS);
  assert.deepEqual(parsed.pendingRestart, ['MEMTRACE_MAX_THREADS']);
});

function mountLimitRoutes() {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('  async function _memtraceReadLimitSettings()');
  const end = source.indexOf("  app.post('/api/memtrace/config'", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const routes = {};
  const calls = [];
  const context = {
    app: {
      get(path, ...handlers) { routes[`GET ${path}`] = handlers.at(-1); },
      post(path, ...handlers) { routes[`POST ${path}`] = handlers.at(-1); },
    },
    requireLocalhost() {},
    express: { json: () => () => {} },
    MEMTRACE_LIMIT_KEYS,
    parseMemtraceSettingsOutput,
    selectMemtraceLimitSettings,
    validateMemtraceLimitValue,
    _memtraceRunWorkspaceCli: async args => {
      calls.push(args);
      return args[1] === 'list'
        ? { status: 0, stdout: fixture, stderr: '' }
        : { status: 0, stdout: '', stderr: '' };
    },
  };
  vm.runInNewContext(source.slice(start, end), context);
  return { routes, calls };
}

async function postLimit(body) {
  const { routes, calls } = mountLimitRoutes();
  let status = 200;
  let data = null;
  const response = {
    status(value) { status = value; return response; },
    json(value) { data = value; },
  };
  await routes['POST /api/memtrace/limits']({ body }, response);
  return { status, data, calls };
}

test('POST rejects a key outside the four CPU limit settings', async () => {
  const response = await postLimit({ key: 'MEMTRACE_DEBUG', value: true });
  assert.equal(response.status, 400);
  assert.equal(response.calls.length, 0);
});

test('POST rejects an out-of-range slider value from runtime metadata', async () => {
  const response = await postLimit({ key: 'MEMTRACE_MAX_THREADS', value: 65 });
  assert.equal(response.status, 400);
  assert.match(response.data.error, /between 1 and 64/);
  assert.equal(response.calls.length, 1);
});

test('spawn environment does not inject any CPU limit setting', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const start = source.indexOf('function _buildMemtraceSpawnEnvSync()');
  const end = source.indexOf('\nasync function _fallbackImportedMemtraceLicenseToOem', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const block = source.slice(start, end);
  for (const key of MEMTRACE_LIMIT_KEYS) assert.doesNotMatch(block, new RegExp(key));
});

test('panel exposes read-back controls, environment override copy, restart action, and settings path', () => {
  const source = readFileSync(new URL('../src/modules/memtrace-panel.js', import.meta.url), 'utf8');
  assert.match(source, /fetch\('\/api\/memtrace\/limits'/);
  assert.match(source, /Set by an environment variable; this control has no effect/);
  assert.match(source, /Changes apply after restart\./);
  assert.match(source, /onclick="memtraceConfirmRestart\(\)"/);
  assert.match(source, /More Memtrace settings/);
  assert.match(source, /\/api\/memtrace\/limits\/path/);
  assert.match(source, /limits:\s*\{\s*loaded: _memtraceLimits\.loaded/);
  assert.doesNotMatch(source, /Half your fast cores|Chosen for your machine/);
});

