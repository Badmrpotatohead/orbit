import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  QUBIC_THEME_DEFAULTS,
  QUBIC_THEME_WHITELIST,
  sanitizeQubicTheme,
  validateQubicFontImport,
} from '../src/qubic-theme.js';

test('Qubic skeleton has no runtime light/dark toggle', () => {
  const skeleton = readFileSync(new URL('../defaults/qubic-skeleton.html', import.meta.url), 'utf8');
  assert.doesNotMatch(skeleton, /theme-toggle-btn|qubic-theme|show-theme-toggle|show_theme_toggle/);
  assert.equal(QUBIC_THEME_WHITELIST.show_theme_toggle, undefined);
  assert.equal(QUBIC_THEME_DEFAULTS.show_theme_toggle, undefined);
});

test('sanitizeQubicTheme drops unknown keys and falls malformed known keys back to defaults', () => {
  const result = sanitizeQubicTheme({
    bg: 'candy red',
    p1_color: '#ff55aa',
    mark_p1: 'gumdrop',
    mark_p2: 'lollipop',
    theme_default: 'daytime',
    show_theme_toggle: 'false',
    app_icon_uri: 'file:///tmp/icon.png',
  });

  assert.equal(result.theme.bg, QUBIC_THEME_DEFAULTS.bg);
  assert.equal(result.theme.theme_default, QUBIC_THEME_DEFAULTS.theme_default);
  assert.equal(result.theme.p1_color, '#ff55aa');
  assert.equal(result.theme.mark_p1, 'gumdrop');
  assert.equal(result.theme.mark_p2, 'lollipop');
  assert.equal(result.theme.show_theme_toggle, undefined);
  assert.deepEqual(result.keysDropped, ['show_theme_toggle', 'app_icon_uri']);
  assert.ok(result.keysDefaulted.includes('bg'));
  assert.ok(result.keysDefaulted.includes('theme_default'));
});

test('sanitizeQubicTheme keeps only safe allowlisted font imports', () => {
  const safe = sanitizeQubicTheme(
    { font_family: "'Orbitron', monospace" },
    'https://fonts.googleapis.com/css2?family=Orbitron:wght@400;800&display=swap',
  );
  assert.equal(safe.font_import, 'https://fonts.googleapis.com/css2?family=Orbitron:wght@400;800&display=swap');

  const injected = sanitizeQubicTheme(
    { font_family: "'Orbitron', monospace" },
    "https://fonts.googleapis.com/css2?family=Orbitron');</style><script>alert(1)</script>",
  );
  assert.equal(injected.font_import, null);
  assert.ok(injected.warnings.some((warning) => /font_import/.test(warning)));

  assert.equal(validateQubicFontImport('https://fonts.bunny.net/css?family=inter:400,700'), true);
  assert.equal(validateQubicFontImport('http://fonts.googleapis.com/css2?family=Inter'), false);
  assert.equal(validateQubicFontImport('https://evil.example/fonts.css'), false);
});

test('default golf vibe defines light control-surface aliases', () => {
  const skeleton = readFileSync(new URL('../defaults/qubic-skeleton.html', import.meta.url), 'utf8');
  const golfBlock = skeleton.match(/html\[data-vibe="golf"\]\s*\{([\s\S]*?)\n\}/)?.[1] || '';

  assert.match(golfBlock, /--cell-bg:\s*rgba\(255,\s*255,\s*255,/);
  assert.match(golfBlock, /--cell-hover:\s*rgba\(222,\s*242,\s*224,/);
  assert.match(golfBlock, /--bg-secondary:\s*rgba\(255,\s*255,\s*255,/);
});
