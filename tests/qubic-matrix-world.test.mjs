// The `matrix` world. A user asked guided onboarding for "Digital Matrix"; no matrix world
// existed, so it matched `neongrid` and they got a magenta-and-cyan synthwave grid under a
// matrix-green board. The Matrix look is distinctive enough that no other world approximates
// it, so it is now its own world — and it has to stay registered in ALL of its homes: the
// per-vibe CSS block, the SC scene builder, the FxScenes CONFIG props/hero table, the runtime
// id list, and the library + match descriptions + aliases in src/qubic-theme.js. Miss one and
// the failure is silent: a world that renders black, or a phrase that never reaches it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JSDOM } from 'jsdom';

import {
  mapVibeToBuiltin,
  QUBIC_BUILTIN_VIBES,
  QUBIC_WORLD_LIBRARY,
  QUBIC_WORLD_MATCH_DESCRIPTIONS,
} from '../src/qubic-theme.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const skeleton = readFileSync(join(ROOT, 'defaults', 'qubic-skeleton.html'), 'utf8');

// The scene builder body, sliced out of the SC map so nothing below can match the file's own
// prose about the scene instead of the scene.
const sceneBody = (() => {
  const start = skeleton.indexOf('    matrix(bg){');
  assert.notEqual(start, -1, 'the SC map should hold a matrix(bg) scene builder');
  const end = skeleton.indexOf('    vaporwave(bg){', start);
  assert.ok(end > start, 'matrix should sit inside the SC map');
  return skeleton.slice(start, end);
})();

test('matrix is registered in the skeleton: CSS block, scene, props table, id list', () => {
  assert.match(skeleton, /html\[data-vibe="matrix"\] \{/, 'per-vibe CSS block');
  assert.ok(sceneBody.includes("bg.insertAdjacentHTML('beforeend'"), 'scene builds a backdrop');
  assert.match(skeleton, /\n {4}matrix:\[.*\['\S+','hero[A-Za-z]+',\d+\]\]/, 'CONFIG props/hero row');
  assert.match(skeleton, /const ids = Object\.freeze\(\[[^\]]*"matrix"/, 'runtime id list');
});

test('the matrix CSS block defines the same variable set as its neighbours', () => {
  const varsOf = (id) => {
    const at = skeleton.indexOf(`html[data-vibe="${id}"] {`);
    assert.notEqual(at, -1, id);
    const block = skeleton.slice(at, skeleton.indexOf('\n}', at));
    return new Set([...block.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map((m) => m[1]));
  };
  const neighbour = varsOf('neongrid');
  const matrix = varsOf('matrix');
  const missing = [...neighbour].filter((v) => !matrix.has(v));
  // A missing variable inherits something wrong rather than failing loudly, so this is the
  // check that catches a half-copied block.
  assert.deepEqual(missing, [], `matrix is missing: ${missing.join(', ')}`);
});

test('matrix maps its scene to the --scene-* roles, with literal fallbacks', () => {
  const block = skeleton.slice(
    skeleton.indexOf('html[data-vibe="matrix"] {'),
    skeleton.indexOf('\n}', skeleton.indexOf('html[data-vibe="matrix"] {')),
  );
  assert.match(block, /var\(--scene-atmo, #[0-9a-f]{6}\)/, 'atmosphere radial tints via --scene-atmo');

  // The falling glyph columns are the dominant structure -> --scene-primary, in both the static
  // SVG glyph field and the animated DOM columns.
  const primary = [...sceneBody.matchAll(/var\(--scene-primary, (#[0-9a-f]{3,8})\)/g)];
  assert.ok(primary.length >= 2, `expected the rain to carry --scene-primary, saw ${primary.length}`);
  for (const [, fallback] of primary) assert.equal(fallback, '#00ff41', 'phosphor-green fallback');
  assert.match(sceneBody, /var\(--scene-atmo, #[0-9a-f]{6}\)/, 'the ground wash carries --scene-atmo');

  // No bare var(), and never the SVG presentation-attribute form (Firefox/Safari drop it).
  for (const role of ['primary', 'atmo']) {
    assert.doesNotMatch(sceneBody, new RegExp(`var\\(\\s*--scene-${role}\\s*\\)`), `bare --scene-${role}`);
  }
  for (const attr of ['fill', 'stroke', 'stop-color']) {
    assert.doesNotMatch(sceneBody, new RegExp(`${attr}="[^"]*var\\(\\s*--scene-`), `${attr}= attribute form`);
  }
  assert.match(sceneBody, /style="fill:var\(--scene-primary, #00ff41\)"/, 'style-declaration form');
});

test('the leading rain character stays a literal accent', () => {
  // Roles, not repaint-everything: if the head of each column took --scene-primary too, a
  // themed palette would flatten the rain into one undifferentiated green.
  assert.ok(sceneBody.includes("c.style.color='#d8ffe0'"), 'head glyph keeps its own near-white');
  assert.doesNotMatch(
    sceneBody.slice(sceneBody.indexOf('if(i===n-1)')),
    /var\(--scene-primary/,
    'the head glyph must not be driven by the role variable',
  );
});

test('matrix is registered in src/qubic-theme.js for menus and for matching', () => {
  assert.equal(QUBIC_WORLD_LIBRARY.matrix, 'Digital Matrix');
  assert.ok(QUBIC_BUILTIN_VIBES.includes('matrix'));
  const description = QUBIC_WORLD_MATCH_DESCRIPTIONS.matrix;
  assert.ok(description, 'the matcher reasons over the description; it must exist');
  // Written for retrieval: the name, the palette, and the words a user actually types.
  for (const word of ['matrix', 'green', 'digital rain', 'code']) {
    assert.ok(description.toLowerCase().includes(word), `description should mention "${word}"`);
  }
});

test('"Digital Matrix" — the reported input — now resolves to matrix, not neongrid', () => {
  // mapVibeToBuiltin returning something other than 'arcade' forces the deterministic
  // resolution in _matchQubicWorldAndHero (via resolveFallbackWorld).
  assert.equal(mapVibeToBuiltin('Digital Matrix'), 'matrix');
  assert.notEqual(mapVibeToBuiltin('Digital Matrix'), 'neongrid');
  for (const phrase of [
    'matrix', 'the matrix', 'digital matrix', 'digital rain', 'green code',
    'code rain', 'falling code', 'matrix code', 'a matrix world', 'THE MATRIX ',
  ]) {
    assert.equal(mapVibeToBuiltin(phrase), 'matrix', `"${phrase}" should reach matrix`);
  }
  // ...without stealing its neighbour.
  assert.equal(mapVibeToBuiltin('neon grid'), 'neongrid');
});

test('the matrix world renders with its rain and its moving hero', () => {
  const dom = new JSDOM(skeleton, { runScripts: 'outside-only', url: 'https://qubic.test/' });
  const scripts = [...skeleton.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const sceneRuntime = scripts.find((source) => source.includes('const ArcadeScene'));
  assert.ok(sceneRuntime);
  dom.window.eval(sceneRuntime);

  assert.equal(dom.window.QubicWorlds.render('matrix'), true);
  assert.equal(dom.window.document.documentElement.dataset.vibe, 'matrix');
  const bg = dom.window.document.getElementById('fx-bg');
  assert.ok(bg.querySelector('.fx-scene svg text'), 'static glyph field');
  assert.ok(bg.querySelector('.fx-hero'), 'moving hero');
  const columns = [...bg.children].filter((el) => /rainFall/.test(el.style.animation || ''));
  assert.ok(columns.length >= 12, `expected falling glyph columns, saw ${columns.length}`);
  assert.ok(columns.every((c) => c.children.length > 1), 'each column is a run of glyphs');
});
