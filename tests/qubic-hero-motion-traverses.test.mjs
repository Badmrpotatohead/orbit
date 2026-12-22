// Regression — the onboarding hero must always TRAVERSE the screen. heroBob (bobs in place) and
// heroRise (rises straight up from centre) left the hero static under the frosted centre panel,
// where you couldn't tell what it was. The match-selectable motion set is now the traversing
// motions only, and any other value coerces to heroCross.

import test from 'node:test';
import assert from 'node:assert/strict';

import { QUBIC_HERO_MOTIONS, normalizeQubicMatchResult } from '../src/qubic-theme.js';

const TRAVERSING = new Set(['heroCross', 'heroArc', 'heroStreak']);

test('the selectable hero motions are all traversing (no in-place/static motions)', () => {
  for (const m of QUBIC_HERO_MOTIONS) assert.ok(TRAVERSING.has(m), `${m} does not traverse the screen`);
  assert.ok(!QUBIC_HERO_MOTIONS.includes('heroBob'), 'heroBob (in place) must not be selectable');
  assert.ok(!QUBIC_HERO_MOTIONS.includes('heroRise'), 'heroRise (rises in place) must not be selectable');
});

test('a non-traversing motion from the model coerces to a traversing one', () => {
  for (const bad of ['heroBob', 'heroRise', 'nonsense', '']) {
    const m = normalizeQubicMatchResult({ worldId: 'stadium', hero: ['🏀', bad, 18] });
    assert.ok(TRAVERSING.has(m.hero[1]), `"${bad}" coerced to ${m.hero[1]}, which does not traverse`);
  }
});

test('a valid traversing motion is preserved (e.g. heroArc for a bouncing object)', () => {
  const m = normalizeQubicMatchResult({ worldId: 'stadium', hero: ['🏀', 'heroArc', 18] });
  assert.equal(m.hero[1], 'heroArc');
});
