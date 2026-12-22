import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const dashboard = fs.readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const probe = fs.readFileSync(new URL('../.orbit/tmp/theme-parity-probe.mjs', import.meta.url), 'utf8');

function channels(hex) {
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
}

function luminance(hex) {
  const linear = channels(hex).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(first, second) {
  const high = Math.max(luminance(first), luminance(second));
  const low = Math.min(luminance(first), luminance(second));
  return (high + 0.05) / (low + 0.05);
}

test('theme-color metadata has measured light and dark values while light remains default', () => {
  assert.match(dashboard, /<html class="light"/);
  assert.match(dashboard, /<meta name="theme-color" content="#FBF9F4">/);
  assert.match(dashboard, /const themeColor = \{ light: '#FBF9F4', dark: '#1B1C19' \}/);
  assert.match(dashboard, /validPreferences\.has\(stored\) \? stored : 'light'/);
  assert.match(dashboard, /meta\.setAttribute\('content', themeColor\[resolved\]\)/);
});

test('terminal palette remains literal, isolated, and AA-readable after dashboard tokenization', () => {
  const block = dashboard.match(/var TERMINAL_THEME = \{([\s\S]*?)\n\};/)?.[1];
  assert.ok(block, 'TERMINAL_THEME must remain present');
  assert.doesNotMatch(block, /var\(--/);
  const background = block.match(/background:\s*'(#[0-9a-f]{6})'/i)?.[1];
  const foreground = block.match(/foreground:\s*'(#[0-9a-f]{6})'/i)?.[1];
  assert.ok(background && foreground, 'terminal foreground/background must remain concrete colors');
  assert.ok(contrast(background, foreground) >= 4.5, `terminal contrast was ${contrast(background, foreground).toFixed(2)}:1`);
});

test('contrast checker covers text, invisible borders, bordered backgrounds, and raw literals', () => {
  assert.match(probe, /textContrastFailures/);
  assert.match(probe, /invisibleBorders/);
  assert.match(probe, /indistinctBackgrounds/);
  assert.match(probe, /rawColorLiterals/);
  assert.match(probe, /'global\/unassigned'/);
  assert.match(probe, /threshold = fontSize >= 24 \|\| \(fontSize >= 18\.667 && fontWeight >= 700\) \? 3 : 4\.5/);
  assert.match(probe, /ownDelta <= 0\.02 && parentDelta <= 0\.02/);
});
