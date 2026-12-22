// Prompt #5496 — the renderer owns pipeline viewport stability.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  if (!match) throw new Error(`Missing production helper ${name}`);
  let parens = 0;
  let signatureEnd = match.index;
  for (; signatureEnd < source.length; signatureEnd++) {
    if (source[signatureEnd] === '(') parens++;
    else if (source[signatureEnd] === ')' && --parens === 0) break;
  }
  const open = source.indexOf('{', signatureEnd);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth++;
    else if (source[cursor] === '}') depth--;
    cursor++;
  }
  return source.slice(match.index, cursor);
}

test('viewport restore calculation is pure and anchor-based', () => {
  const { _rpResolvePipelineViewportRestore } = new Function(`${extractFunction('_rpResolvePipelineViewportRestore')}; return { _rpResolvePipelineViewportRestore };`)();
  const snapshot = { scrollTop: 240, resetScroll: false, anchor: { id: 'history-4', offset: 18 } };
  assert.equal(_rpResolvePipelineViewportRestore(snapshot, { anchorOffset: 58 }), 280);
  assert.equal(_rpResolvePipelineViewportRestore(snapshot, { anchorOffset: null }), 240);
  assert.equal(_rpResolvePipelineViewportRestore({ ...snapshot, resetScroll: true }, { anchorOffset: 58 }), 0);
});

test('DOM viewport transaction preserves by default; resetScroll is the only zeroing path', () => {
  const dom = new JSDOM('<!doctype html><div id="rp-pipeline-list"><article data-item-id="history-4"></article></div>', { runScripts: 'outside-only' });
  const { window } = dom;
  window.CSS = { escape: value => String(value) };
  window._rpUserScrollRevision = 0;
  window._rpMarkProgrammaticPipelineScroll = () => {};
  window.eval(`${extractFunction('_rpResolvePipelineViewportRestore')}\n${extractFunction('_rpCapturePipelineViewport')}\n${extractFunction('_rpRestorePipelineViewport')}`);
  const list = window.document.getElementById('rp-pipeline-list');
  const card = list.querySelector('[data-item-id]');
  list.getBoundingClientRect = () => ({ top: 0 });
  card.getBoundingClientRect = () => ({ top: 10, bottom: 40 });
  list.scrollTop = 180;

  const preserved = window._rpCapturePipelineViewport(list);
  list.scrollTop = 0; // model a DOM rebuild collapsing the scroller
  window._rpRestorePipelineViewport(list, preserved);
  assert.equal(list.scrollTop, 180);

  const reset = window._rpCapturePipelineViewport(list, { resetScroll: true });
  list.scrollTop = 180;
  window._rpRestorePipelineViewport(list, reset);
  assert.equal(list.scrollTop, 0);
});

test('all full renders route through the shared viewport transaction', () => {
  const render = extractFunction('rpPipelineRender');
  assert.match(render, /_rpCapturePipelineViewport\(list, mutationOptions\)/);
  assert.match(render, /_rpRestorePipelineViewport\(list, _rpViewport\)/);
  assert.doesNotMatch(render, /list\.scrollTop\s*=\s*0/);
  assert.match(source, /rpPipelineRefresh\(\{ force: true, resetScroll: true \}\)/);
});
