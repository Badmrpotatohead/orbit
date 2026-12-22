// Prompt #6706 — unchanged-snapshot structural DOM writes (#6623 contract).
//
// The endurance authority gate `unchangedSnapshotWritesZero` counts childList
// mutations (added + removed nodes) under #rp-pipeline-list while an unchanged
// snapshot refresh settles (scripts/performance-recovery-renderer-soak-electron.mjs
// MutationObserver + the `unchangedSnapshotStructuralWrites` diff). It failed
// with exactly 6 in every lane: the wall-clock label tickers rewrite ticking
// text via `el.textContent = …`, and a textContent assignment REPLACES the
// child text node — one removed + one added node per label, i.e. a structural
// childList write for each of the 3 running cards' timers per tick.
//
// #6623 rules that observation time advancing must not cause structural DOM
// writes. The tickers must therefore write through the existing text node
// (`firstChild.nodeValue = …`, a characterData mutation) so the label text
// still advances while the DOM keeps the same nodes.
//
// These tests reproduce the harness measurement: observe childList mutations
// under #rp-pipeline-list exactly the way the soak authority does, run one
// ticker pass that genuinely changes the label text, and require ZERO
// structural writes. Red before the fix (textContent replacement), green after.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dashboardSource = readFileSync(path.join(root, 'src', 'dashboard.html'), 'utf8');
const pipelineSource = readFileSync(path.join(root, 'src', 'modules', 'pipeline.js'), 'utf8');

// Brace-matching function extractor that understands strings, template
// literals, and comments (the production tickers carry apostrophes inside
// comments, which a quote-only matcher misreads as string openers).
function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist in the production source`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = bodyStart; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (char === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') { blockComment = false; index += 1; }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '/' && next === '/') { lineComment = true; index += 1; continue; }
    if (char === '/' && next === '*') { blockComment = true; index += 1; continue; }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  assert.fail(`Could not find the end of ${name}`);
}

// The soak authority's structural-write measurement, verbatim in behavior:
// childList added + removed node counts for mutation targets inside (or being)
// #rp-pipeline-list. characterData mutations are NOT observed — in-place text
// updates are the sanctioned way for wall-clock labels to advance.
function createStructuralWriteCounter(window) {
  const counter = { writes: 0 };
  const observer = new window.MutationObserver(() => {});
  observer.observe(window.document.documentElement, { childList: true, subtree: true });
  counter.drain = () => {
    for (const record of observer.takeRecords()) {
      if (!record.target?.closest?.('#rp-pipeline-list') && record.target?.id !== 'rp-pipeline-list') continue;
      counter.writes += record.addedNodes.length + record.removedNodes.length;
    }
    return counter.writes;
  };
  counter.reset = () => { counter.drain(); counter.writes = 0; };
  counter.disconnect = () => observer.disconnect();
  return counter;
}

test('Prompt #6706 — elapsed live ticker advances 3 running timers with zero structural writes under #rp-pipeline-list', () => {
  const startedIso = new Date(Date.now() - 61_000).toISOString();
  const cards = [1, 2, 3].map((index) => `
    <article class="rp-pipeline-card" data-render-key="prompt:soak:${index}" data-rp-reducer-owned="running" data-item-id="1000${index}">
      <span data-rp-status-badge data-rp-running-field="status">Running</span>
      <span class="rp-elapsed-live rp-elapsed-green" data-rp-running-field="timer"
        data-rp-elapsed-live-eligible="1"
        data-started="${startedIso}" data-started-at="${startedIso}"
        data-prefix="running ">running 0s</span>
    </article>`).join('');
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <div class="rp-pipeline-list" id="rp-pipeline-list" data-density="basic">
      <div id="rp-pipeline-content" style="display:contents">
        <div id="rp-running-reducer-root" data-rp-reducer-cards="running">${cards}</div>
      </div>
    </div>
  </body></html>`, { runScripts: 'outside-only' });
  const win = dom.window;

  // Production collaborators outside the ticker under test.
  let tick = null;
  win.setInterval = (callback) => { tick = callback; return 6706; };
  win.clearInterval = () => {};
  win._elapsedColorClass = () => 'rp-elapsed-green';
  win._updateApolloStuckBadge = () => {};
  win._rpPipelineElapsedNodeEligible = () => true;

  const counter = createStructuralWriteCounter(win);
  win.eval(`var _elapsedTimerInterval = null;\n${extractFunction(dashboardSource, 'startElapsedTimerTick')}`);
  counter.reset();
  win.eval('startElapsedTimerTick()'); // runs one tick synchronously

  const timers = [...win.document.querySelectorAll('.rp-elapsed-live')];
  assert.equal(timers.length, 3);
  for (const timer of timers) {
    // The label must still ADVANCE — the fix may not silence the ticker.
    assert.equal(timer.textContent, 'running 1m 1s');
  }
  const structuralWrites = counter.drain();
  counter.disconnect();
  // #6623: observation time advancing is not a semantic change; the tick must
  // produce no childList write (the parent regression measured exactly 6 here —
  // 3 running timers x (1 removed + 1 added text node)).
  assert.equal(structuralWrites, 0,
    `elapsed ticker produced ${structuralWrites} structural childList writes under #rp-pipeline-list for an observation-time-only advance`);

  assert.ok(tick, 'ticker interval must still be registered');
});

test('Prompt #6706 — relative-ago label ticker rewrites finished/duration/patterns labels with zero structural writes', () => {
  const finishedIso = new Date(Date.now() - 9 * 60_000).toISOString();
  const runningIso = new Date(Date.now() - 75_000).toISOString();
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <div class="rp-pipeline-list" id="rp-pipeline-list">
      <div id="rp-pipeline-content" style="display:contents">
        <div id="rp-history-reducer-root" data-rp-reducer-cards="history">
          <article class="rp-pipeline-card" data-render-key="prompt:soak:9" data-rp-reducer-owned="history">
            <span data-rp-ago="${finishedIso}" data-rp-ago-prefix="finished ">finished just now</span>
          </article>
        </div>
        <div id="rp-running-reducer-root" data-rp-reducer-cards="running">
          <article class="rp-pipeline-card" data-render-key="prompt:soak:8" data-rp-reducer-owned="running">
            <span data-rp-duration-since="${runningIso}">0s</span>
          </article>
        </div>
        <div id="rp-patterns-lane">
          <span data-rp-ago-kind="patterns" data-rp-ago-prefix="background scan · updated ">background scan · updated just now</span>
        </div>
      </div>
    </div>
  </body></html>`, { runScripts: 'outside-only' });
  const win = dom.window;

  win.rpPipelineRelativeTime = () => '9m ago';
  win._rpPatternsUpdatedLabel = () => '9 min ago';

  const counter = createStructuralWriteCounter(win);
  counter.reset();
  // The in-place label writer ships with the fix; extract it when present so
  // the production ticker runs with its real collaborator (at the pre-fix
  // parent it does not exist and the ticker writes textContent directly).
  const labelWriter = pipelineSource.includes('function _rpTickLabelTextInPlace(')
    ? extractFunction(pipelineSource, '_rpTickLabelTextInPlace')
    : '';
  win.eval(`${labelWriter}\n${extractFunction(pipelineSource, '_rpTickRelativeAgoLabels')}\n_rpTickRelativeAgoLabels();`);

  // Every label genuinely changed text — the tick may not be skipped.
  assert.equal(win.document.querySelector('[data-rp-ago]').textContent, 'finished 9m ago');
  assert.equal(win.document.querySelector('[data-rp-duration-since]').textContent, '1m 15s');
  assert.equal(win.document.querySelector('[data-rp-ago-kind="patterns"]').textContent, 'background scan · updated 9 min ago');

  const structuralWrites = counter.drain();
  counter.disconnect();
  assert.equal(structuralWrites, 0,
    `relative-ago ticker produced ${structuralWrites} structural childList writes under #rp-pipeline-list for a wall-clock-only label change`);
});

test('Prompt #6706 — a ticked label keeps a single reusable text node so future ticks stay characterData-only', () => {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <div class="rp-pipeline-list" id="rp-pipeline-list">
      <div id="rp-pipeline-content">
        <div data-rp-reducer-cards="running">
          <article class="rp-pipeline-card" data-render-key="prompt:soak:1" data-rp-reducer-owned="running">
            <span class="rp-elapsed-live" data-rp-elapsed-live-eligible="1"
              data-started="${new Date(Date.now() - 5_000).toISOString()}" data-prefix="running ">running 0s</span>
          </article>
        </div>
      </div>
    </div>
  </body></html>`, { runScripts: 'outside-only' });
  const win = dom.window;
  win.setInterval = () => 6706;
  win.clearInterval = () => {};
  win._elapsedColorClass = () => 'rp-elapsed-green';
  win._updateApolloStuckBadge = () => {};
  win._rpPipelineElapsedNodeEligible = () => true;

  win.eval(`var _elapsedTimerInterval = null;\n${extractFunction(dashboardSource, 'startElapsedTimerTick')}`);
  const timer = win.document.querySelector('.rp-elapsed-live');
  const originalTextNode = timer.firstChild;
  win.eval('startElapsedTimerTick()');
  assert.equal(timer.textContent, 'running 5s');
  assert.equal(timer.childNodes.length, 1, 'ticked label must hold exactly one text node');
  assert.strictEqual(timer.firstChild, originalTextNode,
    'the tick must reuse the existing text node (characterData write), not replace it');
});
