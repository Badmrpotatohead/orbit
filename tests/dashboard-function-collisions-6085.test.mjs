import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const memtraceSource = readFileSync(new URL('../src/modules/memtrace-panel.js', import.meta.url), 'utf8');
const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const settingsSource = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const allowlist = JSON.parse(readFileSync(new URL('../duplicate-function-allowlist.json', import.meta.url), 'utf8'));

const collisionNames = [
  '_mtIcon',
  '_pluginsSettingsHtml',
  'renderPluginsSettings',
  '_memtraceNormalizePathForMatch',
  '_rpPromptNumberIsValid',
  '_rpPipelineDisplayDescription',
];

function extractFunction(source, name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(source);
  assert.ok(match, `${name} declaration not found`);
  const start = match.index;
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

test('all six dashboard copies and allowlist exceptions are removed', () => {
  for (const name of collisionNames) {
    assert.doesNotMatch(dashboardSource, new RegExp(`function\\s+${name}\\s*\\(`));
  }
  assert.deepEqual(allowlist.collisions, []);
});

test('the live icon helper preserves Model Tiers classes and Memtrace colors', () => {
  const context = vm.createContext({
    MT: { textMuted: '#887766' },
    esc: value => String(value),
  });
  vm.runInContext(extractFunction(memtraceSource, '_mtIcon'), context);

  const spinner = context._mtIcon('progress_activity', 15, 'spin');
  assert.match(spinner, /class="material-symbols-outlined spin"/);
  assert.doesNotMatch(spinner, /color:/);

  const chevron = context._mtIcon('expand_more', 18, 'mt-tier-chev');
  assert.match(chevron, /class="material-symbols-outlined mt-tier-chev"/);

  const colored = context._mtIcon('warning', 14, '#b23a3a', 1);
  assert.doesNotMatch(colored, /class="[^"]*#b23a3a/);
  assert.match(colored, /color:#b23a3a/);
  assert.match(colored, /'FILL' 1/);
});

test('queue-row fallbacks remain renderable without accepting empty or malformed prompt numbers', () => {
  const context = vm.createContext({});
  vm.runInContext(extractFunction(pipelineSource, '_rpPromptNumberIsValid'), context);

  assert.equal(context._rpPromptNumberIsValid({ promptNumberParsed: false, promptNumber: 42 }), true);
  assert.equal(context._rpPromptNumberIsValid({ promptNumberParsed: false, promptNumber: '  ' }), false);
  assert.equal(context._rpPromptNumberIsValid({ promptNumberParsed: true, promptNumber: 'NEXT' }), true);
  assert.equal(context._rpPromptNumberIsValid({ promptNumber: '6085' }), true);
  assert.equal(context._rpPromptNumberIsValid({ promptNumber: 'q42' }), false);
});

test('live pipeline descriptions and Plugins settings markup retain their UI contracts', () => {
  const pipelineContext = vm.createContext({});
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineDisplayDescription'), pipelineContext);
  assert.equal(
    pipelineContext._rpPipelineDisplayDescription({ description: '[Orbit] Prompt #6085 — Resolve collisions' }),
    'Resolve collisions',
  );
  assert.equal(pipelineContext._rpPipelineDisplayDescription({ description: '' }), '—');

  const settingsContext = vm.createContext({
    _st2PageHeader: value => `<h1>${value}</h1>`,
    _st2SectionLabel: value => `<h2>${value}</h2>`,
    _st2RowGroup: rows => rows.join(''),
    _st2Row: title => `<p>${title}</p>`,
  });
  vm.runInContext(extractFunction(settingsSource, 'renderPluginsSettings'), settingsContext);
  const html = settingsContext.renderPluginsSettings();
  assert.match(html, /id="plugins-settings-panel"/);
  assert.match(html, />Plugins</);
  assert.match(html, /Loading plugins/);
  assert.match(settingsSource, /function _pluginsSettingsHtml\(st\)/);
});
