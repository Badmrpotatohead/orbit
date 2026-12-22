import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeQubicMatchResult } from '../src/qubic-theme.js';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

// A player asked for "moving clouds in the shape of planes" and got a plain
// airplane emoji, with nothing said about it. The glyph could not carry the
// idea, which is fine; delivering it silently is not.
test('an approximate hero carries its admission through normalization', () => {
  const out = normalizeQubicMatchResult({
    worldId: 'cloud',
    hero: ['✈️', 'heroCross', 20],
    objectLabel: 'cloud planes',
    heroFidelity: 'approximate',
    heroCaveat: 'a plain airplane - no emoji shows a cloud shaped like one',
  });
  assert.equal(out.heroFidelity, 'approximate');
  assert.match(out.heroCaveat, /plain airplane/);
});

// Only a positive "approximate" earns a caveat, or every build apologises for a
// hero that is perfectly fine.
test('unknown and exact fidelity produce no caveat', () => {
  for (const input of [
    { worldId: 'stadium', hero: ['\u{1F3C0}', 'heroArc', 18], heroFidelity: 'exact', heroCaveat: 'ignored' },
    { worldId: 'arcade', hero: null },
    { worldId: 'arcade', hero: null, heroFidelity: 'something-else', heroCaveat: 'x' },
  ]) {
    const out = normalizeQubicMatchResult(input);
    assert.equal(out.heroFidelity, 'exact');
    assert.equal(out.heroCaveat, undefined);
  }
});

test('a caveat is sanitized and bounded like every other model string', () => {
  const out = normalizeQubicMatchResult({
    worldId: 'cloud', hero: null, heroFidelity: 'approximate',
    heroCaveat: '<b>a  "plane"</b> & more '.repeat(20),
  });
  assert.doesNotMatch(out.heroCaveat, /[<>&"]/);
  assert.ok(out.heroCaveat.length <= 120);
});

// The draft used to apologise for the emoji before any image had been tried. The emoji is only
// the fallback when the rendered image fails, so at draft time the caveat described something
// that usually never happens, and the "Straight with you on one detail" framing read as
// assistant-speak rather than Apollo.
test('the build draft does not apologise for an emoji fallback that has not happened', () => {
  const draft = server.slice(
    server.indexOf("case 'build_prompt_draft':"),
    server.indexOf('_registerQueueApproval({', server.indexOf("case 'build_prompt_draft':")),
  );
  assert.doesNotMatch(draft, /_guidedHeroCaveat\(context\)/);
  assert.doesNotMatch(draft, /Straight with you/i);
  assert.doesNotMatch(draft, /rather tell you now/i);
});

// With no draft-time caveat there is nothing to point back to, and the fallback note is the
// only disclosure: it fires when the emoji is what actually shipped.
test('the delivery copy has no "as I flagged" callback and no assistant-speak', () => {
  const fn = server.slice(
    server.indexOf('function buildGuidedQubicBuildNarration('),
    server.indexOf("if (state === 'failed')"),
  );
  assert.doesNotMatch(fn, /As I flagged/);
  assert.doesNotMatch(fn, /straight about|do know for certain/i);
});

// The image generator CAN draw a cloud shaped like a plane. It was never asked
// to: the prompt was built from objectLabel, which is deliberately squeezed to
// 2-4 lowercase words for chat copy, so the request reaching it was closer to
// "cloud planes" and it drew a plain airplane.
test('the image is asked to draw what the player actually said', () => {
  const at = server.indexOf('function _guidedHeroImageSubject(');
  assert.notEqual(at, -1, 'the draw-subject helper must exist');
  // eslint-disable-next-line no-eval
  const subject = eval(`(${server.slice(at, server.indexOf('\n  }', at) + 4).trim()})`);

  assert.equal(
    subject({ answers: { object: 'Moving Clouds in the Shape of Planes' }, qubicMatch: { objectLabel: 'cloud planes' } }),
    'Moving Clouds in the Shape of Planes',
    'the detail the short label dropped is exactly what the image needs',
  );
  assert.equal(
    subject({ answers: { object: 'a basketball sounds good' }, qubicMatch: { objectLabel: 'basketball' } }),
    'basketball',
    'conversational filler is why the short label exists; do not regress that',
  );
  assert.equal(
    subject({ answers: {}, qubicMatch: { objectLabel: 'pirate flag' } }),
    'pirate flag',
    'with no spoken answer the label is all there is',
  );
});

test('the hero image no longer reads the compressed label directly', () => {
  const at = server.indexOf('const _objLabel = _guidedHeroImageSubject(guidedState)');
  assert.notEqual(at, -1, 'the generate path must go through the draw-subject helper');
  const call = server.slice(at, server.indexOf('\n', server.indexOf('_generateGuidedHeroImage(_objLabel', at)));
  assert.doesNotMatch(call, /qubicMatch\.objectLabel \|\|/,
    'falling back to the squeezed label here is what lost the description');
});
