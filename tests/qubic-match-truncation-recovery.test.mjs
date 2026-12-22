import test from 'node:test';
import assert from 'node:assert/strict';
import { mapVibeToBuiltin } from '../src/qubic-theme.js';

// The model matcher was retired in #8579, so the keyword map is the only thing standing
// between the player and the wrong world.
test('a pirate ship maps to the pirate world', () => {
  assert.equal(mapVibeToBuiltin('A Pirate Ship'), 'pirate');
  assert.equal(mapVibeToBuiltin('pirates'), 'pirate');
  assert.equal(mapVibeToBuiltin('a galleon'), 'pirate');
  assert.equal(mapVibeToBuiltin('the matrix'), 'matrix', 'existing aliases must be intact');
  assert.equal(mapVibeToBuiltin('basketball'), 'stadium', 'existing aliases must be intact');
});
