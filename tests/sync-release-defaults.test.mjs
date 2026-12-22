import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncReleaseDefaults } from '../scripts/sync-release-defaults.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-release-defaults-'));
  mkdirSync(join(root, 'context', 'core'), { recursive: true });
  mkdirSync(join(root, 'defaults', 'core'), { recursive: true });
  writeFileSync(join(root, 'context', 'core', 'orbit-reference-v4.md'), 'old registry\n');
  writeFileSync(join(root, 'context', 'core', 'orbit-reference-v5.md'), 'latest registry\n');
  writeFileSync(join(root, 'defaults', 'core', 'orbit-reference.md'), 'stale registry\n');
  writeFileSync(join(root, 'defaults', 'authored.md'), 'leave me alone\n');
  const manifestPath = join(root, 'defaults', 'sync-manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ entries: [
    { destination: 'core/orbit-reference.md', kind: 'copy', project: 'orbit', source: { kind: 'latest-reference', directory: 'context/core', slug: 'orbit' } },
    { destination: 'authored.md', kind: 'authored' },
  ] }));
  return { root, manifestPath };
}

test('release defaults sync selects the latest registry and preserves authored files', () => {
  const f = fixture();
  try {
    const dryRun = syncReleaseDefaults({ ...f, dryRun: true });
    assert.deepEqual(dryRun.changed, ['core/orbit-reference.md']);
    const result = syncReleaseDefaults(f);
    assert.deepEqual(result.changed, ['core/orbit-reference.md']);
    assert.equal(readFileSync(join(f.root, 'defaults', 'core', 'orbit-reference.md'), 'utf8'), 'latest registry\n');
    assert.equal(readFileSync(join(f.root, 'defaults', 'authored.md'), 'utf8'), 'leave me alone\n');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('release defaults sync reports every missing canonical source', () => {
  const f = fixture();
  try {
    writeFileSync(f.manifestPath, JSON.stringify({ entries: [
      { destination: 'core/missing.md', kind: 'copy', project: 'orbit', source: { path: 'context/core/missing.md' } },
    ] }));
    assert.throws(() => syncReleaseDefaults(f), /missing canonical source\(s\):\n- core\/missing\.md \(orbit\)/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
