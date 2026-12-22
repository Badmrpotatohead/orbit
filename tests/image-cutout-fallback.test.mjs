import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { readFileSync } from 'node:fs';
import { keyOutFlatBackground, FLAT_KEY_BACKGROUND_PROMPT } from '../src/image-cutout-fallback.js';

const SIZE = 200;
async function image(svgBody, background = '#FF00FF') {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}">`
    + `<rect width="100%" height="100%" fill="${background}"/>${svgBody}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}
async function alphaAt(buffer, x, y) {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return data[(y * info.width + x) * 4 + 3];
}

test('a flat magenta background is removed and the subject kept', async () => {
  const input = await image('<circle cx="100" cy="100" r="60" fill="#2060FF"/>');
  const out = await keyOutFlatBackground(input);
  assert.equal(out.ok, true, out.reason);
  assert.equal(await alphaAt(out.buffer, 2, 2), 0, 'corner is transparent');
  assert.equal(await alphaAt(out.buffer, 100, 100), 255, 'subject centre stays opaque');
  assert.ok(out.removedFraction > 0.2 && out.removedFraction < 0.8);
});

test('background colour inside the subject survives because it is not edge-connected', async () => {
  const input = await image('<circle cx="100" cy="100" r="70" fill="#20A040"/><circle cx="100" cy="100" r="12" fill="#FF00FF"/>');
  const out = await keyOutFlatBackground(input);
  assert.equal(out.ok, true, out.reason);
  assert.equal(await alphaAt(out.buffer, 100, 100), 255, 'an enclosed magenta detail is part of the subject');
});

test('a background that is not flat is refused rather than guessed at', async () => {
  const gradient = '<defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/></linearGradient></defs>'
    + '<rect width="100%" height="100%" fill="url(#g)"/><circle cx="100" cy="100" r="40" fill="#FF8000"/>';
  const out = await keyOutFlatBackground(await image(gradient));
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'background_not_flat');
});

test('an image with no subject is refused instead of returning an empty cutout', async () => {
  const out = await keyOutFlatBackground(await image(''));
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'subject_not_found');
});

test('an image that is already a real cutout is passed through', async () => {
  const input = await sharp({ create: { width: SIZE, height: SIZE, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}"><circle cx="100" cy="100" r="50" fill="#FFCC00"/></svg>`) }])
    .png().toBuffer();
  const out = await keyOutFlatBackground(input);
  assert.equal(out.ok, true);
  assert.equal(out.alreadyTransparent, true);
});

test('the prompt phrase asks for exactly the flat background the keyer removes', () => {
  assert.match(FLAT_KEY_BACKGROUND_PROMPT, /flat, solid magenta/);
  assert.match(FLAT_KEY_BACKGROUND_PROMPT, /no checkerboard/);
});

// ── wiring: the prompts ask for the background the keyer removes, and both cutouts use it ──
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const onboardingRoutes = readFileSync(new URL('../src/routes/onboarding.js', import.meta.url), 'utf8');

test('hero and piece prompts carry the exact flat-background phrase, and no "transparent background"', () => {
  // The hero builder is extracted standalone by its own tests, so it cannot import the
  // constant; the phrase is inlined and this keeps the copies identical.
  const occurrences = server.split(FLAT_KEY_BACKGROUND_PROMPT).length - 1;
  assert.ok(occurrences >= 3, `expected both hero prompts and the piece prompt to use the phrase, found ${occurrences}`);
  assert.doesNotMatch(server, /3D-rendered game icon on a transparent background/);
  assert.doesNotMatch(server, /whole object in frame, transparent background/);
});

test('the hero cutout falls back to the keyer before giving up to the emoji', () => {
  assert.match(server, /import \{ keyOutFlatBackground \} from '\.\/image-cutout-fallback\.js';/);
  const cutout = server.slice(server.indexOf('const cutoutOnce = async (fp) => {'), server.indexOf('const attemptOnce = async (attempt) => {'));
  assert.match(cutout, /const keyedFallback = async \(why\) => \{/);
  assert.equal((cutout.match(/const keyed = await keyedFallback\(f\.reason\);/g) || []).length, 2,
    'both the failed-response path and the thrown-error path must try the keyer');
  assert.match(cutout, /if \(!keyed\) return \{ failure:/, 'a keyer refusal still reports the original failure');
});

test('piece marks are keyed before they are trimmed and embedded', () => {
  assert.match(onboardingRoutes, /import \{ keyOutFlatBackground \} from '\.\.\/image-cutout-fallback\.js';/);
  const normalize = onboardingRoutes.slice(onboardingRoutes.indexOf('const normalizeMarkIcon = async'), onboardingRoutes.indexOf('const toDataUri = async'));
  const keyAt = normalize.indexOf('await keyOutFlatBackground(buf)');
  const trimAt = normalize.indexOf('.trim(');
  assert.ok(keyAt !== -1 && trimAt !== -1 && keyAt < trimAt, 'keying must happen before the trim step');
  assert.match(normalize, /await sharp\(source\)/, 'the trim and resize must work on the keyed image');
});
