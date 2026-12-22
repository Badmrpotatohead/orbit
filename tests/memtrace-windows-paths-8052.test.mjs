import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const panelSource = readFileSync(new URL('../src/modules/memtrace-panel.js', import.meta.url), 'utf8');
const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function escJsAttr(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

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

function evaluateInlineHandler(html, functionName) {
  const match = html.match(new RegExp(`onclick="([^"]*${functionName}[^"]*)"`));
  assert.ok(match, `${functionName} inline handler must render`);
  const calls = [];
  const context = {
    event: { stopPropagation() {} },
    [functionName](...args) { calls.push(args); },
  };
  const handler = vm.runInNewContext(`(function () { ${match[1]} })`, context);
  const element = { disabled: false, textContent: '' };
  handler.call(element);
  return { calls, element };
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
    state: { statuses: [] },
  };
  context.window = context;
  vm.runInNewContext(panelSource, context, { filename: 'memtrace-panel.js' });
  return context;
}

test('Memtrace Register/Reindex rows and pipeline Register now preserve Windows paths', () => {
  const paths = [
    String.raw`C:\Users\user\Documents\Example IT Project 2`,
    String.raw`R:\projetos\xpto\it's here`,
  ];

  for (const path of paths) {
    for (const [indexState, functionName] of [
      ['not-indexed', 'memtraceRegisterProject'],
      ['indexed', 'memtraceReindexProject'],
    ]) {
      const ctx = loadPanelContext();
      ctx._memtraceProjectsIndexList = [{
        slug: 'kpmg', name: 'Example IT Project 2', path, indexState, nodeCount: indexState === 'indexed' ? 12 : 0,
      }];
      const { calls } = evaluateInlineHandler(ctx._memtraceProjectsListHtml(), functionName);
      assert.deepEqual(calls, [['kpmg', path]], `${functionName} should receive the original path`);
    }

    const pipelineContext = {
      esc: (value) => String(value ?? ''),
      escJsAttr,
      _rpPreflightFromItem: (item) => item.preflight_json,
      _orbitMemtraceEnabled: null,
      _orbitMemtraceReady: null,
      _orbitMemtracePreflightDisabled: false,
      _orbitCodeImpactCheckEnabled: true,
      _orbitMemtracePreflightEnvOverride: false,
      _rpDensityMode: 'basic',
      _rpCodeImpactCollapsed: new Set(),
      getActiveProject: () => 'kpmg',
      _memtraceProjectsIndexList: [{ slug: 'kpmg', path, indexState: 'not-indexed' }],
    };
    vm.createContext(pipelineContext);
    vm.runInContext(functionSource(pipelineSource, 'rpCodeImpactSectionHtml'), pipelineContext);
    const html = pipelineContext.rpCodeImpactSectionHtml({
      queueRowId: 1,
      status: 'pending_approval',
      preflight_json: { status: 'unavailable' },
    });
    const { calls, element } = evaluateInlineHandler(html, 'memtraceRegisterProject');
    assert.deepEqual(calls, [['kpmg', path]], 'pipeline Register now should receive the original path');
    assert.equal(element.disabled, true);
    assert.equal(element.textContent, 'Registering…');
  }
});
