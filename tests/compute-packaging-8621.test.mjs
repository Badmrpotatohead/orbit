import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PACKAGING_ERRORS, PackagingError, REJECTION_REASONS, packageOutputs, unfreezeArtifactsDir, windowsReparseFlags,
} from '../src/compute/packaging.js';

const EXPECT_PNG = { names: ['render.png'], maxCount: 1, maxFileBytes: 1024 * 1024, maxTotalBytes: 1024 * 1024 };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-packaging-8621-'));
  const out = join(root, 'out');
  const outside = join(root, 'owner-files');
  mkdirSync(out);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.png'), 'OWNER-SECRET');
  return { root, out, outside, artifacts: join(root, 'artifacts') };
}

function trySymlink(target, path, type) {
  try { symlinkSync(target, path, type); return true; } catch { return false; }
}

async function withCleanup(f, run) {
  try { return await run(); } finally { await unfreezeArtifactsDir(f.artifacts); }
}

test('a legitimate image is copied, hashed and frozen', async () => {
  const f = fixture();
  const bytes = Buffer.from('\x89PNG\r\n\x1a\nfake image body');
  writeFileSync(join(f.out, 'render.png'), bytes);
  await withCleanup(f, async () => {
    const result = await packageOutputs({ outDir: f.out, artifactsDir: f.artifacts, expected: EXPECT_PNG });
    assert.deepEqual(result.manifest, [{ index: 0, name: 'render.png', bytes: bytes.length,
      sha512: createHash('sha512').update(bytes).digest('hex'), mime: 'image/png' }]);
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(readFileSync(join(f.artifacts, 'render.png')), bytes);
    assert.equal(statSync(join(f.artifacts, 'render.png')).mode & 0o222, 0, 'frozen artifacts are read-only');
  });
});

test('links, junctions and hard links are never copied or hashed', async () => {
  const f = fixture();
  const secret = join(f.outside, 'secret.png');
  const made = {
    junction: trySymlink(f.outside, join(f.out, 'junction'), 'junction'),
    fileSymlink: trySymlink(secret, join(f.out, 'render.png'), 'file'),
    dirSymlink: trySymlink(f.outside, join(f.out, 'dir-link'), 'dir'),
  };
  assert.ok(made.junction, 'creating a junction needs no privilege on Windows');
  linkSync(secret, join(f.out, 'hard.png'));
  const expected = { names: ['render.png', 'junction', 'dir-link', 'hard.png'], maxCount: 4, maxFileBytes: 1e6, maxTotalBytes: 1e6 };
  await withCleanup(f, async () => {
    await assert.rejects(packageOutputs({ outDir: f.out, artifactsDir: f.artifacts, expected }), error => {
      assert.ok(error instanceof PackagingError);
      assert.equal(error.code, PACKAGING_ERRORS.NO_ARTIFACTS);
      const reasons = Object.fromEntries(error.rejected.map(item => [item.name, item.reason]));
      assert.equal(reasons.junction, REJECTION_REASONS.LINK);
      assert.equal(reasons['hard.png'], REJECTION_REASONS.HARD_LINK);
      if (made.fileSymlink) assert.equal(reasons['render.png'], REJECTION_REASONS.LINK);
      if (made.dirSymlink) assert.equal(reasons['dir-link'], REJECTION_REASONS.LINK);
      return true;
    });
    assert.equal(existsSync(f.artifacts), false, 'nothing was frozen');
  });
});

test('out/ itself must not be a link or junction', async () => {
  const f = fixture();
  const linkedOut = join(f.root, 'linked-out');
  assert.ok(trySymlink(f.outside, linkedOut, 'junction'));
  await assert.rejects(packageOutputs({ outDir: linkedOut, artifactsDir: f.artifacts, expected: EXPECT_PNG }),
    error => error.code === PACKAGING_ERRORS.OUT_DIR_INVALID);
});

test('reparse points the lstat view misses are rejected by the attribute probe', async () => {
  const f = fixture();
  writeFileSync(join(f.out, 'render.png'), 'image');
  await withCleanup(f, async () => {
    const probe = async paths => paths.map(path => path.endsWith('render.png'));
    await assert.rejects(packageOutputs({ outDir: f.out, artifactsDir: f.artifacts, expected: EXPECT_PNG, reparseProbe: probe }),
      error => error.rejected?.[0]?.reason === REJECTION_REASONS.REPARSE_POINT);
  });
});

test('the real Windows attribute probe sees junctions and plain files correctly', { skip: process.platform !== 'win32' }, async () => {
  const f = fixture();
  writeFileSync(join(f.out, 'plain.png'), 'x');
  assert.ok(trySymlink(f.outside, join(f.out, 'junction'), 'junction'));
  assert.deepEqual(await windowsReparseFlags([join(f.out, 'plain.png'), join(f.out, 'junction'), join(f.out, 'missing')]), [false, true, true]);
});

test('only expected names are accepted, within count and size caps', async () => {
  const f = fixture();
  writeFileSync(join(f.out, 'render.png'), 'image');
  writeFileSync(join(f.out, 'notes.txt'), 'unexpected');
  mkdirSync(join(f.out, 'compositor'));
  writeFileSync(join(f.out, 'compositor', 'render.png'), 'nested');
  await withCleanup(f, async () => {
    const result = await packageOutputs({ outDir: f.out, artifactsDir: f.artifacts, expected: EXPECT_PNG });
    assert.deepEqual(result.manifest.map(item => item.name), ['render.png']);
    const reasons = Object.fromEntries(result.rejected.map(item => [item.name, item.reason]));
    assert.equal(reasons['notes.txt'], REJECTION_REASONS.UNEXPECTED_NAME);
    assert.equal(reasons.compositor, REJECTION_REASONS.DIRECTORY);
    assert.deepEqual(readdirSync(f.artifacts), ['render.png']);
  });
  const big = fixture();
  writeFileSync(join(big.out, 'render.png'), Buffer.alloc(2048));
  await withCleanup(big, async () => {
    await assert.rejects(packageOutputs({ outDir: big.out, artifactsDir: big.artifacts,
      expected: { ...EXPECT_PNG, maxFileBytes: 1024 } }), error => error.rejected?.[0]?.reason === REJECTION_REASONS.FILE_TOO_LARGE);
  });
  const many = fixture();
  for (const name of ['a.png', 'b.png', 'c.png']) writeFileSync(join(many.out, name), name);
  await withCleanup(many, async () => {
    const result = await packageOutputs({ outDir: many.out, artifactsDir: many.artifacts,
      expected: { names: ['a.png', 'b.png', 'c.png'], maxCount: 2, maxFileBytes: 100, maxTotalBytes: 100 } });
    assert.equal(result.manifest.length, 2);
    assert.deepEqual(result.rejected, [{ name: 'c.png', reason: REJECTION_REASONS.TOO_MANY }]);
  });
  const total = fixture();
  for (const name of ['a.png', 'b.png']) writeFileSync(join(total.out, name), Buffer.alloc(80));
  await assert.rejects(packageOutputs({ outDir: total.out, artifactsDir: total.artifacts,
    expected: { names: ['a.png', 'b.png'], maxCount: 2, maxFileBytes: 100, maxTotalBytes: 100 } }),
  error => error.code === PACKAGING_ERRORS.OUTPUT_TOO_LARGE);
});

test('the launcher listing must agree with what Orbit sees', async () => {
  const f = fixture();
  writeFileSync(join(f.out, 'render.png'), 'image');
  await withCleanup(f, async () => {
    await assert.rejects(packageOutputs({ outDir: f.out, artifactsDir: f.artifacts, expected: EXPECT_PNG,
      launcherListing: [{ name: 'render.png', kind: 'file', bytes: 999, removed: false }] }),
    error => error.rejected?.[0]?.reason === REJECTION_REASONS.LAUNCHER_DISAGREES);
  });
  const ok = fixture();
  writeFileSync(join(ok.out, 'render.png'), 'image');
  await withCleanup(ok, async () => {
    const result = await packageOutputs({ outDir: ok.out, artifactsDir: ok.artifacts, expected: EXPECT_PNG,
      launcherListing: [{ name: 'render.png', kind: 'file', bytes: 5, removed: false }] });
    assert.equal(result.manifest.length, 1);
  });
});

test('an existing artifacts directory is never reused', async () => {
  const f = fixture();
  writeFileSync(join(f.out, 'render.png'), 'image');
  mkdirSync(f.artifacts);
  await assert.rejects(packageOutputs({ outDir: f.out, artifactsDir: f.artifacts, expected: EXPECT_PNG }),
    error => error.code === PACKAGING_ERRORS.ARTIFACTS_DIR_EXISTS);
});
