import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = brace; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`Could not extract ${name}`);
}

test('Memtrace off and Code Impact timeout render terminal states', () => {
  const sandbox = {
    esc: value => String(value),
    _rpCodeImpactTerminalHtml: (_item, message, { settingsAction = false } = {}) =>
      `<div>${message}${settingsAction ? ' Open Memtrace settings' : ''}</div>`,
    _rpPreflightFromItem: item => item.preflight_json,
    _orbitMemtraceEnabled: false,
    _orbitMemtraceReady: false,
    _orbitMemtracePreflightDisabled: false,
    _orbitCodeImpactCheckEnabled: true,
    _orbitMemtracePreflightEnvOverride: false,
    state: { _memtraceEnabled: false },
    _rpDensityMode: 'basic',
    _rpCodeImpactCollapsed: new Set(),
  };
  vm.createContext(sandbox);
  vm.runInContext(functionSource(pipeline, 'rpCodeImpactSectionHtml'), sandbox);
  const item = { queueRowId: 7, status: 'pending_approval', preflight_json: { status: 'loading' } };
  const offHtml = sandbox.rpCodeImpactSectionHtml(item);
  assert.match(offHtml, /Code Impact unavailable — Memtrace is off/);
  assert.match(offHtml, /Open Memtrace settings/);
  assert.equal(item.preflight_json.status, 'disabled');

  sandbox._orbitMemtraceEnabled = null;
  sandbox._orbitMemtraceReady = null;
  sandbox.state._memtraceEnabled = null;
  const timeoutHtml = sandbox.rpCodeImpactSectionHtml({
    queueRowId: 8, status: 'pending_approval', preflight_json: { status: 'timeout' },
  });
  assert.match(timeoutHtml, /Code Impact unavailable — the check timed out/);
  assert.doesNotMatch(timeoutHtml, /Running code impact check/);
});

test('loading subscription timeout replaces stale loading state', () => {
  let scheduled = null;
  let replaced = null;
  const card = { dataset: { queueRowId: '9', preflightLoading: '1' }, replaceWith(next) { replaced = next; } };
  const item = { queueRowId: 9, status: 'pending_approval', preflight_json: { status: 'loading' } };
  const sandbox = {
    _rpPreflightSubscriptions: new Map(),
    _rpPreflightLoadingTimers: new Map(),
    _rpPipelineData: [item],
    window: { addEventListener() {}, removeEventListener() {} },
    CSS: { escape: value => value },
    document: {
      querySelectorAll: () => [{ dataset: { queueRowId: '9', preflightLoading: '1' } }],
      querySelector: () => card,
      createElement: () => ({ content: { firstElementChild: { terminal: true } }, set innerHTML(_value) {} }),
    },
    setTimeout(fn, delay) { assert.equal(delay, 10000); scheduled = fn; return 1; },
    clearTimeout() {},
    rpApplyPreflightUpdatedEvent() {},
    rpCodeImpactSectionHtml(value) { return value.preflight_json.status; },
  };
  vm.createContext(sandbox);
  vm.runInContext(functionSource(pipeline, 'rpSyncPreflightSubscriptions'), sandbox);
  sandbox.rpSyncPreflightSubscriptions({ querySelectorAll: sandbox.document.querySelectorAll });
  assert.ok(scheduled);
  scheduled();
  assert.equal(JSON.stringify(item.preflight_json), JSON.stringify({
    status: 'timeout', reasonCode: 'CODE_IMPACT_TIMEOUT', summary: 'Code Impact check timed out.',
  }));
  assert.equal(JSON.stringify(replaced), JSON.stringify({ terminal: true }));
});

test('server settles disabled preflights instead of silently returning', () => {
  const kick = functionSource(server, '_kickOffMemtracePreflight');
  assert.match(kick, /reasonCode: 'MEMTRACE_OFF'/);
  assert.match(kick, /reasonCode: 'CODE_IMPACT_DISABLED'/);
  assert.match(kick, /persistResult\(/);
  assert.doesNotMatch(kick, /if \(!_isMemtraceEnabled\([^)]*\)\) return/);
  assert.match(server, /settled \$\{settled\}\/\$\{_rows\.length\} stale preflight/);
});
