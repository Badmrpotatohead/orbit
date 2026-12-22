// Regression — the tweak override must be scoped to the MATCHED world, not to every world.
//
// mergeQubicTheme injected its `!important` palette under the attribute-EXISTS selector
// `html[data-vibe]`, which matches EVERY world. So the matched world's palette was forced onto
// all the unlocked ones: a "Digital Matrix" build rendered Dracula's Castle green instead of dark
// red, and Golf murky dark green instead of light blue sky over fairway. The mechanism predates
// the --scene-* rollout — while only `stadium` consumed those roles a global override repainted
// almost nothing — but wiring 58 worlds to `var(--scene-primary, #literal)` made it bite.
//
// The fix scopes the whole override (board vars included — the product call is that the board
// follows the world) to `html[data-vibe="<matched>"]`. Per-world blocks are the same specificity,
// so !important is what breaks the tie; the assertions below read COMPUTED values off a rendered
// document rather than matching strings, so the cascade is actually exercised.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JSDOM } from 'jsdom';

import { sanitizeQubicTheme, mergeQubicTheme, mergeQubicVibe } from '../src/qubic-theme.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const skeleton = readFileSync(join(ROOT, 'defaults', 'qubic-skeleton.html'), 'utf8');

// The reported build: "Digital Matrix" (green on black) with the optional worlds unlocked.
const MATRIX_THEME = {
  bg: '#050805', bg_secondary: '#0a120a', text_color: '#00ff41',
  p1_color: '#00ff41', p2_color: '#ccffcc',
  p1_color_light: '#00ff4144', p2_color_light: '#ccffcc44',
  cell_bg: '#0d140d', cell_border: '#1a2e1a', cell_hover: '#00ff4144',
  win_color: '#ffffff', scene_primary: '#003300', scene_atmo: '#001a00',
  theme_default: 'dark',
};

function buildThemed(theme, vibe, visibleVibes) {
  const s = sanitizeQubicTheme(theme);
  const tinted = mergeQubicTheme(skeleton, s.theme, s.font_import || null);
  return mergeQubicVibe(tinted.html, {
    vibe,
    visibleVibes: visibleVibes || ['arcade', vibe],
    heroOverride: ['🕶️', 'heroStreak', 18],
  }).html;
}

// A live document with the scene runtime evaluated, so switching worlds goes through the app's
// own QubicWorlds.render() (which is what stamps <html data-vibe>) instead of a hand-set attribute.
function renderable(html) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://qubic.test/' });
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const sceneRuntime = scripts.find((source) => source.includes('const ArcadeScene'));
  assert.ok(sceneRuntime, 'scene runtime not found in the built page');
  dom.window.eval(sceneRuntime);
  return {
    show(world) {
      assert.equal(dom.window.QubicWorlds.render(world), true, `render(${world})`);
      assert.equal(dom.window.document.documentElement.dataset.vibe, world);
      const cs = dom.window.getComputedStyle(dom.window.document.documentElement);
      return (name) => cs.getPropertyValue(name).trim();
    },
  };
}

// The injected block, comments stripped, so no assertion below can be satisfied by the prose in
// qubic-theme.js explaining the old selector.
function overrideBlock(html) {
  const at = html.indexOf('<style data-qubic-theme-override');
  if (at === -1) return null;
  return html.slice(at, html.indexOf('</style>', at) + '</style>'.length)
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

test('the override is scoped to the matched world, never emitted as a bare html[data-vibe]', () => {
  const html = buildThemed(MATRIX_THEME, 'matrix', ['arcade', 'matrix', 'golf', 'dracula']);
  const block = overrideBlock(html);
  assert.ok(block, 'override style block missing');
  assert.match(block, /html\[data-vibe="matrix"\]\s*\{/, 'override is not scoped to the matched world');
  // The bug, stated directly: an attribute-exists selector matches every world.
  assert.doesNotMatch(block, /html\[data-vibe\]\s*\{/, 'bare html[data-vibe] — the theme bleeds to every world');
  assert.doesNotMatch(block, /html\[data-vibe\]\s*,/, 'bare html[data-vibe] in a selector list');
  // Board vars travel with the world too, not only the scene pair.
  for (const decl of ['--bg: #050805 !important', '--text-color: #00ff41 !important',
    '--p1-color: #00ff41 !important', '--cell-bg: #0d140d !important',
    '--scene-primary: #003300 !important', '--scene-atmo: #001a00 !important']) {
    assert.ok(block.includes(decl), `missing scoped declaration: ${decl}`);
  }
});

test('the source no longer emits the attribute-exists selector at all', () => {
  const source = readFileSync(join(ROOT, 'src', 'qubic-theme.js'), 'utf8')
    .split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(source, /html\\?\[data-vibe\]\s*\{/, 'a bare html[data-vibe] block is still built');
  assert.match(source, /html\\?\[data-vibe="\$\{scopeVibe\}"\]/, 'the emitted selector should interpolate the scope');
});

test('rendered: the matched world (matrix) still gets the full themed palette, board and scene', () => {
  const page = renderable(buildThemed(MATRIX_THEME, 'matrix', ['arcade', 'matrix', 'golf', 'dracula']));
  const v = page.show('matrix');
  assert.equal(v('--bg'), '#050805', 'matched world lost its themed background');
  assert.equal(v('--text-color'), '#00ff41');
  assert.equal(v('--p1-color'), '#00ff41');
  assert.equal(v('--p2-color'), '#ccffcc');
  assert.equal(v('--cell-bg'), '#0d140d');
  assert.equal(v('--scene-primary'), '#003300', 'matched scene not repainted');
  assert.equal(v('--scene-atmo'), '#001a00');
});

test('rendered: Golf keeps its own light-blue sky over fairway (the reported case)', () => {
  const page = renderable(buildThemed(MATRIX_THEME, 'matrix', ['arcade', 'matrix', 'golf', 'dracula']));
  const v = page.show('golf');
  assert.equal(v('--bg'), '#dff0e3', 'Golf is wearing the Matrix background');
  assert.equal(v('--text-color'), '#1f3324');
  assert.equal(v('--p1-color'), '#2f8f4e', 'Golf lost its fairway green');
  assert.equal(v('--p2-color'), '#d23b34', 'Golf lost its flag red');
  // Unset is the point: every scene reference is var(--scene-primary, #literal), so an unset
  // role is exactly what restores the world's designed colours.
  assert.equal(v('--scene-primary'), '', 'scene role still forced on a non-matched world');
  assert.equal(v('--scene-atmo'), '', 'scene role still forced on a non-matched world');
});

test("rendered: Dracula's Castle keeps its dark red palette (the reported case)", () => {
  const page = renderable(buildThemed(MATRIX_THEME, 'matrix', ['arcade', 'matrix', 'golf', 'dracula']));
  const v = page.show('dracula');
  assert.equal(v('--bg'), '#08040a', "Dracula's Castle is wearing the Matrix background");
  assert.equal(v('--text-color'), '#f3e2e8');
  assert.equal(v('--p1-color'), '#ff2e4e', 'Dracula lost its blood red');
  assert.equal(v('--scene-primary'), '', 'scene role still forced on a non-matched world');
  assert.equal(v('--scene-atmo'), '', 'scene role still forced on a non-matched world');
});

test('rendered: the world literals behind the scene roles are the designed ones', () => {
  // Proves the fallbacks the whole --scene-* rollout rests on are intact for the two reported
  // worlds — an unset role only helps if the literal behind it is the world's own colour.
  const blockOf = (id) => {
    const at = skeleton.indexOf(`html[data-vibe="${id}"] {`);
    assert.notEqual(at, -1, id);
    return skeleton.slice(at, skeleton.indexOf('\n}', at));
  };
  assert.match(blockOf('golf'), /var\(--scene-atmo, #bfe3f5\)/, 'golf sky-blue fallback');
  assert.match(blockOf('golf'), /var\(--scene-primary, #bfe6c4\)/, 'golf fairway fallback');
  assert.match(blockOf('dracula'), /var\(--scene-atmo, #[0-9a-f]{6}\)/, 'dracula atmosphere fallback');
});

test('switching worlds changes the board too — the board follows the world', () => {
  const page = renderable(buildThemed(MATRIX_THEME, 'matrix', ['arcade', 'matrix', 'golf', 'dracula']));
  const boardOf = (world) => {
    const v = page.show(world);
    return ['--bg', '--text-color', '--p1-color', '--p2-color'].map(v).join('|');
  };
  const seen = new Set([boardOf('matrix'), boardOf('golf'), boardOf('dracula'), boardOf('arcade')]);
  assert.equal(seen.size, 4, 'worlds share a board palette — the theme is still bleeding');
});

test('a theme-only build (no vibe merge) scopes to the skeleton default world', () => {
  const s = sanitizeQubicTheme(MATRIX_THEME);
  const block = overrideBlock(mergeQubicTheme(skeleton, s.theme, s.font_import || null).html);
  assert.ok(block, 'override style block missing');
  // 'arcade' is the skeleton's `let current` — the only world such a build shows on load.
  assert.match(block, /html\[data-vibe="arcade"\]\s*\{/, 'unscoped fallback is not the default world');
  assert.doesNotMatch(block, /html\[data-vibe\]\s*\{/);
});

test('a caller that already knows the world can scope the override directly', () => {
  const s = sanitizeQubicTheme(MATRIX_THEME);
  const block = overrideBlock(mergeQubicTheme(skeleton, s.theme, s.font_import || null, { vibe: 'dracula' }).html);
  assert.match(block, /html\[data-vibe="dracula"\]\s*\{/);
  // ...and a bogus id must not reach the selector.
  const bogus = overrideBlock(mergeQubicTheme(skeleton, s.theme, null, { vibe: 'not-a-world"] , html [x' }).html);
  assert.match(bogus, /html\[data-vibe="arcade"\]\s*\{/, 'an unknown vibe must fall back, not be interpolated');
});

test('a world with no tweak keys still gets no override block', () => {
  const tinted = mergeQubicTheme(skeleton, {}, null);
  assert.ok(!/data-qubic-theme-override/.test(tinted.html), 'override emitted for an empty theme');
});
