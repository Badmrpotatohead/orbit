import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('single-step onboarding tours omit pagination dots and right-align actions', () => {
  assert.match(dashboard, /var dotsMarkup = total > 1 \? '<div class="orbit-tour-dots" role="group" aria-label="Tour steps">' \+ dots \+ '<\/div>' : '';/);
  assert.match(dashboard, /orbit-tour-row' \+ \(total > 1 \? '' : ' single-step'\)/);
  assert.match(dashboard, /\.orbit-tour-row\.single-step\{justify-content:flex-end;\}/);
});

test('multi-step tours retain their pagination dots', () => {
  assert.match(dashboard, /class="orbit-tour-dot'/);
  assert.match(dashboard, /aria-label="Go to step '/);
  assert.match(dashboard, /\.orbit-tour-dots button\.orbit-tour-dot\.on\{background:var\(--parchment-text\);\}/);
  assert.match(dashboard, /aria-label="Back"/);
});
