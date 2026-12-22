// The guided-onboarding hero image degraded to a stock emoji in silence.
//
// Field evidence, ~/.orbit-sandbox/orbit.log, 2026-08-31:
//   22:42:58 [apollo:onboarding] Qubic matched world=mars label="Lunar Moon Base" motion=heroStreak
//   22:43:00 [image-studio] [IS] Routing Gemini image generation through Sivants proxy
//   22:43:01 [apollo:onboarding] hero-image gen HTTP 500
// The build payload then carried "heroOverride":["🚀","heroStreak",25,"#AAB8C2"] - the stock
// emoji - and Apollo narrated "Done - your Lunar Moon Base Qubic is live, with your moving
// object in the curated scene". The moving object was a generic emoji, not the rendered
// rocket the user was promised.
//
// Three separate defects, all tested here:
//   (a) no retry at all, on a proxy that was intermittently 500ing that session;
//   (b) `null` was the only record of the outcome, so "generation failed", "never
//       attempted" and "no object named" were indistinguishable to every later reader;
//   (c) the narration claimed the object was in the scene regardless.
// Plus (d): the generation prompt asked for a "clean side profile" without ever saying
// which way it faces, while the scene traverses left-to-right and no longer mirrors a
// generated image.
//
// src/server.js is ~75k lines and boots a server on import, so the pure helpers are
// extracted verbatim from anchored regions and exercised in isolation (same technique as
// tests/apollo-onboarding-build-settlement-gate.test.mjs). Against the pre-change server
// the guided-hero-image anchor does not exist and extraction fails, which is itself the
// regression signal. Wiring that cannot be extracted is asserted against the source text -
// with comments stripped first, because this fix's own comments quote the strings the
// assertions look for (the false-failure trap called out in tests/qubic-hero-facing.test.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
const serverSource = readFileSync(SERVER_PATH, 'utf8');

// Line comments and block comments are PROSE. This fix documents itself by quoting the
// exact clause it removed ("with your moving object in the curated scene") and the exact
// placeholder it deleted, so a naive substring search over the raw source matches the
// explanation rather than the code and reports the opposite of the truth.
// Only whole-line `//` comments are stripped. A block-comment regex is NOT safe here:
// src/server.js contains `/*` inside string literals and regexes, so `/\*[\s\S]*?\*\//`
// deletes real code between them and every source assertion silently reports false.
function stripComments(source) {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}
const serverCode = stripComments(serverSource);

function extractAnchoredModule(name, exports) {
  const begin = `// [orbit-test-anchor: ${name}]`;
  const end = `// [/orbit-test-anchor: ${name}]`;
  const start = serverSource.indexOf(begin);
  const stop = serverSource.indexOf(end);
  assert.ok(start !== -1 && stop > start, `src/server.js must expose the ${name} anchored region`);
  const body = serverSource.slice(start + begin.length, stop);
  const dir = mkdtempSync(join(tmpdir(), `orbit-${name}-`));
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, `${body}\nexport { ${exports.join(', ')} };\n`, 'utf8');
  return import(pathToFileURL(file).href);
}

const {
  buildGuidedHeroImagePrompt,
  classifyHeroImageFailure,
  isHeroImageCreditsExhaustion,
  shouldRetryHeroImage,
  resolveGuidedHeroImageState,
  HERO_IMAGE_RETRY_BUDGET_MS,
  HERO_IMAGE_RETRY_TIMEOUT_MS,
  HERO_IMAGE_ATTEMPT_TIMEOUT_MS,
  HERO_IMAGE_MAX_ATTEMPTS,
} = await extractAnchoredModule('guided-hero-image', [
  'buildGuidedHeroImagePrompt',
  'classifyHeroImageFailure',
  'isHeroImageCreditsExhaustion',
  'shouldRetryHeroImage',
  'resolveGuidedHeroImageState',
  'HERO_IMAGE_RETRY_BUDGET_MS',
  'HERO_IMAGE_RETRY_TIMEOUT_MS',
  'HERO_IMAGE_ATTEMPT_TIMEOUT_MS',
  'HERO_IMAGE_MAX_ATTEMPTS',
]);

const { buildGuidedQubicBuildNarration } = await extractAnchoredModule('qubic-build-settlement', [
  'resolveQubicBuildSettlement',
  'buildGuidedQubicBuildNarration',
]);

// ── (a) the retry, and what it refuses to retry ─────────────────────────────

test('the exact live failure - a 500 from the Sivants proxy - is retried', () => {
  const f = classifyHeroImageFailure({ stage: 'generate', httpStatus: 500 });
  assert.equal(f.reason, 'generator_http_5xx');
  assert.equal(f.transient, true);
  // 22:43:00 -> 22:43:01: one second, comfortably inside the budget.
  assert.equal(shouldRetryHeroImage({ transient: f.transient, attempt: 1, elapsedMs: 1000 }), true);
});

test('a 4xx is never retried - replaying the identical request reproduces it', () => {
  for (const status of [400, 401, 403, 404, 422]) {
    const f = classifyHeroImageFailure({ stage: 'generate', httpStatus: status });
    assert.equal(f.reason, 'generator_http_4xx', `${status} should classify as a final 4xx`);
    assert.equal(f.transient, false, `${status} must not be treated as transient`);
    assert.equal(
      shouldRetryHeroImage({ transient: f.transient, attempt: 1, elapsedMs: 10 }), false,
      `${status} must not be retried`,
    );
  }
});

test('the timing 4xx codes are the documented exceptions', () => {
  for (const status of [408, 425, 429]) {
    const f = classifyHeroImageFailure({ stage: 'generate', httpStatus: status });
    assert.equal(f.transient, true, `${status} describes timing, not the request`);
  }
});

test('timeouts and transport errors are transient; a caller abort is not', () => {
  const timeout = classifyHeroImageFailure({ stage: 'generate', error: Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }) });
  assert.equal(timeout.reason, 'generator_timeout');
  assert.equal(timeout.transient, true);

  const network = classifyHeroImageFailure({ stage: 'generate', error: Object.assign(new Error('fetch failed'), { name: 'TypeError' }) });
  assert.equal(network.reason, 'generator_unreachable');
  assert.equal(network.transient, true);

  // AbortError is the CALLER cancelling. Retrying behind their back is not a retry.
  const aborted = classifyHeroImageFailure({ stage: 'generate', error: Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }) });
  assert.equal(aborted.transient, false);
});

test('a cancelled request is not retried even when the failure looks transient', () => {
  assert.equal(shouldRetryHeroImage({ transient: true, attempt: 1, elapsedMs: 10, cancelled: true }), false);
});

test('exactly one retry, and only while there is latency budget left', () => {
  assert.equal(HERO_IMAGE_MAX_ATTEMPTS, 2, 'one attempt plus one retry');
  assert.equal(shouldRetryHeroImage({ transient: true, attempt: 2, elapsedMs: 10 }), false, 'never a third attempt');
  assert.equal(shouldRetryHeroImage({ transient: true, attempt: 1, elapsedMs: HERO_IMAGE_RETRY_BUDGET_MS + 1 }), false,
    'a first attempt that already burned the budget must not be retried');
  assert.equal(shouldRetryHeroImage({ transient: true, attempt: 1, elapsedMs: HERO_IMAGE_RETRY_BUDGET_MS - 1 }), true);
});

test('adding the retry cannot make this interactive step slower than it already was', () => {
  // The property that justifies retrying at all inside an onboarding step: the retry is
  // only taken within the budget, and the retry's own timeout is shorter, so the worst
  // case is still bounded by the original single-attempt timeout.
  assert.ok(
    HERO_IMAGE_RETRY_BUDGET_MS + HERO_IMAGE_RETRY_TIMEOUT_MS <= HERO_IMAGE_ATTEMPT_TIMEOUT_MS,
    `budget ${HERO_IMAGE_RETRY_BUDGET_MS} + retry timeout ${HERO_IMAGE_RETRY_TIMEOUT_MS} must not exceed the original ${HERO_IMAGE_ATTEMPT_TIMEOUT_MS}`,
  );
});

test('the generator actually consults the retry predicate', () => {
  assert.ok(
    /shouldRetryHeroImage\(\{[\s\S]{0,300}?transient: lastFailure\.transient/.test(serverCode),
    'the generation loop must gate its retry on the classified failure',
  );
  assert.ok(
    /for \(let attempt = 1; attempt <= HERO_IMAGE_MAX_ATTEMPTS; attempt\+\+\)/.test(serverCode),
    'the attempt loop must be bounded by HERO_IMAGE_MAX_ATTEMPTS',
  );
});

// ── (a2) out of credits: a 500 that must NOT be retried ─────────────────────
//
// Image Studio's routeThroughSivantsProxy excludes 'gemini' from the BYOK fallback, so a
// non-OK proxy reply becomes a bare throw and its handler does `const status = err.status
// || 500`. The insufficient-credits path sets err.type but never err.status, so an
// exhausted balance arrives as HTTP 500 - byte-identical to the outage that actually
// happened. The distinction survives only in the response body.

test('an exhausted credit balance arriving as HTTP 500 is not treated as a transient outage', () => {
  const body = JSON.stringify({ error: 'Insufficient credits', type: 'insufficient_credits' });
  const f = classifyHeroImageFailure({ stage: 'generate', httpStatus: 500, body });
  assert.equal(f.reason, 'generator_out_of_credits');
  assert.equal(f.credits, true);
  assert.equal(f.transient, false, 'retrying an empty balance cannot succeed');
  assert.equal(shouldRetryHeroImage({ transient: f.transient, attempt: 1, elapsedMs: 10 }), false);
});

test('a genuine 500 with any other body is still retried', () => {
  // The proxy outage of 2026-08-31 must keep its retry.
  for (const body of ['', 'Bad Gateway', '{"error":"upstream timeout"}', '<html>502</html>']) {
    const f = classifyHeroImageFailure({ stage: 'generate', httpStatus: 500, body });
    assert.equal(f.reason, 'generator_http_5xx', `body ${JSON.stringify(body)} must stay a generic 5xx`);
    assert.equal(f.transient, true);
  }
});

test('a real 402 is authoritative and needs no text matching', () => {
  // Image Studio setting err.status = 402 is the proper fix on that side; when it lands,
  // this path takes over from the body matching with no change here.
  assert.equal(isHeroImageCreditsExhaustion({ httpStatus: 402, body: '' }), true);
  assert.equal(classifyHeroImageFailure({ stage: 'generate', httpStatus: 402 }).reason, 'generator_out_of_credits');
});

test('the credits patterns are narrow enough not to fire on ordinary error prose', () => {
  const shouldMatch = [
    'Insufficient credits',
    '{"type":"insufficient_credits"}',
    'insufficient_credits',
    'You are out of credits.',
    'Not enough credits for this generation',
    'credit balance is too low',
  ];
  for (const body of shouldMatch) {
    assert.equal(isHeroImageCreditsExhaustion({ httpStatus: 500, body }), true, `should match: ${body}`);
  }
  const shouldNotMatch = [
    'Internal Server Error',
    'credits: 7702',
    'Your credits were refunded',
    'model not found',
    'upstream connection reset',
    '',
  ];
  for (const body of shouldNotMatch) {
    assert.equal(isHeroImageCreditsExhaustion({ httpStatus: 500, body }), false, `should NOT match: ${body}`);
  }
});

test('the response body is read and preserved rather than discarded', () => {
  // The old code logged only `hero-image gen HTTP ${r.status}`, throwing away the one
  // place the distinction lives.
  assert.ok(
    /if \(!r\.ok\) \{[\s\S]{0,400}?const bodyText = await r\.text\(\)/.test(serverCode),
    'a non-OK generation reply must have its body read',
  );
  assert.ok(
    /classifyHeroImageFailure\(\{ stage: 'generate', httpStatus: r\.status, body: bodyText \}\)/.test(serverCode),
    'the body must reach the classifier, since the status cannot differentiate',
  );
  assert.ok(/body=\$\{detail\}/.test(serverCode), 'the body must be logged');
  assert.ok(/detail: outcome\.detail \|\| null/.test(serverCode), 'the body must be persisted with the reason');
});

test('the out-of-credits copy points at top-up and offers no retry', () => {
  const hero = { status: 'failed', reason: 'generator_out_of_credits', objectLabel: 'rocket', fellBack: true, outOfCredits: true };
  const text = buildGuidedQubicBuildNarration('shipped', { ...OPTS, hero });
  assert.ok(!/with your moving object in the curated scene/.test(text), 'still must not claim the object is in the scene');
  assert.ok(/credits ran out/.test(text), 'must say what actually happened');
  assert.ok(/\*\*Credits\*\*/.test(text), 'must point at the Credits drawer');
  assert.ok(
    !/Try the image again/.test(text),
    'a retry button that cannot succeed is the same false promise in a smaller box',
  );
  assert.ok(/Retrying won't help/.test(text), 'must say why no retry is offered');

  // ... and the outage copy is still the retry copy.
  const outage = buildGuidedQubicBuildNarration('shipped', { ...OPTS, hero: FELL_BACK });
  assert.ok(/Try the image again/.test(outage));
  assert.ok(!/\*\*Credits\*\*/.test(outage));
});

test('the retry card is withheld for the credits case only', () => {
  assert.ok(
    /_hero\?\.fellBack === true && _hero\?\.outOfCredits !== true\) cardBroadcast = \{ type: 'apollo-onboarding-hero-retry'/.test(serverCode),
    'the card must be emitted for outages and withheld for exhausted credits',
  );
});

test('the resolved state carries the credits split and the observed detail', () => {
  const credits = resolveGuidedHeroImageState({ heroImage: { status: 'failed', reason: 'generator_out_of_credits', objectLabel: 'rocket', detail: '{"error":"Insufficient credits"}' } });
  assert.equal(credits.outOfCredits, true);
  assert.equal(credits.fellBack, true);
  assert.equal(credits.detail, '{"error":"Insufficient credits"}');

  const outage = resolveGuidedHeroImageState({ heroImage: { status: 'failed', reason: 'generator_http_5xx', objectLabel: 'rocket' } });
  assert.equal(outage.outOfCredits, false);
  assert.equal(outage.detail, null);
});

// ── (b) three no-image reasons that stay distinguishable ────────────────────

test('the three no-image outcomes are distinguishable, not all null', () => {
  const notAttempted = resolveGuidedHeroImageState({ qubicMatch: { worldId: 'mars' } });
  const noObject = resolveGuidedHeroImageState({ heroImage: { status: 'skipped', reason: 'no_object_named' } });
  const failed = resolveGuidedHeroImageState({ heroImage: { status: 'failed', reason: 'generator_http_5xx', objectLabel: 'rocket' } });

  assert.equal(notAttempted.status, 'not_attempted');
  assert.equal(noObject.status, 'skipped');
  assert.equal(failed.status, 'failed');
  const statuses = new Set([notAttempted.status, noObject.status, failed.status]);
  assert.equal(statuses.size, 3, 'all three must remain separable');

  // And the failure carries HOW it failed, which is what the old null destroyed.
  assert.equal(failed.reason, 'generator_http_5xx');
});

test('only a real generation failure triggers the fallback disclosure', () => {
  assert.equal(resolveGuidedHeroImageState({ heroImage: { status: 'failed', reason: 'generator_http_5xx' } }).fellBack, true);
  // Nothing was promised in these states, so there is nothing to disclose.
  assert.equal(resolveGuidedHeroImageState({ heroImage: { status: 'skipped', reason: 'no_object_named' } }).fellBack, false);
  assert.equal(resolveGuidedHeroImageState({ qubicMatch: {} }).fellBack, false);
  assert.equal(resolveGuidedHeroImageState({ heroImage: { status: 'generated', reason: null } }).fellBack, false);
});

test('a legacy null path is reported as a failure with an unrecorded reason, not as success', () => {
  // Guided state written before the reason existed. It must not be rounded up.
  const legacy = resolveGuidedHeroImageState({ qubicMatch: { heroImagePath: null } });
  assert.equal(legacy.status, 'failed');
  assert.equal(legacy.reason, 'reason_unrecorded');
  assert.equal(legacy.fellBack, true);

  const legacyOk = resolveGuidedHeroImageState({ qubicMatch: { heroImagePath: '/tmp/x-hero384.png' } });
  assert.equal(legacyOk.status, 'generated');
  assert.equal(legacyOk.fellBack, false);
});

test('the object label survives so the copy can name it', () => {
  assert.equal(resolveGuidedHeroImageState({ heroImage: { status: 'failed', reason: 'generator_http_5xx', objectLabel: 'silver rocket ship' } }).objectLabel, 'silver rocket ship');
  assert.equal(resolveGuidedHeroImageState({ heroImage: { status: 'failed', reason: 'x' }, qubicMatch: { objectLabel: 'mine cart' } }).objectLabel, 'mine cart');
  assert.equal(resolveGuidedHeroImageState({ heroImage: { status: 'failed', reason: 'x' }, answers: { object: 'a rocket' } }).objectLabel, 'a rocket');
});

test('the outcome is persisted on the guided state, not only as a path', () => {
  assert.ok(
    /guidedState\.qubicMatch\.heroImagePath = _heroOutcome\.path \|\| null;/.test(serverCode),
    'the path is still stored for the build',
  );
  assert.ok(
    /guidedState\.heroImage = \{[\s\S]{0,400}?status: _heroOutcome\.status,[\s\S]{0,400}?reason: _heroOutcome\.reason,/.test(serverCode),
    'the reason must be persisted beside it',
  );
});

// ── (c) the narration ───────────────────────────────────────────────────────

const OPTS = { world: 'Lunar Moon Base', modeLabel: 'dark mode' };
const FELL_BACK = { status: 'failed', reason: 'generator_http_5xx', objectLabel: 'rocket', fellBack: true };
const RENDERED = { status: 'generated', reason: null, objectLabel: 'rocket', fellBack: false };

test('the exact false sentence: a shipped build with a fallen-back hero never claims the object is in the scene', () => {
  const text = buildGuidedQubicBuildNarration('shipped', { ...OPTS, hero: FELL_BACK });
  assert.ok(
    !/with your moving object in the curated scene/.test(text),
    'this is the clause that was false on 2026-08-31 and it must not survive a fallback',
  );
  assert.ok(/never rendered/.test(text), 'the fallback must be stated plainly');
  assert.ok(/stand-in symbol/.test(text), 'the copy must say what is there instead');
  assert.ok(/rocket/.test(text), 'the copy must name the object the user asked for');
  assert.ok(/Try the image again/.test(text), 'a retry must be offered');
  // The build itself did ship, and that part is still true.
  assert.ok(text.startsWith('Done - your Lunar Moon Base Qubic is live'));
});

test('a genuinely rendered hero still gets the claim', () => {
  const text = buildGuidedQubicBuildNarration('shipped', { ...OPTS, hero: RENDERED });
  assert.ok(/with your moving object in the curated scene/.test(text));
  assert.ok(!/stand-in symbol/.test(text), 'nothing to disclose when it worked');
  assert.ok(!/Try the image again/.test(text), 'do not offer a retry for something that succeeded');
});

test('an unknown hero state claims nothing and discloses nothing', () => {
  // Suppressing the claim is the safe direction; asserting a failure we never observed
  // would be the same bug in mirror image.
  for (const hero of [null, undefined, { status: 'not_attempted', fellBack: false }]) {
    const text = buildGuidedQubicBuildNarration('shipped', { ...OPTS, hero });
    assert.ok(!/with your moving object in the curated scene/.test(text), 'no claim without evidence');
    assert.ok(!/stand-in symbol/.test(text), 'no disclosure without evidence');
  }
});

test('unsettled + emoji fallback compose without contradicting each other', () => {
  const text = buildGuidedQubicBuildNarration('unsettled', { ...OPTS, observedStatus: 'running', hero: FELL_BACK });

  // The settlement half is unchanged and still refuses to claim anything shipped.
  assert.ok(!/is live/i.test(text), 'must not claim the Qubic is live');
  assert.ok(!/^Done\b/.test(text), 'must not open with a completion claim');
  assert.ok(/can't honestly tell you/i.test(text), 'must still state the outcome is unknown');
  assert.ok(/still reads \*\*running\*\*/.test(text), 'must still surface the observed row status');

  // The hero half is known for certain and says so - about what the BUILD CARRIED, never
  // about what is on screen, which is the thing the unsettled state just refused to assert.
  assert.ok(!/straight about|do know for certain/i.test(text), 'the disclosure is plain, not assistant-speak');
  assert.ok(/this build carried a plain stand-in symbol/.test(text), 'the disclosure is about the payload, not the screen');
  assert.ok(!/is in the scene/.test(text), 'must not assert what is on screen');
  assert.ok(!/it's in the scene now/.test(text));
});

test('failed + emoji fallback compose too', () => {
  const text = buildGuidedQubicBuildNarration('failed', { ...OPTS, hero: FELL_BACK });
  assert.ok(/didn't finish, so it isn't live yet/.test(text), 'the failure copy is unchanged');
  assert.ok(/never rendered/.test(text), 'the hero disclosure still lands');
  assert.ok(!/is live[^ ]/.test(text));
});


test('the build chip does not read as an unqualified success when the hero fell back', () => {
  assert.ok(
    /result: _hero\?\.fellBack !== true \? 'built' : \(_hero\?\.outOfCredits === true \? 'built \(out of credits - hero image unavailable\)' : 'built \(hero image unavailable\)'\)/.test(serverCode),
    'a build that shipped a stand-in must not chip as a plain success, and must say which stand-in case it was',
  );
});

// ── (d) the facing requirement ──────────────────────────────────────────────

test('the generation prompt states which way the object faces', () => {
  // Asserted by CALLING the builder, so no comment can satisfy it. The scene traverses
  // left-to-right and defaults/qubic-skeleton.html no longer mirrors generated images, so
  // the generator has to be told to face right.
  const prompt = buildGuidedHeroImagePrompt('a silver rocket ship');
  assert.ok(/clean side profile/.test(prompt), 'the original side-profile requirement stays');
  assert.ok(/facing right/.test(prompt), 'the prompt must say which way the profile faces');
  assert.ok(/right edge of the frame/.test(prompt), 'the facing must be unambiguous, not just the word "right"');
  assert.ok(!/facing left/.test(prompt));
  assert.ok(prompt.startsWith('a silver rocket ship,'), 'the object still leads the prompt');
  assert.ok(/flat, solid magenta \(#FF00FF\) background/.test(prompt) && /no ground line/.test(prompt), 'the object is drawn on a keyable flat background');
});

test('a matched world steers the hero image, and no world leaves the prompt unchanged', () => {
  // The Matrix run drew a glossy blue-and-orange quadcopter for "agent drone" because the
  // prompt never named the world and demanded vibrant colours. Asserted by calling the builder.
  const matrix = 'the Matrix — falling green code, digital rain, cascading glyph columns on black';
  const themed = buildGuidedHeroImagePrompt('agent drone', matrix);
  assert.ok(themed.startsWith('agent drone,'), 'the object still leads the prompt');
  assert.ok(themed.includes('falling green code'), 'the world description reaches the prompt');
  assert.ok(!/vibrant colours/.test(themed), 'a fixed colour demand would fight the world palette');
  assert.ok(/facing right/.test(themed) && /flat, solid magenta/.test(themed), 'facing and flat-background requirements survive');
  const plain = buildGuidedHeroImagePrompt('a silver rocket ship');
  assert.equal(plain, buildGuidedHeroImagePrompt('a silver rocket ship', '   '), 'blank style is no style');
  assert.ok(/vibrant colours/.test(plain), 'with no world the original prompt stands');
  assert.ok(buildGuidedHeroImagePrompt('x', 'y'.repeat(1000)).length < 700, 'the world text is bounded');
});

test('both generation paths pass the matched world', () => {
  assert.match(serverCode, /_generateGuidedHeroImage\(_objLabel, \{ worldStyle: _guidedHeroWorldStyle\(guidedState\) \}\)/,
    'the first generation must pass the world');
  assert.match(serverCode, /_generateGuidedHeroImage\(objLabel, \{\s*worldStyle: _guidedHeroWorldStyle\(gs\),/,
    '"Try the image again" must pass the world too, or a retry draws the object with no world');
});

test('the generator uses the shared prompt builder rather than an inline copy', () => {
  assert.ok(
    /const prompt = buildGuidedHeroImagePrompt\(obj, worldStyle\);/.test(serverCode),
    'a second inline prompt string would drift away from the facing requirement',
  );
  assert.ok(
    !/clean side profile,/.test(serverCode),
    'the old facing-less prompt string must be gone from the code',
  );
});

test('the skeleton the facing requirement serves really does traverse rightwards unmirrored', () => {
  // The requirement is only correct because of what the scene does. Pin the dependency so
  // a change on that side fails here rather than silently un-aligning the two.
  const skeleton = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'defaults', 'qubic-skeleton.html'), 'utf8');
  const hero = skeleton.slice(skeleton.indexOf('function hero(bg, glyph, motion, vh, color, imgSrc) {'));
  const imgBranch = stripComments(hero.slice(hero.indexOf('if (imgSrc) {'), hero.indexOf('} else {')));
  assert.ok(!imgBranch.includes('scaleX(-1)'), 'a generated image must not be mirrored, or the facing requirement is wrong');
  const cross = skeleton.split('\n').find((l) => l.includes('@keyframes heroCross')) || '';
  assert.ok(cross.includes('-16vw') && cross.includes('116vw'), 'the traversal must run left to right');
});

test('a stopped background-removal service is not retried', () => {
  // On 2026-09-14 the local cutout service was not running. Retrying five seconds later cannot
  // help, and before the split it also paid for a second image.
  const f = classifyHeroImageFailure({
    stage: 'cutout',
    httpStatus: 503,
    body: JSON.stringify({ error: 'The background-removal service at http://127.0.0.1:4858 is not reachable.', code: 'BG_REMOVAL_UNAVAILABLE' }),
  });
  assert.equal(f.reason, 'cutout_service_unavailable');
  assert.equal(f.transient, false);
  assert.equal(shouldRetryHeroImage({ transient: f.transient, attempt: 1, elapsedMs: 0 }), false);
  // An ordinary cutout 5xx is still a timing problem.
  assert.equal(classifyHeroImageFailure({ stage: 'cutout', httpStatus: 502, body: 'bad gateway' }).transient, true);
});

test('a cutout failure never pays for a second image', () => {
  // Generation and cutout are separate steps: the image is generated at most once per call,
  // retries only redo the cutout, and "Try the image again" hands back the saved image.
  assert.match(serverCode, /const generateOnce = async \(attempt\) => \{/);
  assert.match(serverCode, /const cutoutOnce = async \(fp\) => \{/);
  assert.match(serverCode, /if \(!generatedFile \|\| !existsSync\(generatedFile\)\) \{\s*const generated = await generateOnce\(attempt\);/,
    'a retry must reuse the file it already generated');
  assert.match(serverCode, /let generatedFile = reusePath && existsSync\(reusePath\) \? reusePath : null;/);
  assert.match(serverCode, /reusePath: String\(gs\.heroImage\?\.generatedPath \|\| ''\)\.trim\(\)/,
    '"Try the image again" must hand back the saved image');
});
