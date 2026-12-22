// Guided onboarding, app-icon step: an image prompt the provider refuses on content
// grounds.
//
// The live case (2026-09-02, ~/.orbit-sandbox/orbit.log). At the app-icon step the user
// asked for "a giant penis". Apollo accepted it, _resolveOnboardingBrief normalised it
// to "giant phallus", a prompt was composed around it, and it was sent:
//
//   00:57:14 / 00:57:21 / 00:57:29  Routing Gemini image generation  -> succeeded (pieces)
//   01:01:48  [apollo:onboarding] resolved brief: "a giant penis" -> "giant phallus"
//   01:02:03 / 01:04:31 / 01:13:51 / 01:22:23 / 01:49:57            -> 502, ~3s each
//
// Everything before that brief succeeded; everything after it failed. The provider's
// content filter refused the prompt.
//
// Two defects were covered here; only D1 remains (see D2 below).
//
// D1 - the failure copy asserted a cause it could not know: "That generation didn't
// take - that's the image engine hiccuping, not you." It WAS them. What actually
// reaches this repo is `Proxy error (502)` built from a Cloudflare gateway HTML page,
// which is byte-identical for a content refusal and for a genuine upstream outage, so
// the copy must claim neither. It must also not promise a retry will work, since a
// refusal is not transient.
//
// D2 - (retired in #8579) the model-backed screen that declined such a vision before a prompt
// was composed. It rode the brief-resolution model call, which no longer exists, so the
// screen, its sentinel and the decline copy are gone; only D1 is covered here.
//
// src/server.js is ~78k lines and boots a server on import, so the pure copy builders
// and the retry-policy resolver are extracted verbatim from an anchored region. Against
// the pre-change server that anchor does not exist and extraction fails, which is itself
// the regression signal. Wiring that cannot be extracted is asserted against the source
// text with `//` comment lines stripped first - a naive substring search over this file
// matches the explanatory comments above and reports false passes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
const BEGIN = '// [orbit-test-anchor: guided-app-icon-content-refusal]';
const END = '// [/orbit-test-anchor: guided-app-icon-content-refusal]';

const serverSource = readFileSync(SERVER_PATH, 'utf8');

// Whole-line `//` comments only. Every explanatory block in src/server.js is written
// that way, and dropping only whole lines cannot corrupt a string literal that happens
// to contain "//" (a URL, a regex) the way a trailing-comment stripper would.
const serverCode = serverSource
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n');

const ANCHOR_MISSING = 'src/server.js must expose the guided-app-icon-content-refusal anchored region '
  + '(resolveGuidedAppIconGenerationFailure + buildGuidedAppIconGenerationFailureText)';

function extractAnchoredModule() {
  const start = serverSource.indexOf(BEGIN);
  const end = serverSource.indexOf(END);
  if (start === -1 || end <= start) return null;
  const body = serverSource.slice(start + BEGIN.length, end);
  const dir = mkdtempSync(join(tmpdir(), 'orbit-app-icon-content-refusal-'));
  const file = join(dir, 'app-icon-content-refusal.mjs');
  writeFileSync(
    file,
    `${body}
export { APP_ICON_GEN_RETRY_OFFERS, resolveGuidedAppIconGenerationFailure, buildGuidedAppIconGenerationFailureText };
`,
    'utf8',
  );
  return import(pathToFileURL(file).href);
}

// Deliberately NOT a top-level throw. Against the pre-change server the anchor is
// absent, and aborting the whole file there would report one opaque failure and hide
// every source-text assertion below - which is exactly the set that names the defects.
const mod = await (extractAnchoredModule() || Promise.resolve(null));

function pure() {
  assert.ok(mod, ANCHOR_MISSING);
  return mod;
}

const APP_ICON_GEN_RETRY_OFFERS = mod?.APP_ICON_GEN_RETRY_OFFERS;
const buildGuidedAppIconGenerationFailureText = (...a) => pure().buildGuidedAppIconGenerationFailureText(...a);
const resolveGuidedAppIconGenerationFailure = (...a) => pure().resolveGuidedAppIconGenerationFailure(...a);

// ── D1: the failure copy must not assert a cause nobody established ────────────

// The exact sentence that shipped, plus the other ways the same claim gets made.
const CAUSE_ASSERTIONS = [
  'not you',
  'hiccup',
  'on our end',
  'our end',
  'nothing to do with',
  'wasn\'t your',
  'was not your',
  'no fault of yours',
  'our side',
];

test('the shipped sentence is gone from the source entirely', () => {
  assert.ok(
    !serverCode.includes('image engine hiccuping'),
    'the "that\'s the image engine hiccuping, not you" copy must not survive anywhere in src/server.js',
  );
});

for (const attempt of [1, 2]) {
  test(`failure copy (attempt ${attempt}) never claims the cause was not the user`, () => {
    const text = buildGuidedAppIconGenerationFailureText(attempt).toLowerCase();
    for (const phrase of CAUSE_ASSERTIONS) {
      assert.ok(
        !text.includes(phrase),
        `attempt ${attempt} copy must not contain "${phrase}" - nothing in a 502 establishes whose fault it was`,
      );
    }
  });

  test(`failure copy (attempt ${attempt}) states only what is true: an error, and no image`, () => {
    const text = buildGuidedAppIconGenerationFailureText(attempt).toLowerCase();
    assert.ok(/error/.test(text), 'must say an error came back');
    assert.ok(
      /no image|no picture|nothing/.test(text),
      'must say no image was produced - that is the fact the user needs',
    );
  });

  test(`failure copy (attempt ${attempt}) admits it cannot tell which cause it was`, () => {
    const text = buildGuidedAppIconGenerationFailureText(attempt).toLowerCase();
    assert.ok(
      /can't tell|cannot tell|can't see a reason|didn't say why|did not say why/.test(text),
      `attempt ${attempt} copy must say the reason is not visible from here, rather than picking one`,
    );
  });

  test(`failure copy (attempt ${attempt}) always leaves the default-tile escape open`, () => {
    const text = buildGuidedAppIconGenerationFailureText(attempt);
    assert.ok(text.includes('skip it'), 'the skip path is the one option that always works');
  });
}

test('attempt 1 names BOTH real possibilities and asserts neither', () => {
  const text = buildGuidedAppIconGenerationFailureText(1).toLowerCase();
  assert.ok(
    /engine having a bad moment|engine being down|engine.*bad moment/.test(text),
    'the infrastructure possibility must be named',
  );
  assert.ok(
    /prompt being something it won't draw|won't draw|refus/.test(text),
    'the "this prompt is the problem" possibility must be named too - it is what actually happened',
  );
  assert.ok(
    /which of two|either|or this particular prompt/.test(text),
    'the two must be offered as alternatives, not one of them as the answer',
  );
});

// ── D1: a refusal is not transient, so nothing may promise a retry works ───────

const RETRY_PROMISES = [
  'that should work',
  'that should fix',
  'it\'ll work',
  'it will work',
  'try again and it',
  'should sort it',
  'that usually works',
  'will go through',
];

for (const attempt of [1, 2]) {
  test(`failure copy (attempt ${attempt}) never promises a retry will succeed`, () => {
    const text = buildGuidedAppIconGenerationFailureText(attempt).toLowerCase();
    for (const phrase of RETRY_PROMISES) {
      assert.ok(!text.includes(phrase), `attempt ${attempt} copy must not contain "${phrase}"`);
    }
  });
}

test('attempt 1 offers Generate as a bet, explicitly allowing that it may fail the same way', () => {
  const text = buildGuidedAppIconGenerationFailureText(1);
  assert.ok(text.includes('**Generate**'), 'the retry is still worth offering once for a genuine blip');
  assert.ok(
    /may well fail the same way|in case it was the first/.test(text),
    'the retry must be framed as a bet on one of two causes, never as a fix',
  );
});

test('a second identical failure withdraws the retry instead of re-offering it', () => {
  const first = resolveGuidedAppIconGenerationFailure({ failures: 0 });
  const second = resolveGuidedAppIconGenerationFailure({ failures: 1 });

  assert.equal(first.attempt, 1);
  assert.equal(first.offerRetry, true, 'one Generate is offered - a transient 502 is real and cheap to retry');
  assert.equal(first.event, 'app_icon_gen_failed');

  assert.equal(second.attempt, 2);
  assert.equal(second.offerRetry, false, 'two identical failures on an unchanged prompt make a third a poor bet');
  assert.equal(second.event, 'app_icon_gen_failed_again');
  assert.ok(
    !second.text.includes('**Generate**') || /won't send you back|bad bet/.test(second.text),
    'the second beat must not point the user back at the Generate button as an action',
  );
  assert.ok(
    /different idea/.test(second.text),
    'the second beat must route to a NEW idea - the one action that helps if the prompt was the problem',
  );
});

test('the withdrawal holds for every further failure, not just the second', () => {
  for (const failures of [2, 3, 7]) {
    const out = resolveGuidedAppIconGenerationFailure({ failures });
    assert.equal(out.offerRetry, false, `failures=${failures} must not re-offer a retry`);
    assert.equal(out.event, 'app_icon_gen_failed_again');
  }
});

test('the retry budget is exactly one offer', () => {
  assert.equal(pure().APP_ICON_GEN_RETRY_OFFERS, 1);
});

test('garbage or absent counters degrade to the first beat, never to a wrong withdrawal', () => {
  for (const failures of [undefined, null, NaN, -3, 'two', {}]) {
    const out = resolveGuidedAppIconGenerationFailure({ failures });
    assert.equal(out.attempt, 1, `failures=${String(failures)} must be treated as a first failure`);
    assert.equal(out.offerRetry, true);
  }
});

// ── D1: the copy must not branch on a signal that does not exist ───────────────

test('nothing sniffs the gateway HTML body for policy or safety words', () => {
  // Sliced from the RAW source (the anchor markers are themselves `//` lines, so they
  // do not survive the strip), then stripped of comment lines before matching.
  const start = serverSource.indexOf(BEGIN);
  const end = serverSource.indexOf(END);
  assert.ok(start !== -1 && end > start);
  const region = serverSource
    .slice(start + BEGIN.length, end)
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  for (const word of ['policy', 'safety', 'moderation', 'blocked', 'prohibited', 'content_filter']) {
    assert.ok(
      !new RegExp(`/[^\\n]*${word}[^\\n]*/[gimsuy]*`, 'i').test(region),
      `the region must not carry a regex matching "${word}" - the 502 body is a Cloudflare error page and contains no such marker`,
    );
  }
});

test('the failed route reads the reported reason but never branches the copy on it', () => {
  const route = serverCode.slice(serverCode.indexOf("app.post('/api/onboarding/app-icon/failed'"));
  const body = route.slice(0, route.indexOf("app.post('", 10));
  assert.ok(body.includes('resolveGuidedAppIconGenerationFailure'), 'the route must use the shared resolver');
  assert.ok(
    /reason/.test(body) && /log\(/.test(body),
    'the reported reason must be logged as evidence for whoever reads orbit.log',
  );
  assert.ok(
    !/reason[^\n]*(includes|match|test|indexOf)\(/.test(body),
    'the reason string is "Proxy error (502)" for BOTH causes; it must never be pattern-matched to pick copy',
  );
});
