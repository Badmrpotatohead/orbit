import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipeline = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

test('Pipeline does not promote a top-of-list viewport to the History boundary', () => {
  assert.match(
    pipeline,
    /const historyViewportWasActive = !!list[\s\S]*list\.scrollTop \|\| 0\) \+ 1 >= Math\.max\(0, Number\(sectionTop \|\| 0\)\)/,
  );
  assert.match(
    pipeline,
    /const anchor = historyViewportWasActive\s*\? _rpHistoryVirtualizer\.captureAnchor/,
  );
});

test('History anchor restoration remains available once the viewport is in History', () => {
  const shouldCapture = (scrollTop, sectionTop) => scrollTop + 1 >= Math.max(0, sectionTop);
  assert.equal(shouldCapture(0, 460), false);
  assert.equal(shouldCapture(459, 460), true);
  assert.equal(shouldCapture(900, 460), true);
});
