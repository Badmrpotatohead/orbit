import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { isAsarPathSegment } from '../src/no-asar-fs.js';
import { resolveArtifacts } from '../src/modules/build-runner.js';

test('#6079: .asar path segments are terminal leaves for artifact walks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-asar-walk-'));
  try {
    // A directory fixture models Electron's virtualized view of an archive.
    const archive = join(root, 'dist', 'bundle.asar');
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, 'must-not-be-walked.txt'), 'locked archive content');
    writeFileSync(join(root, 'dist', 'installer.exe'), 'installer');

    assert.equal(isAsarPathSegment(archive), true);
    assert.equal(isAsarPathSegment(join(root, 'dist', 'installer.exe')), false);
    const artifacts = await resolveArtifacts(root, ['dist/**/*']);
    assert.deepEqual(artifacts.map(item => item.relativePath), ['dist/installer.exe']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
