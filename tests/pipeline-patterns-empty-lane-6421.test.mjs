import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboardCss = fs.readFileSync(path.join(root, 'src/dashboard.css'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const paramsClose = source.indexOf(')', match.index);
  const open = source.indexOf('{', paramsClose);
  let depth = 1;
  let index = open + 1;
  let quote = null;
  let escaped = false;
  while (index < source.length && depth > 0) {
    const char = source[index++];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}') depth--;
  }
  return source.slice(match.index, index);
}

function createPatternsDom() {
  const dom = new JSDOM(
    '<div id="rp-pipeline-content"><div id="rp-launchpad-reducer-root" data-rp-reducer-owned="launchpad"></div></div>',
    { runScripts: 'outside-only' },
  );
  dom.window.eval(`
    var _rpDensityMode = 'advanced';
    var _rpFeedFilter = 'all';
    var _rpPatterns = [];
    var _rpPatternsVisible = true;
    var _rpPatternsDismissed = {};
    function _rpBuildRulePatterns() { return []; }
    function _rpPatternDismissed(id) { return !!_rpPatternsDismissed[String(id)]; }
    function _rpPatternsUpdatedLabel() { return 'just now'; }
    function _rpPatternDomId(id) { return String(id); }
    function esc(value) { return String(value); }
    function escJsAttr(value) { return String(value); }
  `);
  dom.window.eval(extractFunction(pipelineSource, '_rpPatternsLaneHtml'));
  dom.window.eval(extractFunction(pipelineSource, '_rpRefreshPatternsLane'));
  dom.window.eval(extractFunction(pipelineSource, '_rpTickRelativeAgoLabels'));
  return dom;
}

test('the rule builder leaves a genuinely empty pattern list empty', () => {
  const context = vm.createContext({ console });
  Object.assign(context, {
    _rpPipelineData: [],
    _rpOrbitDeltaEntryCount: 0,
    _rpVerdictIntegrityCount: 0,
    _rpPatternsUpdatedAt: 0,
    _rpCurrentProjectSlug: () => 'other-project',
    _rpBuildRetryFailurePatterns: () => [],
    _rpIsTerminalPatternItem: () => false,
    _rpPatternTimeMs: () => 0,
    _rpPatternDismissed: () => false,
  });
  vm.runInContext(extractFunction(pipelineSource, '_rpBuildRulePatterns'), context);

  assert.deepEqual(Array.from(context._rpBuildRulePatterns()), []);
  assert.doesNotMatch(pipelineSource, /id:\s*['"]clean['"][\s\S]{0,240}clean day/);
});

test('an empty or fully dismissed pattern set emits no lane wrapper or empty-state copy', () => {
  const dom = createPatternsDom();

  assert.equal(dom.window._rpPatternsLaneHtml(), '');
  dom.window.eval(`
    _rpPatterns = [{ id: 'dismissed', text: 'Dismissed real pattern' }];
    _rpPatternsDismissed.dismissed = 1;
  `);
  assert.equal(dom.window._rpPatternsLaneHtml(), '');
  assert.doesNotMatch(pipelineSource, /Nothing to flag in the last 24 hours/);
});

test('a real pattern keeps the existing lane header, count chip, body, and updated stamp', () => {
  const dom = createPatternsDom();
  dom.window.eval(`
    _rpPatterns = [{
      id: 'real-pattern',
      icon: 'warning',
      tone: 'var(--rp-state-failed)',
      text: 'A real pattern remains visible.',
      count: 3,
      action: 'View',
      filter: 'errors'
    }];
  `);

  const fragment = JSDOM.fragment(dom.window._rpPatternsLaneHtml());
  const lane = fragment.querySelector('#rp-patterns-lane');
  assert.ok(lane);
  assert.equal(lane.style.marginBottom, '16px');
  assert.equal(lane.querySelector('[data-rp-section="patterns"]')?.textContent.includes('Patterns we noticed'), true);
  assert.equal(lane.textContent.includes('A real pattern remains visible.'), true);
  assert.equal(lane.textContent.includes('3'), true);
  assert.equal(lane.querySelector('[data-rp-ago-kind="patterns"]')?.textContent, 'background scan · updated just now');
});

test('the lane appears and disappears in place without reload or an orphaned gap element', () => {
  const dom = createPatternsDom();
  const content = dom.window.document.getElementById('rp-pipeline-content');

  assert.doesNotThrow(() => dom.window._rpRefreshPatternsLane());
  assert.equal(dom.window.document.getElementById('rp-patterns-lane'), null);
  assert.equal(content.firstElementChild.id, 'rp-launchpad-reducer-root');
  assert.doesNotThrow(() => dom.window._rpTickRelativeAgoLabels());

  dom.window.eval(`_rpPatterns = [{ id: 'live', text: 'Live pattern' }];`);
  assert.doesNotThrow(() => dom.window._rpRefreshPatternsLane());
  assert.equal(content.firstElementChild.id, 'rp-patterns-lane');
  assert.equal(content.children[1].id, 'rp-launchpad-reducer-root');

  dom.window.eval(`_rpPatterns = [];`);
  assert.doesNotThrow(() => dom.window._rpRefreshPatternsLane());
  assert.equal(dom.window.document.getElementById('rp-patterns-lane'), null);
  assert.equal(content.firstElementChild.id, 'rp-launchpad-reducer-root');

  dom.window.eval(`
    _rpPatterns = [{ id: 'filtered', text: 'Filtered pattern' }];
    _rpFeedFilter = 'errors';
  `);
  assert.doesNotThrow(() => dom.window._rpRefreshPatternsLane());
  assert.equal(dom.window.document.getElementById('rp-patterns-lane'), null);
});

test('pipeline concatenation tolerates an empty lane and no first-child CSS reserves its space', () => {
  assert.match(
    pipelineSource,
    /patternsHtml\+needsAttentionPanelHtml\+reducerSectionOrder\.map\(_rpReducerRootHtml\)\.join\(''\)/,
  );
  assert.doesNotMatch(dashboardCss, /#rp-pipeline-content\s*>\s*[^,{]*:first-child/);
});
