import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const source = readFileSync(join(process.cwd(), 'src', 'modules', 'pipeline.js'), 'utf8');

test('merge-conflict Copy details stores multiline payload outside inline JavaScript', () => {
  assert.match(source, /data-rp-copy-text="\$\{copyAttr\}"/);
  assert.match(source, /rpCopyButtonDataText\(event\.currentTarget, 'Copy details'\)/);
  assert.doesNotMatch(
    source,
    /rpCopyButtonText\(event\.currentTarget, '\$\{copyAttr\}', 'Copy details'\)/,
  );
});

test('Copy details data helper reads decoded data attribute payload', () => {
  assert.match(source, /async function rpCopyButtonDataText\(btn, revertText\)/);
  assert.match(source, /rpCopyButtonText\(btn, btn\.dataset\?\.rpCopyText \|\| '', revertText\)/);
});
