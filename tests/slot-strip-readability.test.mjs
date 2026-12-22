// Run: node --test --test-force-exit tests/slot-strip-readability.test.mjs
//
// The slot strip rendered one chip per slot containing the SERVER's full
// diagnostic sentence, e.g.
//   "S1 Cleanup-pending - blc slot 1 lease expired with unintegrated work on the run branch."
// Three of those overflowed the toolbar into a horizontal scrollbar and every
// label truncated mid-word, so the strip answered none of the questions it exists
// for: how many slots are free, and is anything stuck.
//
// A cell now carries an identity and one short state word. The sentence stays on
// hover (title) and in the slot inspector.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'src/modules/slot-capacity.js'), 'utf8');
const slice = (a, b) => src.slice(src.indexOf(a), src.indexOf(b));
const renderStrip = new Function('openInspector', 'openSlotInspector', `
${slice('  function esc(value) {', '  function stateClass(')}
${slice('  function stateClass(', '  function visibleSlugs(')}
${slice('  // Above this, labelled cells stop fitting', '  function factRow(')}
return renderStrip;
`)({ slug: null, slotId: null }, () => {});

const el = () => ({ innerHTML: '', hidden: false, getAttribute: () => 'blc', querySelectorAll: () => [] });
const LONG = 'S1 Cleanup-pending - blc slot 1 lease expired with unintegrated work on the run branch.';
const projection = {
  visible: true,
  occupancy: { configured: 3, available: 1 },
  slots: [
    { slotId: 1, displayState: 'cleanup-pending', stripSegment: LONG, currentOwner: null },
    { slotId: 2, displayState: 'running', stripSegment: 'S2 Running - #6511', currentOwner: { text: '#6511' } },
    { slotId: 3, displayState: 'available', stripSegment: 'S3 Available', currentOwner: null },
  ],
};

function render(p = projection) { const e = el(); renderStrip(e, p); return e.innerHTML; }

test('no diagnostic sentence is rendered as cell text', () => {
  const html = render();
  const details = [...html.matchAll(/pw-slot-cell-detail">([^<]*)</g)].map(m => m[1]);
  assert.deepEqual(details, ['cleaning up', '#6511', 'available']);
  for (const d of details) assert.ok(d.length <= 12, `"${d}" is too long for a fixed cell`);
});

test('the full sentence survives on hover, so nothing is lost', () => {
  assert.ok(render().includes(`title="${LONG}"`), 'title must carry the server text verbatim');
});

test('capacity is stated, which the old strip never did', () => {
  assert.match(render(), /pw-slot-summary">1 available · 2 in use</);
});

test('in-progress slots are counted once in the shared summary vocabulary', () => {
  assert.doesNotMatch(render(), /pw-slot-alert/);
});

test('a healthy project shows no alert at all', () => {
  const healthy = {
    visible: true,
    occupancy: { configured: 2, available: 2 },
    slots: [
      { slotId: 1, displayState: 'available', stripSegment: 'S1 Available', currentOwner: null },
      { slotId: 2, displayState: 'available', stripSegment: 'S2 Available', currentOwner: null },
    ],
  };
  const html = render(healthy);
  assert.ok(!html.includes('pw-slot-alert'), 'no alert when nothing is stuck');
  assert.match(html, /2 available</);
});

test('an invisible or empty projection still renders nothing', () => {
  const e = el(); renderStrip(e, { visible: false, slots: [] });
  assert.equal(e.hidden, true);
  assert.equal(e.innerHTML, '');
});

// Slot count is operator-configurable. Pool mode caps at 3, but link mode's
// worktree.maxWorktrees has NO upper bound and DEFAULTS to 12 — so a labelled
// cell per slot reintroduces the horizontal scrollbar it was meant to remove.

const many = (n) => ({
  visible: true,
  occupancy: { configured: n, available: n - 1 },
  slots: Array.from({ length: n }, (_, i) => ({
    slotId: i + 1,
    displayState: i === 0 ? 'cleanup-pending' : 'available',
    stripSegment: `S${i + 1} Available`,
    currentOwner: null,
  })),
});

test('five slots still get labelled cells', () => {
  const html = render(many(5));
  assert.ok(!html.includes('is-compact'), 'five must stay labelled');
  assert.equal((html.match(/pw-slot-cell-detail/g) || []).length, 5);
});

test("link mode's default of 12 slots degrades to the compact meter", () => {
  const html = render(many(12));
  assert.ok(html.includes('pw-slot-grid is-compact'), 'the grid must switch to compact');
  assert.equal((html.match(/pw-slot-cell-detail/g) || []).length, 0, 'no detail text survives in compact');
  assert.equal((html.match(/class="pw-slot-cell /g) || []).length, 12, 'every slot is still represented');
});

test('compact cells keep identity and the full sentence on hover', () => {
  const html = render(many(12));
  assert.match(html, /pw-slot-cell-id">7</, 'the slot number is still shown');
  assert.ok(html.includes('title="S7 Available"'), 'hover text is preserved in compact');
});

test('capacity and in-progress count survive at any slot count', () => {
  for (const n of [1, 5, 12, 40]) {
    const html = render(many(n));
    const expected = n === 1 ? '1 in use' : `${n - 1} available · 1 in use`;
    assert.ok(html.includes(`pw-slot-summary">${expected}`), `capacity wrong at ${n}`);
    assert.doesNotMatch(html, /pw-slot-alert/, `in-progress slot must not need attention at ${n}`);
  }
});
