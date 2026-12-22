import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// #5136 originally asserted the PRE-#5161 behavior: it expected the sidebar formatter to
// blank stale finite values to N/A. That contract was intentionally reversed by #5161 (keep
// last-known finite values, mark them stale) and consolidated by #5277 (status-independent
// display). This test was corrected — not deleted — to assert the real, intended contract:
// finite values are preserved and rendered; N/A is reserved for the absence of any finite
// value. See tests/quota-consolidation-5277.test.mjs for the full consolidation coverage.

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`Could not extract ${name}`);
}

const formatValue = new Function(`
  const QUOTA_WIDGET_STALE_MS = 20 * 60 * 1000;
  ${extractFunction(dashboard, 'quotaSidebarWidgetIsStale')}
  ${extractFunction(dashboard, 'quotaSidebarWidgetFormatValue')}
  ${extractFunction(dashboard, '_quotaPct')}
  ${extractFunction(dashboard, '_quotaTsMs')}
  return quotaSidebarWidgetFormatValue;
`)();

const freshSnapshot = { status: 'ok', lastUpdated: Date.now() };
const staleSnapshot = { status: 'stale', lastUpdated: Date.now() - 25 * 60 * 1000 };

test('formatter reserves N/A strictly for the absence of a finite value', () => {
  assert.equal(formatValue(freshSnapshot, null), 'N/A');
  assert.equal(formatValue(freshSnapshot, undefined), 'N/A');
  assert.equal(formatValue(freshSnapshot, ''), 'N/A');
  assert.equal(formatValue(freshSnapshot, 'not-a-number'), 'N/A');
});

test('formatter preserves genuine fresh zero and non-zero values', () => {
  assert.equal(formatValue(freshSnapshot, 0), '0%');
  assert.equal(formatValue(freshSnapshot, 15), '15%');
});

test('formatter no longer blanks stale finite values (corrected #5136 contract)', () => {
  // Pre-#5161 this returned N/A. The intended contract keeps the value; staleness is
  // signalled by the chip class, not by discarding the number.
  assert.equal(formatValue(staleSnapshot, 0), '0%');
  assert.equal(formatValue(staleSnapshot, 15), '15%');
});
