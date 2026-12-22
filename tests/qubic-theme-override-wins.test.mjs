// Regression — the re-tint must WIN over the matched world's own palette. A world's colours live
// in a `html[data-vibe="X"]` block (more specific than the :root declaration mergeQubicTheme
// value-replaces), and mergeQubicVibe activates that block — so without an override the tweak was
// silently discarded on every matched world ("tinting is always no"). mergeQubicTheme now emits a
// `html[data-vibe="<matched>"]{ … !important }` override that beats the world block. The selector
// is scoped to the ONE matched world — a bare `html[data-vibe]` bled the palette onto every
// unlocked world; see tests/qubic-theme-override-scope.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { sanitizeQubicTheme, mergeQubicTheme, mergeQubicVibe } from '../src/qubic-theme.js';

const here = dirname(fileURLToPath(import.meta.url));
const skeleton = readFileSync(resolve(here, '../defaults/qubic-skeleton.html'), 'utf8');

function buildThemed(theme, vibe) {
  const s = sanitizeQubicTheme(theme);
  const tinted = mergeQubicTheme(skeleton, s.theme, s.fontImport || null);
  return mergeQubicVibe(tinted.html, { vibe, visibleVibes: ['arcade', vibe], heroOverride: ['🏒', 'heroStreak', 18] }).html;
}

test('the tweak palette overrides the matched world block (board actually re-tints)', () => {
  const html = buildThemed({ bg: '#08131f', p1_color: '#7fd6ff', p2_color: '#3a6ea5', theme_default: 'dark' }, 'stadium');
  assert.match(html, /data-qubic-theme-override/, 'override style block missing');
  assert.match(html, /html\[data-vibe="stadium"\]\s*\{[\s\S]*--bg:\s*#08131f !important/, 'tweak --bg is not applied with winning specificity');
  assert.match(html, /--p1-color:\s*#7fd6ff !important/, 'tweak accent not applied as an override');
});

test('scene colours repaint the stadium field + atmosphere (scene, not just board)', () => {
  const html = buildThemed({ scene_primary: '#2b6fa8', scene_atmo: '#1c4f78' }, 'stadium');
  assert.match(html, /style="fill:var\(--scene-primary/, 'stadium field no longer reads --scene-primary');
  assert.match(html, /--scene-primary:\s*#2b6fa8 !important/, 'scene_primary not applied as a winning override');
  assert.match(html, /--scene-atmo:\s*#1c4f78 !important/, 'scene_atmo not applied');
  assert.match(html, /var\(--scene-atmo/, 'atmosphere no longer references --scene-atmo');
});

test('a world with no tweak keys gets no override block (unchanged default)', () => {
  const s = sanitizeQubicTheme({});
  const tinted = mergeQubicTheme(skeleton, {}, null); // empty theme → nothing to override
  assert.ok(!/data-qubic-theme-override/.test(tinted.html), 'override emitted for an empty theme');
});
