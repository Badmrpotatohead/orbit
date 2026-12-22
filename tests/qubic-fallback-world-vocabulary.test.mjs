import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mapVibeToBuiltin,
  resolveFallbackWorld,
  QUBIC_MATCHABLE_WORLD_IDS,
  QUBIC_WORLD_MATCH_DESCRIPTIONS,
} from '../src/qubic-theme.js';

// The fallback used a whole-string exact lookup against world labels, so it
// answered "arcade" to nearly every way a person actually types a vibe -- even
// when the exact words were sitting in the world's own description.
test('natural phrasings resolve to the world they describe', () => {
  const cases = [
    ['a pirate ship sailing at sunset', 'pirate'],
    ['pirate treasure', 'pirate'],
    ['a spooky haunted graveyard', 'haunted'],
    ['lava and fire', 'volcano'],
    ['coral reef with tropical fish', 'reef'],
    ['northern lights', 'aurora'],
    ['a cactus in the desert', 'desert'],
    ['dinosaurs', 'dino'],
  ];
  for (const [vibe, expected] of cases) {
    assert.equal(resolveFallbackWorld(vibe), expected, `"${vibe}" should resolve to ${expected}`);
  }
});

// The vocabulary is not hand-written aliases: it is the ids, labels and
// descriptions the 65 worlds already carry.
test('every world is reachable from its own description', () => {
  const unreachable = QUBIC_MATCHABLE_WORLD_IDS.filter((id) => {
    const phrase = String(QUBIC_WORLD_MATCH_DESCRIPTIONS[id] || '').split('—')[0].trim();
    return phrase && resolveFallbackWorld(phrase) !== id;
  });
  assert.deepEqual(unreachable, [], 'these worlds cannot be reached by describing them');
});

// Guessing is worse than the neutral default when the player said nothing usable.
test('vague, empty and nonsense answers still land on arcade', () => {
  for (const vibe of ['', '   ', 'asdfgh', 'something cool', 'my dog', 'whatever you think']) {
    assert.equal(resolveFallbackWorld(vibe), 'arcade', `"${vibe}" must not be forced onto a world`);
  }
});

test('deliberate exact aliases still win', () => {
  for (const [vibe, expected] of [
    ['the matrix', 'matrix'], ['basketball', 'stadium'], ['baseball', 'ballpark'],
    ['a bowling alley', 'bowling'], ['hockey', 'winter'], ['A Pirate Ship', 'pirate'],
  ]) {
    assert.equal(mapVibeToBuiltin(vibe), expected, `exact map: ${vibe}`);
    assert.equal(resolveFallbackWorld(vibe), expected, `fallback must not override the exact map: ${vibe}`);
  }
});
