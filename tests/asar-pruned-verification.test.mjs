import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { extractForVerification } from '../scripts/extract-asar-for-verification.mjs';

const require = createRequire(import.meta.url);
const asar = require('@electron/asar');

test('verification accepts only deliberately pruned foreign natives and reads nested packed code', async t => {
  const scratch = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'asar-pruned-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const own = 'node_modules/node-pty/prebuilds/win32-x64/pty.node';
  const foreign = 'node_modules/node-pty/prebuilds/win32-arm64/pty.node';
  const unknown = 'node_modules/other/required.node';
  for (const file of ['src/deep/nested/code.js', own, foreign, unknown]) {
    mkdirSync(dirname(join(source, file)), { recursive: true });
    writeFileSync(join(source, file), 'export const intact = true;');
  }
  const archive = join(root, 'app.asar');
  await asar.createPackageWithOptions(source, archive, { unpackDir: 'node_modules' });
  rmSync(join(`${archive}.unpacked`, foreign));
  const output = join(root, 'output');
  assert.deepEqual(extractForVerification(archive, output, { platform: 'win32', arch: 'x64' }), { pruned: 1 });
  assert.equal(readFileSync(join(output, 'src/deep/nested/code.js'), 'utf8'), 'export const intact = true;');
  assert.throws(() => extractForVerification(archive, output, { platform: 'win32', arch: 'arm64' }), /ENOENT/);
  rmSync(join(`${archive}.unpacked`, own));
  assert.throws(() => extractForVerification(archive, output, { platform: 'win32', arch: 'x64' }), /ENOENT/);
  writeFileSync(join(`${archive}.unpacked`, own), 'native');
  rmSync(join(`${archive}.unpacked`, unknown));
  assert.throws(() => extractForVerification(archive, output, { platform: 'win32', arch: 'x64' }), /ENOENT/);
});
