// Guided onboarding picks a world, Orbit matches it to one of the 64 pre-built worlds in
// defaults/qubic-skeleton.html, and the theme tweak emits
//   html[data-vibe]{ --scene-primary: ...; --scene-atmo: ...; }
// That only repaints a world whose backdrop actually READS those variables. Until this
// rollout only `stadium` did, so a lunar palette produced a lunar board on a Mars-brown
// scene. Every world now maps its backdrop to the two roles:
//
//   --scene-primary = the dominant surface/structure mass (the field, the ground, the hull)
//   --scene-atmo    = the atmosphere/glow behind it
//
// Two properties this file exists to defend:
//
// 1. NO-OP WHEN UNSET. Every reference is `var(--role, <the original hex>)`. A bare
//    `var(--scene-primary)` resolves to nothing and paints the mass transparent/black in
//    every unthemed build, so the fallback is not optional.
// 2. ROLES, NOT REPAINT-EVERYTHING. Accent literals (crater shadows, windows, lava, the
//    ball, neon signage, stained-glass panes) stay literal, or every themed world
//    collapses into a monochrome smear. The counts below pin how many worlds opted in.
//
// Note on searching this file: it is one 260KB document of CSS + inline JS + SVG, and it
// talks about itself in comments. Everything below strips comments first -- the lesson
// from qubic-hero-facing.test.mjs, where a naive substring search matched the fix's own
// prose instead of its code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const skeleton = readFileSync(join(ROOT, 'defaults', 'qubic-skeleton.html'), 'utf8');
const lines = skeleton.split('\n');

// Blank out /* CSS */ and // JS comments without moving any line, so line indices stay
// usable for the block scoping below.
const code = (() => {
  let s = skeleton.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  return s
    .split('\n')
    .map((l) => (/^\s*\/\//.test(l) ? '' : l))
    .join('\n');
})();
const codeLines = code.split('\n');

const ROLES = ['primary', 'atmo'];
const ref = (role) => new RegExp(`var\\(\\s*--scene-${role}\\s*,`, 'g');

// The world list is the product's own, not a copy.
const IDS = JSON.parse(
  /const ids = Object\.freeze\((\[[^\]]*\])\)/.exec(skeleton)[1].replace(/"/g, '"'),
);

test('the skeleton still ships exactly 65 worlds', () => {
  // 64 at the time of the --scene-* rollout, +1 for `matrix`: the Matrix look is distinctive
  // enough that no other world approximates it, and "Digital Matrix" used to land on neongrid.
  assert.equal(IDS.length, 65);
});

test('no bare var(--scene-primary) / var(--scene-atmo) without a fallback', () => {
  // This is the safety property. Unset + no fallback = an unpainted scene in every build
  // that is not being themed, i.e. almost all of them.
  for (const role of ROLES) {
    const bare = new RegExp(`var\\(\\s*--scene-${role}\\s*\\)`, 'g');
    const hits = code.match(bare) || [];
    assert.equal(hits.length, 0, `found ${hits.length} bare var(--scene-${role}) with no fallback`);
  }
});

test('every fallback is a literal colour, never another variable', () => {
  // A var() chained into another var() would reintroduce the "unset paints nothing" hole
  // one level down.
  const all = [...code.matchAll(/var\(\s*--scene-(primary|atmo)\s*,\s*([^)]*)\)/g)];
  assert.ok(all.length > 100, `expected the rollout to be broad, saw ${all.length} references`);
  for (const [whole, , fallback] of all) {
    assert.match(
      fallback.trim(),
      /^#[0-9a-fA-F]{3,8}$/,
      `fallback should be a literal hex colour: ${whole}`,
    );
  }
});

test('scene vars are never used in a bare SVG presentation attribute', () => {
  // Firefox and Safari do not resolve var() in fill="..." / stroke="..." presentation
  // attributes; only a style declaration works everywhere. `stadium` set that precedent
  // with style="fill:var(--scene-primary,#1f7a3e)" and the rollout follows it, so a
  // regression here would silently blank the mass in those browsers.
  for (const attr of ['fill', 'stroke', 'stop-color']) {
    const bad = new RegExp(`${attr}="[^"]*var\\(\\s*--scene-`, 'g');
    const hits = code.match(bad) || [];
    assert.equal(
      hits.length,
      0,
      `${attr}="var(--scene-...)" must be style="${attr}:var(--scene-...)": ${hits.join(', ')}`,
    );
  }
});

// ── Which world does each reference belong to? ───────────────────────────────
// Two homes: the per-vibe CSS block (:root is the cosmos default), and the world's
// bespoke scene builder in the SC map / its dedicated *Scene module.
function worldsWiredIn(role) {
  const found = new Set();
  const re = ref(role);
  const uses = (s) => {
    re.lastIndex = 0;
    return re.test(s);
  };

  // CSS: html[data-vibe="x"] { ... }, and :root { ... } which IS the cosmos default.
  // [data-theme="light"] variants are deliberately not part of the rollout.
  let cur = null;
  for (const l of codeLines) {
    const m = /^html\[data-vibe="([a-z0-9]+)"\]\s*\{/.exec(l);
    if (m) cur = m[1];
    else if (/^:root\s*\{/.test(l)) cur = 'cosmos';
    else if (/^html\[/.test(l)) cur = null;
    if (cur && uses(l)) found.add(cur);
  }

  // JS: the SC map's per-world scene builders, plus DraculaScene.
  const scAt = codeLines.findIndex((l) => l.trim() === 'const SC = {');
  assert.notEqual(scAt, -1, 'the SC scene map should still exist');
  const heads = [];
  codeLines.forEach((l, i) => {
    const m = i > scAt && /^ {4}([a-z]+)\(bg\)\s*\{/.exec(l);
    if (m) heads.push([i, m[1]]);
  });
  assert.ok(heads.length > 50, `expected the SC map to hold the bespoke scenes, saw ${heads.length}`);
  heads.forEach(([start, name], n) => {
    const end = n + 1 < heads.length ? heads[n + 1][0] : codeLines.length;
    if (codeLines.slice(start, end).some(uses)) found.add(name);
  });
  const dracStart = codeLines.findIndex((l) => l.startsWith('const DraculaScene'));
  const dracEnd = codeLines.findIndex((l, i) => i > dracStart && l.startsWith('const '));
  if (codeLines.slice(dracStart, dracEnd).some(uses)) found.add('dracula');

  return found;
}

test('every one of the 64 worlds maps its atmosphere to --scene-atmo', () => {
  const wired = worldsWiredIn('atmo');
  const missing = IDS.filter((id) => !wired.has(id));
  assert.deepEqual(missing, [], `worlds with no --scene-atmo: ${missing.join(', ')}`);
  assert.deepEqual([...wired].filter((w) => !IDS.includes(w)), [], 'no stray non-world entries');
});

// neongrid left the skip list deliberately. The original reasoning -- "the two grid
// strokes ARE the design" -- holds for the PAIR but not for each stroke: the cyan
// verticals and pyramids are the dominant structure and the magenta horizontals are
// the accent that makes it two-tone. Wiring only the cyan keeps the identity and lets
// a palette drive the world. Found when a "Digital Matrix" vibe matched neongrid (no
// matrix world exists), the board went matrix-green, and the scene stayed
// magenta-and-cyan because every stroke in it was literal.
test('--scene-primary is wired for 58 worlds; the 7 skips are the abstract ones', () => {
  // Skipped on purpose: these worlds have no dominant surface to carry the role. Forcing
  // one would mean repainting the very thing that makes them what they are (the neon
  // wireframe, the gold, the stained-glass panes, the deliberately monochrome set).
  // Their backdrop still re-tints through --scene-atmo.
  const SKIPPED = ['arcade', 'blueprint', 'cosmos', 'goldluxe', 'lavalamp', 'mono', 'stainedglass'];
  const wired = worldsWiredIn('primary');
  const actualSkips = IDS.filter((id) => !wired.has(id)).sort();
  assert.deepEqual(actualSkips, SKIPPED, 'the set of worlds without a --scene-primary changed');
  // 57 + `matrix`, whose glyph columns are a real dominant structure and opted in.
  assert.equal(wired.size, 58);
});

test('stadium, the precedent, still works', () => {
  // stadium is the world the whole mechanism was designed against; if its wiring rots the
  // rollout has no reference point.
  const block = code.slice(
    code.indexOf('html[data-vibe="stadium"] {'),
    code.indexOf('}', code.indexOf('--celebration', code.indexOf('html[data-vibe="stadium"] {'))),
  );
  assert.equal(
    (block.match(/var\(\s*--scene-atmo\s*,\s*#[0-9a-f]{6}\s*\)/g) || []).length,
    2,
    'stadium should still tint both atmosphere radials',
  );
  const scAt = code.indexOf('    stadium(bg){');
  const scene = code.slice(scAt, code.indexOf('    steampunk(bg){'));
  assert.match(scene, /style="fill:var\(--scene-primary,\s*#1f7a3e\)"/, 'stadium field ellipse');
  // ...and the accents it deliberately leaves alone.
  assert.ok(scene.includes('#fff7d0'), 'floodlight bulbs stay literal');
  assert.ok(scene.includes('#12202e'), 'the stand stays literal');
});

test('accent colours that must stay distinct were not swallowed by a role', () => {
  // A spot-check across the judgement calls: if someone later blanket-replaces every hex
  // in a scene, these are the first things that would disappear.
  const accents = [
    ['#ff6a2a', "dino's volcano flame"],
    ['#6a2a12', "mars crater shadows"],
    ['#ffb347', "dracula's lit windows"],
    ['#8aff9a', "haunted's green windows"],
    ['#ffce4a', "dragon's hoard gold"],
    ['#e8721a', "halloween's pumpkins"],
    ['#ff5a1a', "volcano's lava"],
    ['#e8e8e8', "speedway's checkered flag"],
  ];
  for (const [hex, what] of accents) {
    assert.ok(code.includes(hex), `${what} (${hex}) should still be a literal`);
  }
});
