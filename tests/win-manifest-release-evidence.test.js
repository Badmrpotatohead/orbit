// The Windows build manifest must keep the release gate's summary.
//
// deriveBuildArtifactManifest narrows Orbit's Windows manifest to a fixed list
// of names. 683874d7c made the win lane stage dist/RELEASE-TESTS-<v>.md, but
// the list only named the installer, its blockmap and latest.yml, so the
// summary was dropped from the manifest. The publisher finds its evidence
// through the manifest (stagedEvidenceRoot), so 2.163.58 built, signed, staged
// the summary on disk, and still failed its draft with "RELEASE-TESTS-2.163.58.md
// is missing".

import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveBuildArtifactManifest } from '../src/modules/artifact-retention.js';
import { selectPublishArtifacts } from '../src/modules/publish-runner.js';

const root = 'C:/stage/282f84d1';
const entry = name => ({ path: `${root}/dist/${name}`, relativePath: `dist/${name}`, staged_relative_path: `dist/${name}`, size: 1 });
const installerSet = v => [`Orbit-by-Sivants-Setup-${v}.exe`, `Orbit-by-Sivants-Setup-${v}.exe.blockmap`, 'latest.yml'];

test('Windows manifest keeps this version\'s release-test summary and drops stale ones', () => {
  const staged = [
    ...installerSet('2.163.58'),
    'RELEASE-TESTS-2.163.58.md',
    'RELEASE-TESTS-2.163.57.md',
    'wake-receiver.exe',
  ].map(entry);
  const names = deriveBuildArtifactManifest({ project: 'orbit', version: '2.163.58', targetConfig: { platform: 'win' }, artifacts: staged })
    .map(item => item.relativePath);
  assert.ok(names.includes('dist/RELEASE-TESTS-2.163.58.md'), `summary missing from manifest: ${names.join(', ')}`);
  assert.ok(!names.includes('dist/RELEASE-TESTS-2.163.57.md'), 'a stale version\'s summary must not ride along');
  assert.ok(!names.includes('dist/wake-receiver.exe'), 'unlisted build outputs stay out of the manifest');
});

test('the summary is evidence, not an upload asset', () => {
  const manifest = deriveBuildArtifactManifest({
    project: 'orbit', version: '2.163.58', targetConfig: { platform: 'win' },
    artifacts: [...installerSet('2.163.58'), 'RELEASE-TESTS-2.163.58.md'].map(entry),
  });
  const uploads = selectPublishArtifacts({ version: '2.163.58', artifacts: manifest, projectRoot: root })
    .map(file => String(file).split(/[\\/]/).pop());
  assert.deepEqual(uploads.sort(), installerSet('2.163.58').sort());
});

test('a Windows manifest without a summary is still accepted', () => {
  const names = deriveBuildArtifactManifest({ project: 'orbit', version: '2.163.58', targetConfig: { platform: 'win' }, artifacts: installerSet('2.163.58').map(entry) })
    .map(item => item.relativePath);
  assert.deepEqual(names, installerSet('2.163.58').map(n => `dist/${n}`));
});
