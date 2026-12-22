import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { backfillArtifactManifests, deriveBuildArtifactManifest, pruneArtifacts, selectRetentionBuilds } from '../src/modules/artifact-retention.js';
import { selectMacPublishArtifacts } from '../src/modules/publish-runner.js';

const artifact = name => ({ path: `C:/project/dist/${name}`, relativePath: `dist/${name}`, size: 1 });
const names = version => [`Orbit-by-Sivants-Setup-${version}.exe`, `Orbit-by-Sivants-Setup-${version}.exe.blockmap`, 'latest.yml'];

test('Windows manifest records only this build even when dist contains stale installers', () => {
  const all = ['2.1.7', '2.1.8', '2.1.9'].flatMap(names).map(artifact);
  assert.deepEqual(deriveBuildArtifactManifest({ project: 'orbit', version: '2.1.9', targetConfig: { platform: 'win' }, artifacts: all }).map(item => item.relativePath), names('2.1.9').map(name => `dist/${name}`));
});

test('Windows manifest resolves staged self-build entries to absolute publishable paths', (t) => {
  const artifactRoot = mkdtempSync(join(tmpdir(), 'orbit-staged-artifacts-'));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  mkdirSync(join(artifactRoot, 'dist'));
  const entries = names('2.163.26').map((name, index) => {
    const staged_relative_path = `dist/${name}`;
    writeFileSync(join(artifactRoot, staged_relative_path), name);
    return {
      required: true,
      role: index === 1 ? 'differential_metadata' : (index === 2 ? 'update_metadata' : 'installer'),
      sha256: `sha256-${index}`,
      sha512: `sha512-${index}`,
      size: name.length,
      source_relative_path: staged_relative_path,
      staged_relative_path,
    };
  });

  const manifest = deriveBuildArtifactManifest({
    project: 'orbit',
    version: '2.163.26',
    targetConfig: { platform: 'win' },
    artifactRoot,
    artifacts: entries,
  });

  assert.deepEqual(manifest.map(item => item.relativePath), names('2.163.26').map(name => `dist/${name}`));
  assert.ok(manifest.every(item => item.path.startsWith(artifactRoot) && existsSync(item.path)));
});

test('macOS staging entries retain absolute paths for the publish selector', (t) => {
  const artifactRoot = mkdtempSync(join(tmpdir(), 'orbit-staged-mac-artifacts-'));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  mkdirSync(join(artifactRoot, 'dist'));
  const staged_relative_path = 'dist/Orbit-2.163.26-arm64.dmg';
  writeFileSync(join(artifactRoot, staged_relative_path), 'dmg');

  const manifest = deriveBuildArtifactManifest({
    project: 'orbit',
    version: '2.163.26',
    targetConfig: { platform: 'mac' },
    artifactRoot,
    artifacts: [{
      required: true,
      role: 'installer',
      sha256: 'sha256',
      sha512: 'sha512',
      size: 3,
      source_relative_path: staged_relative_path,
      staged_relative_path,
    }],
  });

  assert.equal(manifest[0].path, join(artifactRoot, staged_relative_path));
  assert.equal(existsSync(manifest[0].path), true);
  assert.deepEqual(selectMacPublishArtifacts({ version: '2.163.26', artifacts: manifest }), [manifest[0].path]);
});

test('Windows manifest refuses a non-empty staging manifest with no expected artifacts', () => {
  assert.throws(
    () => deriveBuildArtifactManifest({
      project: 'orbit',
      version: '2.163.26',
      targetConfig: { platform: 'win' },
      artifacts: [{ staged_relative_path: 'dist/not-an-orbit-release.txt' }],
    }),
    /No Windows release artifacts matched expected names.*not-an-orbit-release\.txt/i,
  );
});

test('backfill corrects staircase manifests and clears versionless rows', () => {
  const rows = ['2.1.7', '2.1.8', '2.1.9'].map((version, index) => ({ id: index + 1, version, platform: 'win', target: 'win', artifact_manifest: JSON.stringify(['2.1.7', '2.1.8', '2.1.9'].slice(0, index + 1).flatMap(names).map(artifact)) }));
  rows.push({ id: 4, version: null, platform: 'win', target: 'win', artifact_manifest: JSON.stringify([artifact(names('2.1.9')[0])]) });
  const updates = new Map();
  const db = { prepare(sql) { return { all: () => rows, run: (value, id) => updates.set(id, value) }; } };
  backfillArtifactManifests({ db });
  for (const row of rows.slice(0, 3)) assert.deepEqual(JSON.parse(updates.get(row.id) || row.artifact_manifest).map(item => item.relativePath), names(row.version).map(name => `dist/${name}`));
  assert.deepEqual(JSON.parse(updates.get(4)), []);
});

test('retention selects only old verified published builds', () => {
  const rows = Array.from({ length: 6 }, (_, index) => ({ id: index + 1, finished_at: `2026-01-0${index + 1}`, verify_result: 'passed', publish_state: index % 2 ? 'published' : 'draft', artifacts_pruned: 0 }));
  rows.push({ id: 7, finished_at: '2026-01-09', verify_result: 'failed', publish_state: 'published' }, { id: 8, finished_at: '2026-01-10', verify_result: 'passed', publish_state: 'none' });
  const result = selectRetentionBuilds(rows, 2);
  assert.deepEqual(result.retain.map(row => row.id), [6, 5]);
  assert.deepEqual(result.prune.map(row => row.id), [4, 3, 2, 1]);
});

test('deletion refuses every artifact path outside project dist', () => {
  const row = { id: 1, project: 'orbit', version: '2.1.9', platform: 'win', verify_result: 'passed', publish_state: 'published', artifacts_pruned: 0, artifact_manifest: JSON.stringify([{ path: `C:/outside/${names('2.1.9')[0]}`, size: 1 }]) };
  const db = { prepare(sql) { return { all: () => [row], run: () => ({ changes: 1 }) }; } };
  const result = pruneArtifacts({ db, project: 'orbit', projectRoot: 'C:/project', config: { artifactRetention: { keepBuilds: 0 } } });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.refused, [`C:/outside/${names('2.1.9')[0]}`]);
});
