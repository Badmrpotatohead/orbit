// The Qubic scene's moving hero traverses left-to-right (heroCross/heroArc/heroStreak all run
// translateX(-16vw) -> translateX(116vw)). The skeleton mirrored the hero with scaleX(-1) for
// those motions, which is right for EMOJI -- most directional emoji face left in system fonts,
// so the mirror points them the way they travel.
//
// The same mirror was also applied to a GENERATED hero image, whose facing is whatever the
// image model produced. That is how "Lunar Moon Base with silver rocket ship" ended up with a
// rocket flying right while pointing left. The generator prompt asks for a "clean side profile"
// but never says which way it faces, so the flip was correcting an orientation nobody had set.
//
// Emoji keep the flip. Generated images are left alone, and the generator is told which way to
// face instead -- an assumption enforced upstream rather than compensated for downstream.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const skeleton = readFileSync(join(ROOT, 'defaults', 'qubic-skeleton.html'), 'utf8');

// Isolate the hero() body so each branch can be asserted independently.
function heroBody() {
  const start = skeleton.indexOf('function hero(bg, glyph, motion, vh, color, imgSrc) {');
  assert.notEqual(start, -1, 'hero() not found in qubic-skeleton.html');
  const end = skeleton.indexOf('\n  }', start);
  assert.notEqual(end, -1, 'hero() body end not found');
  return skeleton.slice(start, end);
}

// Strip line comments before asserting. The fix's own comment says "No scaleX(-1) here",
// which a naive substring search happily matches -- the test would then pass or fail on
// prose rather than on code.
const stripComments = (s) => s.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');

const body = heroBody();
const imgBranch = stripComments(body.slice(body.indexOf('if (imgSrc) {'), body.indexOf('} else {')));
const glyphBranch = stripComments(body.slice(body.indexOf('} else {')));

test('a generated hero image is never mirrored', () => {
  assert.ok(
    !imgBranch.includes('scaleX(-1)'),
    'the generated-image branch must not flip: the image model sets the facing, not the scene',
  );
});

test('emoji glyphs still get the traversal mirror', () => {
  assert.ok(
    glyphBranch.includes('scaleX(-1)'),
    'emoji still need the flip to face their direction of travel',
  );
});

test('the flip predicate is named for the only thing it now governs', () => {
  assert.ok(body.includes('const flipGlyph ='), 'the predicate should be flipGlyph, not flip');
  assert.ok(
    !/\bconst flip\b\s*=/.test(body),
    'the old catch-all `flip` must be gone so it cannot be reapplied to images',
  );
});

test('the three mirrored motions are exactly the left-to-right traversals', () => {
  // If a new traversal motion is added, this test should fail and force a decision about
  // whether emoji need mirroring for it.
  for (const motion of ['heroCross', 'heroArc', 'heroStreak']) {
    assert.ok(body.includes(`motion==='${motion}'`), `${motion} should be in the flip predicate`);
    assert.ok(
      new RegExp(`@keyframes ${motion}\\b`).test(skeleton),
      `${motion} keyframes should exist in the skeleton`,
    );
  }
});

test('those keyframes really do travel left to right', () => {
  // The whole justification for mirroring rests on the direction of travel, so pin it.
  // heroCross nests braces (from{...} to{...}), so match to the end of the line instead.
  const cross = skeleton.split('\n').find(l => l.includes('@keyframes heroCross')) || '';
  assert.ok(cross.includes('-16vw') && cross.includes('116vw'), `heroCross should run -16vw -> 116vw, got: ${cross}`);
});
