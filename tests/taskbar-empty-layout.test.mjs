import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve('src/modules/floating-windows.js'), 'utf8');

function extractFn(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  if (!match) throw new Error(`Function ${name} not found`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    const ch = source[cursor++];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  return source.slice(match.index, cursor);
}

test('an empty initial window layout still hydrates the persistent taskbar', () => {
  const helperSource = extractFn('_shouldRenderTaskbar');
  const decide = new Function('document', `${helperSource}; return _shouldRenderTaskbar;`)({
    getElementById: () => ({ hasChildNodes: () => false }),
  });

  assert.equal(decide(false), true, 'empty taskbar must render without a structural window change');
});

test('an already hydrated taskbar retains the structural-render fast path', () => {
  const helperSource = extractFn('_shouldRenderTaskbar');
  const decide = new Function('document', `${helperSource}; return _shouldRenderTaskbar;`)({
    getElementById: () => ({ hasChildNodes: () => true }),
  });

  assert.equal(decide(false), false, 'stable hydrated taskbar should not rerender');
  assert.equal(decide(true), true, 'structural window changes must still rerender taskbar');
});
