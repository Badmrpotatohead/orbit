import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('the sidebar gives every icon an edge in both themes', () => {
  const at = css.indexOf('img.qubic-icon');
  assert.notEqual(at, -1, 'the sidebar icon needs a rule of its own');
  const rule = css.slice(at, css.indexOf('}', at));
  assert.match(rule, /background-color:\s*var\(/, 'a backdrop so a dark icon is not a void');
  assert.match(rule, /box-shadow:[^;]*inset/, 'a ring so a pale icon still has a boundary');
  assert.match(rule, /var\(--[a-z-]+,\s*rgba\(/, 'theme tokens need literal fallbacks');
});

test('the icon is still cropped square and rounded at render', () => {
  const at = dashboard.indexOf('class="qubic-icon"');
  const markup = dashboard.slice(dashboard.lastIndexOf('<img', at), dashboard.indexOf('>', at));
  assert.match(markup, /object-fit:cover/);
  assert.match(markup, /border-radius:/);
});
