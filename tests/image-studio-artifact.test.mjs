import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import extractZip from 'extract-zip';
import {
  MAX_STAGED_BYTES,
  ORBIT_ROOT,
  bundleRelevantDirtyPaths,
  isExcludedRelativePath,
  parsePorcelainPaths,
} from '../scripts/image-studio-artifact-lib.mjs';
import {
  planPlatformPrune,
  resolveTarget,
  stagePrunedTree,
} from '../scripts/image-studio-platform-prune.mjs';
import { npmCliPath } from '../scripts/npm-cli-path.mjs';

const producer = join(ORBIT_ROOT, 'scripts', 'bundle-image-studio.mjs');
const consumer = join(ORBIT_ROOT, 'scripts', 'consume-image-studio-artifact.mjs');
const verifier = join(ORBIT_ROOT, 'scripts', 'verify-image-studio-build-input.mjs');

function run(script, env) {
  const childEnv = { ...process.env, ...env, NO_COLOR: '1' };
  delete childEnv.FORCE_COLOR;
  return spawnSync(process.execPath, [script, '--no-pull'], {
    cwd: ORBIT_ROOT,
    env: childEnv,
    encoding: 'utf8',
  });
}

function runNpmScript(name, env) {
  const childEnv = { ...process.env, ...env, NO_COLOR: '1' };
  delete childEnv.FORCE_COLOR;
  return spawnSync(process.execPath, [npmCliPath(), 'run', name], {
    cwd: ORBIT_ROOT,
    env: childEnv,
    encoding: 'utf8',
  });
}

function filesUnder(root, prefix = '') {
  const found = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...filesUnder(root, rel));
    else found.push(rel);
  }
  return found;
}

test('Image Studio artifacts are program-only, verified, and fail closed', async t => {
  const scratchRoot = join(ORBIT_ROOT, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const fixture = mkdtempSync(join(scratchRoot, 'image-studio-artifact-test-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));

  const source = join(fixture, 'source');
  const artifactDir = join(fixture, 'artifacts');
  const manifestPath = join(fixture, 'image-studio-artifact.json');
  const destination = join(fixture, 'staged');
  mkdirSync(join(source, 'assets', 'ui'), { recursive: true });
  mkdirSync(join(source, 'assets', 'images', 'panoramas', 'old experiments'), { recursive: true });
  mkdirSync(join(source, 'node_modules', 'dev-only'), { recursive: true });
  mkdirSync(join(source, 'results'), { recursive: true });
  mkdirSync(join(source, 'tools'), { recursive: true });
  mkdirSync(join(source, 'context'), { recursive: true });
  mkdirSync(join(source, 'scripts', 'qa'), { recursive: true });
  mkdirSync(join(source, 'test'), { recursive: true });
  writeFileSync(join(source, 'package.json'), '{"name":"image-studio-fixture","version":"1.0.0"}\n');
  writeFileSync(join(source, 'server.js'), "export const stylesheet = './assets/ui/theme.css';\n");
  writeFileSync(join(source, 'assets', 'ui', 'theme.css'), "body { background-image: url('../images/logo.png'); }\n");
  writeFileSync(join(source, 'assets', 'images', 'logo.png'), Buffer.from([1, 2, 3, 4]));
  writeFileSync(join(source, 'assets', 'images', 'panoramas', 'old experiments', 'unused.hdr'), Buffer.alloc(1024, 7));
  writeFileSync(join(source, 'node_modules', 'dev-only', 'index.js'), 'excluded\n');
  writeFileSync(join(source, 'results', 'render.png'), 'excluded\n');
  writeFileSync(join(source, 'tools', 'dev.js'), 'excluded\n');
  writeFileSync(join(source, 'context', 'notes.md'), 'excluded\n');
  writeFileSync(join(source, 'scripts', 'qa', 'probe.js'), 'excluded\n');
  writeFileSync(join(source, 'test', 'panorama-fixture.test.js'), "const fixture = 'assets/images/panoramas/old experiments/unused.hdr';\n");
  writeFileSync(join(source, 'COMPLETION_LOG.md'), 'excluded\n');
  writeFileSync(join(source, '.gitignore'), 'ignored-runtime/\n');
  mkdirSync(join(source, 'ignored-runtime'), { recursive: true });
  writeFileSync(join(source, 'ignored-runtime', 'generated.bin'), 'excluded\n');
  execFileSync('git', ['init'], { cwd: source, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'artifact-test@orbit.invalid'], { cwd: source });
  execFileSync('git', ['config', 'user.name', 'Orbit Artifact Test'], { cwd: source });
  execFileSync('git', ['add', '.'], { cwd: source });
  execFileSync('git', ['commit', '-m', 'fixture'], { cwd: source, stdio: 'ignore' });

  const producerResult = run(producer, {
    ORBIT_IMAGE_STUDIO_SOURCE: source,
    ORBIT_IMAGE_STUDIO_DESTINATION: destination,
    ORBIT_IMAGE_STUDIO_ARTIFACT_DIR: artifactDir,
    ORBIT_IMAGE_STUDIO_MANIFEST: manifestPath,
    ORBIT_IMAGE_STUDIO_NO_PULL: '1',
  });
  assert.equal(producerResult.status, 0, `${producerResult.stdout}\n${producerResult.stderr}`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const archive = join(artifactDir, manifest.assetName);
  assert.ok(existsSync(archive));
  assert.ok(manifest.stagedBytes < MAX_STAGED_BYTES);
  assert.equal(manifest.assetSelection.method, 'runtime-literal-reference-closure-v1');
  assert.deepEqual(manifest.assetSelection.selected, [
    'assets/images/logo.png',
    'assets/ui/theme.css',
  ]);

  const unpacked = join(fixture, 'unpacked');
  mkdirSync(unpacked);
  await extractZip(archive, { dir: unpacked });
  const archivedFiles = filesUnder(unpacked);
  assert.ok(archivedFiles.includes('server.js'));
  assert.ok(archivedFiles.includes('assets/ui/theme.css'));
  assert.ok(archivedFiles.includes('assets/images/logo.png'));
  for (const excluded of ['node_modules', 'results', 'tools', 'context', 'COMPLETION_LOG']) {
    assert.equal(archivedFiles.some(path => path.includes(excluded)), false, `archive contains ${excluded}`);
  }
  assert.equal(archivedFiles.some(path => path.includes('unused.hdr')), false);

  const consumeResult = run(consumer, {
    ORBIT_IMAGE_STUDIO_MANIFEST: manifestPath,
    ORBIT_IMAGE_STUDIO_ARTIFACT: archive,
    ORBIT_IMAGE_STUDIO_DESTINATION: destination,
    ORBIT_IMAGE_STUDIO_ARTIFACT_CACHE: join(fixture, 'cache'),
    ORBIT_IMAGE_STUDIO_SKIP_INSTALL: '1',
    ORBIT_IMAGE_STUDIO_TEST_MODE: '1',
  });
  assert.equal(consumeResult.status, 0, `${consumeResult.stdout}\n${consumeResult.stderr}`);
  assert.ok(existsSync(join(destination, '.orbit-image-studio-artifact.json')));

  const verifyResult = run(verifier, {
    ORBIT_IMAGE_STUDIO_MANIFEST: manifestPath,
    ORBIT_IMAGE_STUDIO_DESTINATION: destination,
  });
  assert.equal(verifyResult.status, 0, `${verifyResult.stdout}\n${verifyResult.stderr}`);

  // Exercise the hook electron-builder actually loads from a clean pack destination.
  // Merely verifying the downloaded tree does not create the extraResources input.
  // The same hook also stages PerfWidget's sampler (#8548); a fixture pin and
  // cached fixture binary stand in for the private release asset.
  const samplerBinary = Buffer.from('fixture sampler');
  const samplerPin = { asset: 'fixture.zip', format: 'zip', binary: 'perfwidget-sampler-fixture', sha256: 'unused',
    binarySha256: createHash('sha256').update(samplerBinary).digest('hex') };
  const samplerCache = join(fixture, 'sampler-cache');
  for (const target of ['win32-x64', 'darwin-arm64']) {
    mkdirSync(join(samplerCache, target), { recursive: true });
    writeFileSync(join(samplerCache, target, samplerPin.binary), samplerBinary);
  }
  for (const [platform, arch] of [['win32', 1], ['darwin', 3]]) {
    const packDestination = join(fixture, `pack-${platform}`);
    const samplerPack = join(fixture, `sampler-pack-${platform}`);
    const result = spawnSync(process.execPath, ['--input-type=commonjs', '-e',
      `require('./scripts/before-pack.cjs').default({electronPlatformName:${JSON.stringify(platform)},arch:${arch},appOutDir:${JSON.stringify(join(fixture, platform))}}).catch(e=>{console.error(e);process.exitCode=1;})`,
    ], {
      cwd: ORBIT_ROOT,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_IMAGE_STUDIO_MANIFEST: manifestPath,
        ORBIT_IMAGE_STUDIO_DESTINATION: destination, ORBIT_IMAGE_STUDIO_PACK_DESTINATION: packDestination,
        ORBIT_PERFWIDGET_SAMPLER_TEST_MODE: '1', ORBIT_PERFWIDGET_SAMPLER_TEST_PIN: JSON.stringify(samplerPin),
        ORBIT_PERFWIDGET_SAMPLER_CACHE: samplerCache, ORBIT_PERFWIDGET_SAMPLER_PACK_DESTINATION: samplerPack },
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.deepEqual(readdirSync(samplerPack), [samplerPin.binary]);
    assert.equal(readFileSync(join(packDestination, 'server.js'), 'utf8'), readFileSync(join(destination, 'server.js'), 'utf8'));
    assert.ok(existsSync(join(packDestination, 'assets', 'images', 'logo.png')));
  }

  const missingArtifact = join(fixture, 'deleted-artifact.zip');
  const missingResult = run(consumer, {
    ORBIT_IMAGE_STUDIO_MANIFEST: manifestPath,
    ORBIT_IMAGE_STUDIO_ARTIFACT: missingArtifact,
    ORBIT_IMAGE_STUDIO_DESTINATION: destination,
    ORBIT_IMAGE_STUDIO_SKIP_INSTALL: '1',
    ORBIT_IMAGE_STUDIO_TEST_MODE: '1',
  });
  assert.notEqual(missingResult.status, 0);
  assert.match(missingResult.stderr, /Image Studio artifact is missing/);
  assert.match(missingResult.stderr, new RegExp(manifest.assetName));

  const missingBuildResult = runNpmScript('dist:mac', {
    ORBIT_IMAGE_STUDIO_MANIFEST: manifestPath,
    ORBIT_IMAGE_STUDIO_ARTIFACT: missingArtifact,
    ORBIT_IMAGE_STUDIO_DESTINATION: destination,
    ORBIT_IMAGE_STUDIO_SKIP_INSTALL: '1',
    ORBIT_IMAGE_STUDIO_TEST_MODE: '1',
  });
  assert.notEqual(missingBuildResult.status, 0);
  assert.match(`${missingBuildResult.stdout}\n${missingBuildResult.stderr}`, /Image Studio artifact is missing/);
  assert.doesNotMatch(`${missingBuildResult.stdout}\n${missingBuildResult.stderr}`, /electron-builder --mac|packaging\s+platform=/);

  const corruptManifestPath = join(fixture, 'corrupt-manifest.json');
  writeFileSync(corruptManifestPath, `${JSON.stringify({ ...manifest, sha256: '0'.repeat(64) }, null, 2)}\n`);
  const corruptResult = run(consumer, {
    ORBIT_IMAGE_STUDIO_MANIFEST: corruptManifestPath,
    ORBIT_IMAGE_STUDIO_ARTIFACT: archive,
    ORBIT_IMAGE_STUDIO_DESTINATION: destination,
    ORBIT_IMAGE_STUDIO_SKIP_INSTALL: '1',
    ORBIT_IMAGE_STUDIO_TEST_MODE: '1',
  });
  assert.notEqual(corruptResult.status, 0);
  assert.match(corruptResult.stderr, /checksum mismatch/);

  const corruptBuildResult = runNpmScript('dist:mac', {
    ORBIT_IMAGE_STUDIO_MANIFEST: corruptManifestPath,
    ORBIT_IMAGE_STUDIO_ARTIFACT: archive,
    ORBIT_IMAGE_STUDIO_DESTINATION: destination,
    ORBIT_IMAGE_STUDIO_SKIP_INSTALL: '1',
    ORBIT_IMAGE_STUDIO_TEST_MODE: '1',
  });
  assert.notEqual(corruptBuildResult.status, 0);
  assert.match(`${corruptBuildResult.stdout}\n${corruptBuildResult.stderr}`, /checksum mismatch/);
  assert.doesNotMatch(`${corruptBuildResult.stdout}\n${corruptBuildResult.stderr}`, /electron-builder --mac|packaging\s+platform=/);

  const hazardResult = run(producer, {
    ORBIT_IMAGE_STUDIO_SOURCE: destination,
    ORBIT_IMAGE_STUDIO_DESTINATION: destination,
    ORBIT_IMAGE_STUDIO_ARTIFACT_DIR: artifactDir,
    ORBIT_IMAGE_STUDIO_MANIFEST: manifestPath,
    ORBIT_IMAGE_STUDIO_NO_PULL: '1',
  });
  assert.notEqual(hazardResult.status, 0);
  assert.match(hazardResult.stderr, /source resolves inside its build destination/);

  const nestedHazardResult = run(producer, {
    ORBIT_IMAGE_STUDIO_SOURCE: join(destination, 'nested-source'),
    ORBIT_IMAGE_STUDIO_DESTINATION: destination,
    ORBIT_IMAGE_STUDIO_ARTIFACT_DIR: artifactDir,
    ORBIT_IMAGE_STUDIO_MANIFEST: manifestPath,
    ORBIT_IMAGE_STUDIO_NO_PULL: '1',
  });
  assert.notEqual(nestedHazardResult.status, 0);
  assert.match(nestedHazardResult.stderr, /source resolves inside its build destination/);

  const partialDestination = join(fixture, 'empty-build-input');
  const gateResult = run(verifier, {
    ORBIT_IMAGE_STUDIO_MANIFEST: manifestPath,
    ORBIT_IMAGE_STUDIO_DESTINATION: partialDestination,
  });
  assert.notEqual(gateResult.status, 0);
  assert.match(gateResult.stderr, /Image Studio build input is missing/);
  assert.match(gateResult.stderr, new RegExp(manifest.assetName));
});

test('cleanliness gate measures the bundled set, not the whole tree', () => {
  const root = join(ORBIT_ROOT, '.orbit', 'tmp', 'fake-image-studio');

  // Verbatim `git status --porcelain` from the PC's Image Studio checkout on
  // 2026-08-14. Every entry is already excluded from the artifact, so none of
  // them can change its content — the gate refusing here blocked the Mac build
  // for nothing. `results` is an excluded top-level dir; the completion log is
  // the per-node variant of an excluded name.
  const excludedOnly = [
    ' M COMPLETION_LOG.ChrisPC.archive.md',
    '?? results/density-764/project/modules-791/',
    '?? results/density-764/project/modules-806/',
    '?? results/density-764/project/modules-816/',
    '?? results/density-764/project/scripts/aabb_probe_799.gd.uid',
    '?? results/density-764/project/scripts/capture_799.gd.uid',
    '?? results/density-764/project/scripts/capture_806.gd.uid',
    '?? results/density-764/project/scripts/capture_816.gd.uid',
  ].join('\n');
  assert.equal(parsePorcelainPaths(excludedOnly).length, 8);
  assert.deepEqual(bundleRelevantDirtyPaths(root, excludedOnly), []);

  // A dirty path that DOES enter the artifact must still block — the gate's
  // commit-addressing rationale is correct, it was only measuring the wrong set.
  assert.deepEqual(
    bundleRelevantDirtyPaths(root, ' M server/pipeline.js\n?? renderer/new-panel.js'),
    ['server/pipeline.js', 'renderer/new-panel.js'],
  );
  // Renames are dirty on both sides.
  assert.deepEqual(
    bundleRelevantDirtyPaths(root, 'R  server/a.js -> server/b.js'),
    ['server/a.js', 'server/b.js'],
  );
  // Paths with spaces arrive C-quoted.
  assert.deepEqual(bundleRelevantDirtyPaths(root, ' M "server/my file.js"'), ['server/my file.js']);

  // The per-node completion-log family, which no exact-name list can enumerate.
  for (const name of [
    'COMPLETION_LOG.md',
    'COMPLETION_LOG.archive.md',
    'COMPLETION_LOG.ChrisPC.md',
    'COMPLETION_LOG.ChrisPC.archive.md',
    'COMPLETION_LOG.Chriss-Mac-mini-local-d0f31fb3.md',
  ]) {
    assert.equal(isExcludedRelativePath(root, name), true, `${name} should be excluded`);
  }
  // ...without swallowing real files that merely share the prefix.
  for (const name of ['COMPLETION_LOG_HELPER.md', 'server/completion-log.js']) {
    assert.equal(isExcludedRelativePath(root, name), false, `${name} must not be excluded`);
  }
});

test('platform prune keys off the build target and only drops proven-foreign binaries', async t => {
  const scratchRoot = join(ORBIT_ROOT, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const fixture = mkdtempSync(join(scratchRoot, 'image-studio-prune-test-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));

  const write = (rel, size = 1024) => {
    const full = join(fixture, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, Buffer.alloc(size));
  };
  const nm = 'node_modules';

  // onnxruntime-node: every platform x arch vendored in one tarball.
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const arch of ['arm64', 'x64']) {
      write(`${nm}/onnxruntime-node/bin/napi-v3/${platform}/${arch}/binding.node`);
    }
  }
  // webgpu: platform encoded in the file name, plus a Windows-only shader compiler.
  for (const name of ['darwin-universal.dawn.node', 'linux-x64.dawn.node', 'win32-x64.dawn.node']) {
    write(`${nm}/webgpu/dist/${name}`);
  }
  write(`${nm}/webgpu/dist/d3dcompiler_47.dll`);
  // sharp's vendor dir: one platform only, because npm already resolved it.
  write(`${nm}/sharp/vendor/8.14.5/darwin-arm64v8/lib/libvips-cpp.42.dylib`);
  // A package that ships no darwin build at all.
  write(`${nm}/linux-only/prebuilds/linux-x64/binding.node`);
  write(`${nm}/linux-only/prebuilds/win32-x64/binding.node`);
  // JavaScript whose names merely look platform-shaped.
  write(`${nm}/ui-kit/lib/mac-layout.js`);
  write(`${nm}/ui-kit/lib/win-layout.js`);

  const planFor = (platform, arch) => {
    const plan = planPlatformPrune(fixture, { platform, arch });
    return { plan, dropped: new Set(plan.drops.map(drop => drop.rel)) };
  };

  await t.test('a darwin/arm64 build keeps exactly its own binaries', () => {
    const { plan, dropped } = planFor('darwin', 'arm64');

    assert.ok(dropped.has(`${nm}/onnxruntime-node/bin/napi-v3/win32`));
    assert.ok(dropped.has(`${nm}/onnxruntime-node/bin/napi-v3/linux`));
    assert.ok(dropped.has(`${nm}/onnxruntime-node/bin/napi-v3/darwin/x64`));
    assert.ok(!dropped.has(`${nm}/onnxruntime-node/bin/napi-v3/darwin/arm64`));

    assert.ok(dropped.has(`${nm}/webgpu/dist/linux-x64.dawn.node`));
    assert.ok(dropped.has(`${nm}/webgpu/dist/win32-x64.dawn.node`));
    assert.ok(dropped.has(`${nm}/webgpu/dist/d3dcompiler_47.dll`));
    // `universal` matches every arch; dropping it would leave webgpu with no binary.
    assert.ok(!dropped.has(`${nm}/webgpu/dist/darwin-universal.dawn.node`));

    // Six: three onnxruntime directories, two dawn binaries, one shader compiler. The
    // linux-only package below contributes nothing — it has no darwin build to fall back to.
    assert.equal(plan.drops.length, 6);
  });

  await t.test('a lone platform directory is the host resolution, not foreign weight', () => {
    // sharp's vendor/ has one child on every machine. Without the two-sibling rule
    // this reads as "a darwin dir on a win32 build" and strips the only libvips there is.
    for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64'], ['linux', 'x64']]) {
      const { dropped } = planFor(platform, arch);
      assert.ok(
        ![...dropped].some(rel => rel.startsWith(`${nm}/sharp/vendor`)),
        `${platform}/${arch} must not prune sharp's single vendored platform`,
      );
    }
  });

  await t.test('a sibling set with no match for the target is kept and recorded', () => {
    const { plan, dropped } = planFor('darwin', 'arm64');
    assert.ok(!dropped.has(`${nm}/linux-only/prebuilds/linux-x64`));
    assert.ok(!dropped.has(`${nm}/linux-only/prebuilds/win32-x64`));
    assert.ok(
      plan.misses.some(miss => miss.startsWith(`${nm}/linux-only/prebuilds`)),
      'a package that ships no build for the target must surface as a recorded miss',
    );
  });

  await t.test('platform-shaped JavaScript is not a platform binary', () => {
    const { dropped } = planFor('darwin', 'arm64');
    assert.ok(!dropped.has(`${nm}/ui-kit/lib/win-layout.js`));
    assert.ok(!dropped.has(`${nm}/ui-kit/lib/mac-layout.js`));
  });

  await t.test('the target, not the host, decides — including Windows-only extensions', () => {
    const { dropped } = planFor('win32', 'x64');
    assert.ok(dropped.has(`${nm}/onnxruntime-node/bin/napi-v3/darwin`));
    assert.ok(dropped.has(`${nm}/onnxruntime-node/bin/napi-v3/linux`));
    assert.ok(!dropped.has(`${nm}/onnxruntime-node/bin/napi-v3/win32/x64`));
    assert.ok(dropped.has(`${nm}/onnxruntime-node/bin/napi-v3/win32/arm64`));
    assert.ok(!dropped.has(`${nm}/webgpu/dist/win32-x64.dawn.node`));
    // The .dll rule is one-way: it must never fire on the platform that loads them.
    assert.ok(!dropped.has(`${nm}/webgpu/dist/d3dcompiler_47.dll`));
  });

  await t.test('electron-builder Arch ordinals resolve to the arch they name', () => {
    assert.deepEqual(
      resolveTarget({ electronPlatformName: 'darwin', archName: 'arm64' }),
      { platform: 'darwin', arch: 'arm64' },
    );
    assert.deepEqual(
      resolveTarget({ electronPlatformName: 'win32', archName: 'ia32' }),
      { platform: 'win32', arch: 'ia32' },
    );
    assert.throws(() => resolveTarget({ electronPlatformName: 'solaris', archName: 'x64' }), /Unknown electron platform/);
    assert.throws(() => resolveTarget({ electronPlatformName: 'darwin', archName: 'sparc' }), /Unknown build arch/);
  });

  await t.test('the staged mirror is the source minus exactly the planned drops', () => {
    // A sibling, exactly as resources/image-studio-pack is a sibling of resources/image-studio.
    const packed = `${fixture}-packed`;
    t.after(() => rmSync(packed, { recursive: true, force: true }));
    const { plan } = planFor('darwin', 'arm64');
    stagePrunedTree(fixture, packed, plan);
    const expected = filesUnder(fixture)
      .filter(rel => !plan.drops.some(drop => rel === drop.rel || rel.startsWith(`${drop.rel}/`)));
    assert.deepEqual(filesUnder(packed).sort(), expected.sort());
  });

  await t.test('a destination inside the source is refused, not walked into', () => {
    const { plan } = planFor('darwin', 'arm64');
    assert.throws(() => stagePrunedTree(fixture, join(fixture, 'packed'), plan), /inside its source/);
  });
});
