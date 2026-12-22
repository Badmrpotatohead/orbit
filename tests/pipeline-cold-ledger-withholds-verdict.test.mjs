// Step 3 of context/design-degradation-honesty.md — the cold-cache seam.
//
// The server already withholds: _getCompletionLedgerClassifierMap returns
// { state: 'cold' | 'failed', map: null } and _completionLedgerCardFields emits
// completionVerdictUndetermined + reason onto every card.
//
// Nothing read it. Zero consumers — the exact "marker rot" the design doc lists as
// a risk: "A `degraded` flag nothing reads is theatre."
//
// Two confident lies resulted, both visible after every restart while the
// classifier is cold:
//
//   1. _rpIsGhostPatternItem INFERS a ghost from a missing commit. While cold, a
//      missing commit only means "not classified yet" — so genuinely shipped rows
//      were being accused of being ghosts. This is the post-restart ghost/FAILED
//      flicker the doc names as the direct symptom.
//   2. _rpCompletionLedgerBadgeHtml rendered NOTHING when the verdict was absent.
//      To a user, no badge reads as "checked, fine" — a confident clean bill of
//      health for a verdict that was never established.
//
// Rule under test: an undetermined ledger may not produce a verdict, and must not
// be silently presented as a clean one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

/** Pull a top-level function out of the module and evaluate it in isolation. */
function extract(...names) {
  const context = vm.createObjectContext
    ? vm.createObjectContext({})
    : vm.createContext({ String, Array, Object, JSON, esc: v => String(v) });
  vm.createContext(context);
  context.String = String; context.Array = Array; context.Object = Object;
  context.esc = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  for (const name of names) {
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} not found in pipeline.js`);
    // Walk braces to the end of the function body.
    let depth = 0, i = source.indexOf('{', start), end = -1;
    for (; i < source.length; i++) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    assert.notEqual(end, -1, `could not bound ${name}`);
    vm.runInContext(source.slice(start, end), context);
  }
  return context;
}

const ctx = extract('_rpLedgerVerdictUndetermined', '_rpIsGhostPatternItem', '_rpCompletionLedgerBadgeHtml');

// A genuinely shipped row, seen while the classifier is still cold: the projection
// has not attached a commit yet, and the server has said so.
const coldShipped = {
  status: 'completed',
  commit: '',
  flags: [],
  completionVerdictUndetermined: true,
  completionVerdictUndeterminedReason: 'cold',
};

test('a cold ledger does not let a missing commit be read as a ghost', () => {
  assert.equal(ctx._rpIsGhostPatternItem(coldShipped), false,
    'this inference is the post-restart ghost flicker — while cold, "no commit" means "not classified yet"');
});

test('a projection-healed superseded attempt is never counted as a ghost', () => {
  const collisionPlaceholder = {
    status: 'completed',
    commit: '',
    completionVerdictUndetermined: false,
    terminalReasonNormalized: { rawEvidence: { status: 'superseded' } },
  };
  assert.equal(ctx._rpIsGhostPatternItem(collisionPlaceholder), false,
    'a retry sibling may own the projected commit, but the superseded attempt never ran');
});

test('the same row IS a ghost once the classifier has actually run', () => {
  const warm = { ...coldShipped, completionVerdictUndetermined: false };
  assert.equal(ctx._rpIsGhostPatternItem(warm), true,
    'withholding must not become permanent blindness — a warm classifier still accuses');
});

test('independently recorded evidence still counts while cold', () => {
  // completed-no-commit comes from the integrity-flag pipeline, not the ledger
  // classifier. A cold ledger is no reason to discard evidence from a warm source.
  assert.equal(ctx._rpIsGhostPatternItem({ ...coldShipped, flags: ['completed-no-commit'] }), true);
  assert.equal(ctx._rpIsGhostPatternItem({ ...coldShipped, completionVerdict: 'ghost' }), true);
  assert.equal(ctx._rpIsGhostPatternItem({ ...coldShipped, completionEvidenceCategory: 'no-commit' }), true);
});

test('an undetermined verdict renders a visible "pending", not silence', () => {
  const html = ctx._rpCompletionLedgerBadgeHtml(coldShipped);
  assert.notEqual(html, '', 'rendering nothing reads as "verified fine" — the whole bug');
  assert.match(html, /verdict pending/);
  assert.match(html, /has not been established/, 'the tooltip must say why');
});

test('a failed classifier says failed, not merely cold', () => {
  const html = ctx._rpCompletionLedgerBadgeHtml({ ...coldShipped, completionVerdictUndeterminedReason: 'failed' });
  assert.match(html, /verdict pending/);
  assert.match(html, /failed on its last run/);
});

test('the pending chip makes no accusation', () => {
  const html = ctx._rpCompletionLedgerBadgeHtml(coldShipped);
  assert.doesNotMatch(html, /ghost|no commit found|⚠/,
    'withholding a verdict must not look like delivering a bad one');
});

test('a warm shipped verdict still renders no badge', () => {
  assert.equal(ctx._rpCompletionLedgerBadgeHtml({ completionVerdict: 'shipped' }), '');
  assert.equal(ctx._rpCompletionLedgerBadgeHtml({ completionVerdict: '' }), '',
    'a warm row with no ledger verdict is unchanged — only the explicit marker triggers the chip');
});

test('a warm ghost verdict still renders its accusation', () => {
  const html = ctx._rpCompletionLedgerBadgeHtml({ completionVerdict: 'ghost', completionEvidenceCategory: 'no-commit' });
  assert.match(html, /no commit found/);
});
