import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import test from 'node:test';

const repoRoot = resolve(import.meta.dirname, '..');
const testRoot = join(repoRoot, '.orbit', 'tmp', `publish-build-id-7503-${process.pid}`);
const orbitConfigDir = join(testRoot, 'orbit-config');
const fakeBin = join(testRoot, 'fake-bin');
mkdirSync(orbitConfigDir, { recursive: true });
mkdirSync(fakeBin, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitConfigDir;

const publisher = resolve(repoRoot, 'scripts', 'publish-release.mjs');
const fakeGh = join(fakeBin, 'fake-gh.mjs');
writeFileSync(fakeGh, `
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('gh fake\\n'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') process.exit(0);
if (args[0] === 'release' && args[1] === 'view') {
  process.stderr.write('release not found\\n');
  process.exit(1);
}
process.stderr.write('unsupported fake gh command: ' + args.join(' ') + '\\n');
process.exit(1);
`, 'utf8');

const queue = await import('../src/queue.js');
await queue.initQueue();

test.after(() => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch {}
});

function runPublisher(args) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [publisher, ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ORBIT_CONFIG_DIR: orbitConfigDir,
        ORBIT_GH_BIN: process.execPath,
        ORBIT_GH_ARGS_JSON: JSON.stringify([fakeGh]),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('close', code => resolveRun({ code, output }));
  });
}

function insertBuild({ id, version, artifacts, verify = 'passed', finishedAt }) {
  const manifest = artifacts.map(rel => {
    const path = join(testRoot, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, `artifact-${id}-${rel}`, 'utf8');
    return { path, relativePath: rel, size: 1, sha512: 'fake' };
  });
  queue.getDb().prepare(`
    INSERT INTO builds
      (id, project, version, platform, target, node, started_at, finished_at, status,
      artifact_manifest, verify_result, verify_output, release_notes_path, publish_state, publish_url, log_path)
    VALUES
      (@id, @project, @version, 'win', 'win', 'test-node', @started_at, @finished_at, @status,
       @artifact_manifest, @verify_result, NULL, NULL, 'none', NULL, NULL)
  `).run({
    id,
    project: 'cli-build-id-7503',
    version,
    started_at: '2026-01-01T00:00:00.000Z',
    finished_at: finishedAt,
    status: verify === 'passed' ? 'succeeded' : (verify === 'failed' ? 'failed-verify' : 'failed'),
    artifact_manifest: JSON.stringify(manifest),
    verify_result: verify,
  });
  queue.getDb().prepare(`UPDATE builds
    SET version_record_state = 'recorded', version_commit = 'fixture-version-commit'
    WHERE id = ?`).run(id);
}

test('CLI source requires --build-id and no longer has a latest-verified fallback', () => {
  const source = readFileSync(publisher, 'utf8');
  const runner = readFileSync(join(repoRoot, 'src', 'modules', 'publish-runner.js'), 'utf8');
  const fastlane = readFileSync(join(repoRoot, 'tools', 'fastlane', 'server.mjs'), 'utf8');
  const installer = readFileSync(join(repoRoot, 'build-installer.cmd'), 'utf8');
  assert.match(source, /--build-id/);
  assert.match(source, /--raw-artifacts/);
  assert.doesNotMatch(source, /function latestVerifiedBuild/);
  assert.doesNotMatch(source, /function resolveFromHistoryFallback/);
  assert.doesNotMatch(source, /function resolveZeroFlagOptions/);
  assert.doesNotMatch(source, /ORDER BY finished_at DESC, started_at DESC, id DESC/);
  assert.match(runner, /'--build-id', String\(buildId\)/);
  assert.match(fastlane, /Missing --build-id/);
  assert.match(installer, /--build-id/);
});

test('zero-flag and --dry-run publish fail closed without --build-id', async () => {
  const none = await runPublisher([]);
  assert.equal(none.code, 1, none.output);
  assert.match(none.output, /Missing --build-id/);
  assert.match(none.output, /no longer uses the latest verified build/);
  assert.match(none.output, /--build-id 12345/);

  const dry = await runPublisher(['--dry-run']);
  assert.equal(dry.code, 1, dry.output);
  assert.match(dry.output, /Missing --build-id/);
});

test('explicit --file without --build-id is not a Dispatch publish', async () => {
  const artifact = join(testRoot, 'sneaky.exe');
  writeFileSync(artifact, 'nope');
  const result = await runPublisher([
    '--repo', 'owner/releases',
    '--tag', 'v9.9.9',
    '--title', 'Sneaky',
    '--file', artifact,
    '--dry-run',
  ]);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /Missing --build-id/);
  assert.match(result.output, /--file\/--files does not publish a Dispatch release/);
  assert.match(result.output, /--raw-artifacts/);
  assert.doesNotMatch(result.output, /DRY RUN/);
});

test('--raw-artifacts is the named unscoped GitHub transport contract', async () => {
  const artifact = join(testRoot, 'raw.exe');
  writeFileSync(artifact, 'raw');
  const result = await runPublisher([
    '--raw-artifacts',
    '--repo', 'owner/releases',
    '--tag', 'v0.0.1',
    '--title', 'Raw',
    '--file', artifact,
    '--dry-run',
  ]);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /raw-artifacts/);
  assert.match(result.output, /raw\.exe/);
  assert.match(result.output, /DRY RUN/);
});

test('--build-id publishes that exact build, not a newer verified row', async () => {
  insertBuild({
    id: 7503001,
    version: '1.0.1',
    artifacts: ['dist/old-build.txt'],
    finishedAt: '2026-01-01T00:00:00.000Z',
  });
  insertBuild({
    id: 7503002,
    version: '9.9.9',
    artifacts: ['dist/latest-verified.txt'],
    finishedAt: '2026-09-01T00:00:00.000Z',
  });

  const result = await runPublisher([
    '--build-id', '7503001',
    '--repo', 'owner/releases',
    '--dry-run',
  ]);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /exact build-id 7503001/);
  assert.match(result.output, /old-build\.txt/);
  assert.match(result.output, /v1\.0\.1/);
  assert.doesNotMatch(result.output, /latest-verified\.txt/);
  assert.doesNotMatch(result.output, /9\.9\.9/);
});

test('unknown --build-id fails closed', async () => {
  const result = await runPublisher(['--build-id', '7503999', '--repo', 'owner/releases', '--dry-run']);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /Build 7503999 was not found/);
  assert.match(result.output, /exact Dispatch build id/);
});

test('--file cannot attach extras onto a build-scoped publish', async () => {
  const extra = join(testRoot, 'extra.exe');
  writeFileSync(extra, 'extra');
  const result = await runPublisher([
    '--build-id', '7503001',
    '--repo', 'owner/releases',
    '--file', extra,
    '--dry-run',
  ]);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /--file is not a substitute for --build-id/);
  assert.match(result.output, /extra\.exe/);
});
