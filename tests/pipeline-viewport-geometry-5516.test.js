// Prompt #5516 — static horizontal geometry and freeze-slot contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = readFileSync(path.join(root, 'src/dashboard.css'), 'utf8');

function ruleFor(selector) {
  const start = css.indexOf(selector);
  assert.notEqual(start, -1, `missing selector ${selector}`);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

test('pipeline list reserves its vertical gutter without horizontal scrolling', () => {
  const rule = ruleFor('.rp-pipeline-list {');
  assert.match(rule, /overflow-x\s*:\s*hidden/);
  assert.match(rule, /overflow-y\s*:\s*auto/);
  assert.match(rule, /scrollbar-gutter\s*:\s*stable/);
});

test('pipeline cards are border-box and width bounded at narrow panel sizes', () => {
  const rule = ruleFor('.rp-pipeline-card {');
  assert.match(rule, /box-sizing\s*:\s*border-box/);
  assert.match(rule, /width\s*:\s*100%/);
  assert.match(rule, /max-width\s*:\s*100%/);
  assert.match(rule, /min-width\s*:\s*0/);
  assert.doesNotMatch(rule, /min-width\s*:\s*340px/);
});

test('project label is the explicit ellipsis sink and volatile header slots flex without clipping', () => {
  const label = ruleFor('.rp-pipeline-card .rp-project-click-label {');
  assert.match(label, /flex\s*:\s*0 1 auto/);
  assert.match(label, /max-width\s*:\s*132px/);
  assert.doesNotMatch(label, /(?:^|;)\s*width\s*:/);
  assert.match(label, /min-width\s*:\s*0/);
  assert.match(label, /overflow\s*:\s*hidden/);
  assert.match(label, /text-overflow\s*:\s*ellipsis/);

  const status = ruleFor('.rp-pipeline-card .rp-pipeline-badge[data-rp-status-badge] {');
  assert.match(status, /flex\s*:\s*0 1 auto !important/);
  assert.match(status, /width\s*:\s*auto/);
  assert.match(status, /min-width\s*:\s*0/);
  assert.match(status, /max-width\s*:\s*min\(100%, 18rem\)/);
  assert.doesNotMatch(status, /84px/);

  const actions = ruleFor('.rp-pipeline-card > div:first-child > :is(span, div)[style*="margin-left:auto"] {');
  assert.match(actions, /flex\s*:\s*0 1 auto !important/);
  assert.match(actions, /width\s*:\s*auto/);
  assert.match(actions, /max-width\s*:\s*100%/);
  assert.match(actions, /flex-wrap\s*:\s*wrap/);
  assert.doesNotMatch(actions, /112px/);
});

test('freeze banner occupies a fixed overlay slot without retired card margin reserve', () => {
  assert.doesNotMatch(css, /:nth-child\(1 of :is\([\s\S]*?margin-top\s*:\s*38px/);
  const banner = ruleFor('#rp-pipeline-content > [data-rp-freeze-new-bucket] {');
  assert.match(banner, /height\s*:\s*32px/);
  assert.match(banner, /min-height\s*:\s*32px/);
  assert.match(banner, /max-height\s*:\s*32px/);
  assert.match(banner, /margin\s*:\s*0 8px -32px/);
});
