// Contract test for Qubic theme sanitization. The model-backed palette "tweak"
// (_generateGuidedQubicTheme) was retired in #8579, but the sanitizer/merger contract is
// still what any palette (API-supplied or hand-written) passes through: every whitelisted
// key must survive sanitizeQubicTheme, and a representative vibe palette must produce the
// expected CSS variables (so a build can re-tint instead of shipping the skeleton default
// that made a basketball game render as a green stadium).

import test from 'node:test';
import assert from 'node:assert/strict';

import { sanitizeQubicTheme, QUBIC_THEME_WHITELIST } from '../src/qubic-theme.js';

// Representative palette keys (formerly the model tweak's allowed set).
const TWEAK_KEYS = [
  'bg', 'bg_secondary', 'text_color', 'p1_color', 'p2_color',
  'p1_color_light', 'p2_color_light', 'cell_bg', 'cell_border', 'cell_hover', 'win_color', 'theme_default',
];

test('every representative palette key is a real whitelisted theme key', () => {
  for (const k of TWEAK_KEYS) {
    assert.ok(QUBIC_THEME_WHITELIST[k], `${k} is not in QUBIC_THEME_WHITELIST — it would be dropped`);
  }
});

test('a basketball-orange palette survives sanitization and re-tints the board', () => {
  const palette = {
    bg: '#1a1206', bg_secondary: '#241a0a', text_color: '#fff4e6',
    p1_color: '#ff7a1a', p2_color: '#5a3b1a', p1_color_light: '#ff7a1a44', p2_color_light: '#5a3b1a44',
    cell_bg: '#2a1e0c', cell_border: '#e07b2a', cell_hover: '#e07b2a44', win_color: '#ffb347', theme_default: 'dark',
  };
  const out = sanitizeQubicTheme(palette);
  const theme = out.theme || out;
  assert.equal(theme.bg, '#1a1206');
  assert.equal(theme.p1_color, '#ff7a1a', 'the orange accent must survive — this is the re-tint');
  assert.equal(theme.theme_default, 'dark');
  assert.deepEqual(out.keysDropped ?? [], [], 'no palette key should be dropped');
});

test('garbage/non-hex values are rejected by the sanitizer, not merged blindly', () => {
  const bad = { bg: 'orange', p1_color: '#ff7a1a', text_color: 'rgb(1,2,3)' };
  const out = sanitizeQubicTheme(bad);
  const theme = out.theme || out;
  assert.equal(theme.p1_color, '#ff7a1a', 'the one valid hex is kept');
  assert.notEqual(theme.bg, 'orange', 'a non-hex bg must be rejected (falls back to default)');
});
