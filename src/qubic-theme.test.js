import test from 'node:test';
import assert from 'node:assert/strict';

import {
  mapVibeToBuiltin,
  normalizeQubicHeroTuple,
  normalizeQubicMatchResult,
  normalizeQubicObjectLabel,
  QUBIC_BUILTIN_VIBES,
  QUBIC_MATCHABLE_WORLD_IDS,
  QUBIC_WORLD_LIBRARY,
} from './qubic-theme.js';

test('mapVibeToBuiltin recognizes offered onboarding ocean phrasing', () => {
  assert.equal(mapVibeToBuiltin('under the sea'), 'ocean');
  assert.equal(mapVibeToBuiltin('Under The Sea'), 'ocean');
  assert.equal(mapVibeToBuiltin('under the sea world'), 'ocean');
});

test('mapVibeToBuiltin routes curated labels and deterministically falls back to arcade', () => {
  assert.equal(mapVibeToBuiltin('space station'), 'station');
  assert.equal(mapVibeToBuiltin('retro-future'), 'synthwave');
  assert.equal(mapVibeToBuiltin('underwater city'), 'arcade');
  assert.equal(mapVibeToBuiltin(''), 'arcade');
});

test('Qubic built-ins are the complete curated runtime library', () => {
  assert.equal(QUBIC_BUILTIN_VIBES.length, 65);
  assert.deepEqual(QUBIC_BUILTIN_VIBES, Object.keys(QUBIC_WORLD_LIBRARY));
  assert.equal(QUBIC_WORLD_LIBRARY.ocean, 'Under the Sea');
  assert.equal(QUBIC_WORLD_LIBRARY.station, 'Space Station');
  assert.equal(QUBIC_MATCHABLE_WORLD_IDS.includes('tavern'), false);
  assert.equal(QUBIC_MATCHABLE_WORLD_IDS.length, QUBIC_BUILTIN_VIBES.length);
});

test('match normalization rejects invalid worlds and clamps the hero tuple', () => {
  assert.deepEqual(normalizeQubicHeroTuple(['🦅', 'heroArc', 99, '#AABBCC']), ['🦅', 'heroArc', 40, '#AABBCC']);
  assert.deepEqual(normalizeQubicHeroTuple(['not emoji', 'sideways', 2]), ['🚀', 'heroCross', 8]);
  assert.deepEqual(normalizeQubicMatchResult({ worldId: 'tavern', hero: ['🐉', 'heroBob', 14] }), {
    worldId: 'arcade',
    hero: ['🐉', 'heroBob', 14],
  });
  assert.equal(normalizeQubicObjectLabel('a basketball sounds good'), 'basketball');
  assert.deepEqual(normalizeQubicMatchResult({ worldId: 'stadium', hero: ['🏀', 'heroBob', 14], objectLabel: 'A Basketball!' }), {
    worldId: 'stadium',
    hero: ['🏀', 'heroBob', 14],
    objectLabel: 'basketball',
  });
});
