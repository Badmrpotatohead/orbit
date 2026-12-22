// Regression — common sports vibes must map to the right curated world. The match model
// reliably sent "basketball" to the baseball `ballpark` instead of the general-sports
// `stadium` (whose own description lists basketball). mapVibeToBuiltin now carries a
// deterministic alias layer that _matchQubicWorldAndHero (via resolveFallbackWorld) uses.

import test from 'node:test';
import assert from 'node:assert/strict';

import { mapVibeToBuiltin } from '../src/qubic-theme.js';
import { normalizeGuidedAnswer } from '../src/apollo/onboarding-state.js';

test('basketball (and framings of it) maps to stadium, never ballpark', () => {
  for (const raw of ['basketball', 'a basketball', 'how about basketball', 'maybe basketball', 'hoops', 'nba']) {
    const world = mapVibeToBuiltin(normalizeGuidedAnswer(raw) || raw);
    assert.equal(world, 'stadium', `"${raw}" mapped to ${world}, expected stadium`);
  }
});

test('other common sports map to their intended worlds', () => {
  assert.equal(mapVibeToBuiltin('football'), 'stadium');
  assert.equal(mapVibeToBuiltin('soccer'), 'stadium');
  assert.equal(mapVibeToBuiltin('baseball'), 'ballpark');   // baseball stays ballpark
  assert.equal(mapVibeToBuiltin('racing'), 'speedway');
  assert.equal(mapVibeToBuiltin('f1'), 'speedway');
  // Ice sports go to winter, NOT the green-grass stadium.
  assert.equal(mapVibeToBuiltin('hockey'), 'winter');
  assert.equal(mapVibeToBuiltin('ice hockey'), 'winter');
  assert.equal(mapVibeToBuiltin('a hockey rink'), 'winter');
  assert.equal(mapVibeToBuiltin('skating'), 'winter');
});

test('novel/unknown vibes still fall through to arcade (left to the model)', () => {
  assert.equal(mapVibeToBuiltin('purple monkey dishwasher'), 'arcade');
  assert.equal(mapVibeToBuiltin(''), 'arcade');
});
