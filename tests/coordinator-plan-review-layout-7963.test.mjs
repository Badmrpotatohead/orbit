import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { parse } from 'acorn';
import postcss from 'postcss';

const source = readFileSync(new URL('../src/modules/coordinator.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
const gate1Css = css.slice(css.indexOf('  /* Gate 1 — subtask cards */'), css.indexOf('  .coord-gate1-phase-label'));
const settingsSource = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function host(width = 1600, height = 900) {
  const dom = new JSDOM('<body></body>', { url: 'http://localhost/' });
  Object.defineProperties(dom.window, { innerWidth: { value: width }, innerHeight: { value: height } });
  const context = vm.createContext({ window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, setTimeout: () => 0, console, state: { settings: {} }, esc: value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;') });
  vm.runInContext(source, context);
  return { dom, context };
}

function plan(phases = 3) {
  return { id: 66, title: 'Plan Review fixture', project: 'fixture', shared_context: 'Shared instructions', subtasks: Array.from({ length: phases * 2 }, (_v, index) => ({ id: index + 1, title: 'Readable subtask with a longer title', prompt: 'Implement the specified fixture work and verify its result.', phase: Math.floor(index / 2) + 1, complexity: 'medium', files_touched: ['src/example.js'], depends_on: [] })) };
}

// Resolve authored declarations for a viewport without pretending JSDOM has a
// browser layout engine. This checks responsive rules, not pixel measurements.
function declarations(selector, width) {
  const result = {};
  postcss.parse(gate1Css).walkRules(rule => {
    if (!rule.selectors.includes(selector)) return;
    let parent = rule.parent;
    while (parent) {
      if (parent.type === 'atrule' && parent.name === 'media') {
        const max = parent.params.match(/max-width:\s*(\d+)px/);
        const min = parent.params.match(/min-width:\s*(\d+)px/);
        if ((max && width > Number(max[1])) || (min && width < Number(min[1]))) return;
      }
      parent = parent.parent;
    }
    rule.walkDecls(decl => { result[decl.prop] = decl.value; });
  });
  return result;
}

test('changed UI scripts, inline dashboard scripts and Gate 1 stylesheet parse', () => {
  parse(source, { ecmaVersion: 'latest' });
  parse(settingsSource, { ecmaVersion: 'latest' });
  const dom = new JSDOM(dashboard);
  for (const script of dom.window.document.querySelectorAll('script:not([src])')) {
    if (script.type && !['text/javascript', 'module'].includes(script.type)) continue;
    parse(script.textContent, { ecmaVersion: 'latest', sourceType: script.type === 'module' ? 'module' : 'script' });
  }
  assert.ok(postcss.parse(gate1Css));
});

test('Plan Review distinguishes an actual fallback, explicit Gemini, and historical metadata on both advisor outcomes', () => {
  const { dom, context } = host();
  for (const applied of [true, false]) {
    const data = plan();
    data.advisor = { applied, model: 'gemini-3.1-flash-lite', requestedModel: 'gpt-6-luna', raw: { shared_context: '', subtasks: [] }, revised: { shared_context: '', subtasks: [] } };
    dom.window.document.body.innerHTML = context._coordGate1AdvisorDiffHtml(data);
    assert.match(dom.window.document.body.textContent, /Requested GPT-6 Luna · Fallback: Gemini 3\.1 Flash-Lite/);
    data.advisor.requestedModel = 'gemini-3.1-flash-lite';
    dom.window.document.body.innerHTML = context._coordGate1AdvisorDiffHtml(data);
    assert.match(dom.window.document.body.textContent, /Gemini 3\.1 Flash-Lite/);
    assert.doesNotMatch(dom.window.document.body.textContent, /Fallback|Requested/);
    delete data.advisor.requestedModel;
    data.advisor.model = 'claude-opus-4-8';
    assert.match(context._coordGate1AdvisorDiffHtml(data), /Claude Opus 4\.8/);
    assert.doesNotMatch(context._coordGate1AdvisorDiffHtml(data), /Fallback/);
  }
});

for (const [width, height] of [[1600, 900], [1280, 800], [1920, 1080], [390, 844]]) {
  test(`static DOM/style viewport ${width}x${height}: compact actions, natural cards, scrollable phases and attached footer`, () => {
    const { dom, context } = host(width, height);
    const html = context._coordModeRenderGate1(plan());
    dom.window.document.body.innerHTML = html;
    const document = dom.window.document;
    assert.equal(document.querySelectorAll('.coord-gate1-phase').length, 3);
    assert.equal(document.querySelectorAll('.coord-gate1-subtask-card').length, 6);
    for (const tile of document.querySelectorAll('.coord-gate1-add-subtask')) {
      assert.equal(tile.style.flexBasis, 'auto');
      assert.equal(tile.style.flexGrow, '0');
      assert.equal(tile.style.width, '100%');
      assert.equal(tile.style.height, '');
    }
    for (const card of document.querySelectorAll('.coord-gate1-subtask-card')) {
      assert.equal(card.style.flexBasis, 'auto');
      assert.equal(card.style.width, '100%');
      assert.ok(card.querySelector('select[title="Route this subtask"]'));
      assert.ok(card.querySelector('button[title="Edit subtask"]'));
      assert.equal(card.querySelector('.coord-gate1-card-title').style.whiteSpace, 'normal');
    }
    assert.equal(declarations('.coord-gate1-phases', width)['align-items'], 'flex-start');
    assert.equal(declarations('.coord-gate1-phases', width)['overflow-x'], 'auto');
    assert.equal(declarations('.coord-gate1-phase', width).flex, '1 0 320px');
    assert.equal(declarations('.coord-gate1-review', width).flex, '0 0 auto');
    assert.equal(declarations('.coord-gate1-review-body > *', width).flex, '0 0 auto');
    assert.equal(declarations('.coord-gate1-review-footer', width)['flex-wrap'], 'wrap');
    const body = document.querySelector('.coord-gate1-review-body');
    assert.match(body.textContent, /Cost estimate|Estimated cost/i);
    assert.match(body.textContent, /Shared context/);
    assert.match(body.textContent, /Coming soon/);
    const footer = document.querySelector('.coord-gate1-review-footer');
    assert.equal(body.nextElementSibling, footer);
    assert.equal(footer.querySelector('#coord-mode-approve-btn').dataset.orbitNativeAction, 'prepared-approval');
    assert.equal(footer.querySelector('#coord-mode-approve-btn').getAttribute('onclick'), '_coordModeApproveGate1()');
    assert.doesNotMatch(html, /height:100%|flex:1 1 auto|flex:0 0 290px/);
    if (width <= 600) {
      assert.equal(declarations('.coord-gate1-phase', width)['flex-basis'], '290px');
      assert.equal(declarations('.coord-gate1-phase:only-child', width)['flex-basis'], '100%');
      assert.equal(declarations('.coord-gate1-review', width).margin, '0');
    }
  });
}

test('list view preserves its ordering/edit controls and expanded cards use natural height', () => {
  const { dom, context } = host();
  vm.runInContext('_coordGate1PlanView = "list"; _coordGate1ExpandedCards.add(1);', context);
  dom.window.document.body.innerHTML = context._coordModeRenderGate1(plan());
  assert.equal(dom.window.document.querySelector('.coord-gate1-phases'), null);
  assert.deepEqual([...dom.window.document.querySelectorAll('.coord-gate1-subtask-card')].map(card => card.id), [1, 2, 3, 4, 5, 6].map(id => `coord-gate1-card-${id}`));
  const card = dom.window.document.querySelector('.expanded');
  assert.equal(card.style.flexBasis, 'auto');
  assert.equal(card.querySelector('.coord-gate1-card-body').style.display, 'block');
  assert.ok(card.querySelector('.coord-gate1-save-btn'));
});
