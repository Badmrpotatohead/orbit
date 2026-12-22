import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const qubic = readFileSync(new URL('../defaults/qubic-skeleton.html', import.meta.url), 'utf8');

// The old control was a single button reading "Play vs Apollo" when off, which
// never named the alternative — a player could not tell whether O was Apollo or
// the person next to them. Both sides must always be on screen.
test('who you play is a two-sided control, not a one-way button', () => {
  assert.match(qubic, /<div id="opponent-switch" role="group" aria-label="Playing against">/);
  assert.match(qubic, /class="opponent-label">Playing against</);
  assert.match(qubic, /data-opponent="apollo"[^>]*onclick="setApolloMode\(true\)"/);
  assert.match(qubic, /data-opponent="friend"[^>]*onclick="setApolloMode\(false\)"/);
  assert.doesNotMatch(qubic, /btn-apollo-toggle/, 'the single-button control must be gone');
  assert.doesNotMatch(qubic, /Play vs Apollo/, 'the one-way label must be gone');
});

test('selection state is carried on aria-pressed, so it is styled and announced together', () => {
  assert.match(qubic, /\.opponent-btn\[aria-pressed="true"\]\s*\{/);
  assert.match(qubic, /btn\.setAttribute\('aria-pressed', String\(isApollo === apolloMode\)\)/);
});

// Selecting the side already lit used to be a flip, which would reset a game in
// progress on a click that a player reads as a no-op.
test('re-selecting the current side does not reset the game', () => {
  const fn = qubic.slice(qubic.indexOf('function setApolloMode('), qubic.indexOf('\n}', qubic.indexOf('function setApolloMode(')));
  assert.match(fn, /if \(wanted === apolloMode\) return;/);
  assert.ok(fn.indexOf('if (wanted === apolloMode) return;') < fn.indexOf('resetGame()'),
    'the early return must come before the reset');
});

// The turn line said only "X's turn", which is the same ambiguity in a second place.
test('the turn line names who owns the turn in each mode', () => {
  assert.match(qubic, /apolloMode \? ' — you' : ' — player 1'/);
  assert.match(qubic, /apolloMode \? ' — Apollo' : ' — player 2'/);
});

// A storage read that throws used to abort the whole game script at its first
// line, leaving an unrendered board with no visible cause.
test('storage is a preference, never a dependency', () => {
  assert.match(qubic, /function qubicStoredFlag\(key\) \{\s*try \{/);
  assert.match(qubic, /function qubicStoreFlag\(key, value\) \{\s*try \{/);
  const helpersAt = qubic.indexOf('function qubicStoredFlag(');
  const useAt = qubic.indexOf('let apolloMode = qubicStoredFlag(');
  assert.ok(helpersAt !== -1 && useAt !== -1 && helpersAt < useAt,
    'the helpers must be declared above the initialiser that calls one');
  const body = qubic.slice(qubic.indexOf('let apolloMode = qubicStoredFlag('));
  assert.doesNotMatch(body, /(?<!try \{ )localStorage\.(get|set)Item\('qubic-apollo/,
    'no raw localStorage access may remain on the apollo-mode keys');
});
