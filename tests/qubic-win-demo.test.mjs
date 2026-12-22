import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const qubic = readFileSync(new URL('../defaults/qubic-skeleton.html', import.meta.url), 'utf8');

test('win explainer is a separate diagram below the playable board', () => {
  assert.match(qubic, /<div id="board-container"><\/div>\s*<details id="win-demo"/);
  assert.match(qubic, /id="win-demo-visual"/);
  assert.match(qubic, /className = 'win-demo-plane'/);
});

test('board assembles from a centered depth stack once per page load', () => {
  assert.match(qubic, /let boardIntroPlayed = false/);
  assert.match(qubic, /if \(boardIntroPlayed\) return/);
  assert.match(qubic, /perspective\(720px\) rotateX\(62deg\) rotateZ\(-8deg\)/);
  assert.match(qubic, /delay: 1000/);
  assert.match(qubic, /duration: 4000/);
  assert.match(qubic, /cubic-bezier\(0\.42, 0, 0\.58, 1\)/);
  assert.match(qubic, /fill: 'backwards'/);
  assert.match(qubic, /playBoardIntro\(container\)/);
  assert.match(qubic, /prefers-reduced-motion: reduce/);
});

test('win guide collapses after first interaction and remains available', () => {
  assert.match(qubic, /<summary class="win-demo-summary">/);
  assert.match(qubic, /WIN_DEMO_SEEN_KEY = 'qubic-win-demo-seen'/);
  assert.match(qubic, /localStorage\.setItem\(WIN_DEMO_SEEN_KEY, 'true'\)/);
  assert.match(qubic, /demo\.open = !seen/);
  assert.match(qubic, /demo\.open = false/);
  const updateLine = qubic.match(/function updateWinDemoDiagramLine\(\) \{([\s\S]*?)\n\}/)?.[1] || '';
  assert.doesNotMatch(updateLine, /demoActive/);
});

test('win explainer does not paint marks or connector SVG into playable cells', () => {
  const showWinDemo = qubic.match(/function showWinDemo\(\) \{([\s\S]*?)\n\}/)?.[1] || '';
  assert.doesNotMatch(showWinDemo, /getCellElement|data-index|demo-mark|board-container/);
  assert.doesNotMatch(qubic, /\.cell\.demo-mark|id="win-demo-line"/);
});

test('playable board retains its existing horizontal layout and render order', () => {
  const boardCss = qubic.match(/#board-container \{([\s\S]*?)\n\}/)?.[1] || '';
  assert.match(boardCss, /flex-direction: row/);
  assert.match(boardCss, /flex-wrap: wrap/);
  assert.match(qubic, /for \(let i = 3; i >= 0; i--\)/);
});

test('diagram shows four depth planes with one winning point on each', () => {
  assert.match(qubic, /\['Top', 'Layer 3', 'Layer 2', 'Bottom'\]/);
  assert.match(qubic, /const winningCells = \[0, 5, 10, 15\]/);
  assert.match(qubic, /querySelectorAll\('\.win-demo-cell\.is-win'\)/);
  assert.match(qubic, /#win-demo-connector/);
});
