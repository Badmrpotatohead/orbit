import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function extractFunction(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist in pipeline.js`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = bodyStart; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  assert.fail(`Could not find the end of ${name}`);
}

function createLaneRenderer(patterns, dismissed = {}) {
  const context = {
    _rpDensityMode: 'advanced',
    _rpPatterns: patterns,
    _rpPatternsVisible: true,
    _rpPatternsUpdatedAt: Date.now(),
    _rpBuildRulePatterns: () => patterns,
    _rpPatternDismissed: id => dismissed[String(id)] === true,
    _rpPatternsUpdatedLabel: () => 'just now',
    _rpPatternDomId: id => String(id),
    _rpOpenPattern: () => {},
    esc: value => String(value),
    escJsAttr: value => String(value),
  };
  vm.createContext(context);
  vm.runInContext(`${extractFunction('_rpPatternsLaneHtml')}\nresult = _rpPatternsLaneHtml();`, context);
  return context.result;
}

test('zero real patterns render no pipeline lane chrome', () => {
  const html = createLaneRenderer([]);
  assert.equal(html, '');
  assert.doesNotMatch(html, /Patterns we noticed|Nothing to flag/);
  assert.doesNotMatch(extractFunction('_rpBuildRulePatterns'), /id:\s*'clean'|Nothing to flag/);
});

test('one real pattern renders the normal lane', () => {
  const html = createLaneRenderer([{
    id: 'retry-failure:42', icon: 'error', tone: 'var(--rp-state-failed)',
    text: 'A real actionable pattern.', count: 1, action: 'View', queueRowId: 42,
  }]);
  assert.match(html, /Patterns we noticed/);
  assert.match(html, /A real actionable pattern\./);
});

test('dismissing the last real pattern removes the whole lane', () => {
  const html = createLaneRenderer([{
    id: 'retry-failure:42', icon: 'error', tone: 'var(--rp-state-failed)',
    text: 'A real actionable pattern.', count: 1,
  }], { 'retry-failure:42': true });
  assert.equal(html, '');
});

test('pipeline dismissal copy promises removal and never says history remains visible', () => {
  assert.match(source, /showToast\('Removed from pipeline\.', 'success'\)/);
  assert.doesNotMatch(source, new RegExp(['Dismissed', ' — ', 'still visible in history'].join('')));
});
