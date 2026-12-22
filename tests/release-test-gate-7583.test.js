// The release gate's contract, in four parts:
//
//   1. it resolves CI's `npm run test:default` file set with POSIX `*.test.js`
//      semantics, then applies release-only exclusions while retaining required
//      launch-timeout coverage; explicit file names keep shells from changing it;
//   2. the existing known-failure baseline is the only pass/fail authority:
//      baselined-only exit 0, one unbaselined failure exits non-zero, and a
//      wedged or unreported batch is never forgiven;
//   3. it refuses to start while Orbit is running from the checkout it will
//      package;
//   4. publish-release refuses an Orbit draft with no passing
//      dist/RELEASE-TESTS-<version>.md, unless that file records the override.
//
// The exit-code cases run a real fixture checkout through the real runner and
// the real Electron test host: a fixture is only evidence if the same code path
// the release uses produced it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { copyFixtureModuleTree } from './helpers/copy-fixture-module-tree.mjs';
import { lookupReleaseTestResult } from '../scripts/lib/release-test-results.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const scratchRoot = join(repoRoot, '.orbit', 'tmp', `release-gate-7583-${process.pid}`);
const isWindows = process.platform === 'win32';

const gatePath = join(repoRoot, 'scripts', 'release-test-gate.mjs');
const publisherPath = join(repoRoot, 'scripts', 'publish-release.mjs');
const packageJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));

const {
  evaluateReleaseGate,
  expandCiTestGlob,
  parseGateArgs,
  parseTestDefaultCommand,
  releaseGateFiles,
  resolveCiTestFiles,
  knownBaselineCount,
  runnerEnvironment,
} = await import('../scripts/release-test-gate.mjs');
const {
  judgeReleaseTestSummary,
  parseReleaseTestSummary,
  releaseTestSummaryName,
  releaseTestSummaryPath,
  renderReleaseTestSummary,
  renderSkippedReleaseTestSummary,
} = await import('../scripts/lib/release-test-summary.mjs');
const { listRunningOrbitProcesses } = await import('../scripts/kill-stale-orbit.mjs');
const { withoutConflictingColorEnvironment } = await import('../scripts/lib/child-process-environment.mjs');

const DIST_FIXTURE_VERSIONS = new Set();

test.after(() => {
  rmSync(scratchRoot, { recursive: true, force: true });
  for (const version of DIST_FIXTURE_VERSIONS) {
    rmSync(releaseTestSummaryPath(repoRoot, version), { force: true });
  }
});

const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms));

test('fixture dependency closure survives repeated transitive additions and cycles', () => {
  const source = join(scratchRoot, 'dependency-source');
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'src', 'entry.js'), "import './first.cjs';\n");
  for (let generation = 1; generation <= 3; generation++) {
    writeFileSync(join(source, 'src', 'first.cjs'), `require('./next-${generation}.cjs');\n`);
    writeFileSync(join(source, 'src', `next-${generation}.cjs`), "require('./leaf.cjs');\n");
    writeFileSync(join(source, 'src', 'leaf.cjs'), "require('./first.cjs'); require('node:fs');\n// require('./not-a-dependency.cjs');\n");
    const destination = join(scratchRoot, `dependency-copy-${generation}`);
    const copied = copyFixtureModuleTree(source, destination, ['src/entry.js']);
    assert.equal(copied.size, 4);
    assert.equal(readFileSync(join(destination, 'src', 'first.cjs'), 'utf8'), `require('./next-${generation}.cjs');\n`);
    assert.ok(existsSync(join(destination, 'src', `next-${generation}.cjs`)));
    assert.ok(existsSync(join(destination, 'src', 'leaf.cjs')));
  }
});

function relativeFromRepo(path) {
  return relative(repoRoot, path).replace(/\\/g, '/');
}

// ── 1. the CI file set ────────────────────────────────────────────────────────

test('the gate uses explicit CI files and retains required launch-timeout entries', () => {
  const { runner, options, globs } = parseTestDefaultCommand(packageJson);
  assert.equal(runner, 'scripts/run-electron-node-test-globs.mjs');
  assert.deepEqual(globs, ['test/*.test.js', 'tests/*.test.js']);
  // --test-force-exit/--test-timeout moved into the runner's own defaults
  // (Prompt #7624a) so package.json's test:default no longer carries them;
  // the runner applies them regardless of what the gate passes through.
  assert.deepEqual(options, []);

  const ciFiles = resolveCiTestFiles(repoRoot, packageJson);
  const gateFiles = releaseGateFiles(ciFiles, {});
  for (const entry of ['launch-timeout-absent', 'launch-timeout-leftover-chain', 'launch-timeout-provisioned-none']) {
    assert.ok(gateFiles.includes(`tests/${entry}.test.js`), `${entry} must remain in the required release gate set`);
  }
  assert.ok(ciFiles.includes('tests/launch-timeout-leftover-chain.test.js'), 'timeout cleanup coverage is a required CI entry');
  for (const entry of ['launch-timeout-absent', 'launch-timeout-provisioned-none',
    'launch-timeout-provisioned-pool-runner', 'launch-timeout-provisioned-pool-bootstrap', 'launch-timeout-burst']) {
    assert.ok(ciFiles.includes(`tests/${entry}.test.js`), `${entry} coverage is a required CI entry`);
  }
  assert.ok(ciFiles.includes('tests/scan-launch-reserved-lane-8370.test.js'), 'reserved launch lane contention coverage is a required CI entry');
  assert.ok(ciFiles.includes('tests/slot-leak-8368.test.js'), 'dependency-pool slot-leak stress coverage is a required CI entry');
  assert.ok(ciFiles.includes('tests/slot-leak-8368-rounds.test.js'), 'dependency-pool slot-leak ten-round stress coverage is a required CI entry');
  // CI's shell expands `*.test.js`; the runner's own Node-side fallback would
  // also take `.test.mjs`, which is why the gate must not hand it a glob.
  const posixExpansion = globs.flatMap(glob => {
    const directory = glob.split('/')[0];
    return readdirSync(join(repoRoot, directory))
      .filter(file => file.endsWith('.test.js'))
      .sort()
      .map(file => `${directory}/${file}`);
  });
  assert.deepEqual(ciFiles, posixExpansion);
  assert.ok(ciFiles.length > 100, `expected CI's set to be well over 100 files, got ${ciFiles.length}`);
  assert.ok(ciFiles.every(file => file.endsWith('.test.js')), 'every entry must be a .test.js file');
  assert.ok(ciFiles.every(file => !file.includes('*')), 'no entry may still be a glob');
  assert.ok(ciFiles.every(file => existsSync(join(repoRoot, file))), 'every entry must exist on disk');
  assert.equal(new Set(ciFiles).size, ciFiles.length, 'the set must not repeat a file');

  assert.throws(() => expandCiTestGlob(repoRoot, 'tests/*.test.mjs'), /Unsupported release test glob/);
  assert.deepEqual(parseGateArgs(['--repo-root', repoRoot]), { repoRoot, recordSkip: false, help: false });
  assert.throws(() => parseGateArgs(['--write-baseline']), /Unknown argument/);
  assert.ok(knownBaselineCount(repoRoot) > 0, 'the tracked baseline must hold known failures');

  // The runner must accept the explicit list as exactly these files: same count,
  // nothing missing, nothing added.
  mkdirSync(scratchRoot, { recursive: true });
  const measurementPath = join(scratchRoot, 'ci-set-parity.json');
  const check = spawnSync(process.execPath, [
    join(repoRoot, 'scripts', 'run-electron-node-test-globs.mjs'),
    '--coverage-check-only',
    `--measurement-out=${relativeFromRepo(measurementPath)}`,
    ...ciFiles,
  ], { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
  const measurement = JSON.parse(readFileSync(measurementPath, 'utf8'));
  assert.equal(measurement.coverage.selectedCount, ciFiles.length);
  assert.deepEqual(measurement.coverage.missingFiles.filter(file => ciFiles.includes(file)), [], 'no CI file may be unselected');
  assert.deepEqual([...measurement.coverage.selectedFiles].sort(), [...ciFiles].sort());
});

// ── 2. the verdict ────────────────────────────────────────────────────────────

function fixtureMeasurement(overrides = {}) {
  return {
    coverage: { selectedCount: 3, onDiskCount: 2011 },
    summary: {
      filesSelected: 3,
      filesOnDisk: 2011,
      batchCount: 1,
      unbaselinedFailureCount: 0,
      wedgedOrCrashedBatchCount: 0,
      totalDurationMs: 123456,
    },
    tests: { passed: 40, failed: 1, baselined: 1 },
    baselinedFailures: [{ file: 'test/known.test.js', name: 'a known failure' }],
    unbaselinedFailures: [],
    problemBatches: [],
    batches: [],
    ...overrides,
  };
}

test('baselined failures alone exit 0; an unbaselined failure exits non-zero', () => {
  const baselinedOnly = evaluateReleaseGate({ measurement: fixtureMeasurement(), runnerExitCode: 0 });
  assert.equal(baselinedOnly.ok, true, baselinedOnly.problems.join('; '));
  assert.equal(baselinedOnly.baselinedFailures.length, 1);
  assert.equal(baselinedOnly.newFailures.length, 0);
  assert.equal(baselinedOnly.files, 3);

  const withNewFailure = evaluateReleaseGate({
    measurement: fixtureMeasurement({
      summary: { filesSelected: 3, batchCount: 1, unbaselinedFailureCount: 1, wedgedOrCrashedBatchCount: 0, totalDurationMs: 1000 },
      unbaselinedFailures: [{ file: 'tests/brand-new.test.js', name: 'a brand new failure' }],
    }),
    runnerExitCode: 1,
  });
  assert.equal(withNewFailure.ok, false);
  assert.deepEqual(withNewFailure.newFailures, [{ file: 'tests/brand-new.test.js', name: 'a brand new failure' }]);
  assert.match(withNewFailure.problems.join(' '), /not in scripts[/\\]test-failure-baseline\.json/);

  // A batch that never reported its results is never forgiven, even with no
  // named failure and a zero exit.
  const wedged = evaluateReleaseGate({
    measurement: fixtureMeasurement({
      summary: { filesSelected: 3, batchCount: 1, unbaselinedFailureCount: 0, wedgedOrCrashedBatchCount: 1, totalDurationMs: 1000 },
      problemBatches: [{ kind: 'BATCH_TIMEOUT', files: ['tests/a.test.js', 'tests/b.test.js'] }],
    }),
    runnerExitCode: 0,
  });
  assert.equal(wedged.ok, false);
  assert.equal(wedged.wedgedBatches.length, 1);

  const noMeasurement = evaluateReleaseGate({ measurement: null, runnerExitCode: 1 });
  assert.equal(noMeasurement.ok, false);
  assert.match(noMeasurement.problems.join(' '), /no readable measurement/);

  const noBatches = evaluateReleaseGate({
    measurement: fixtureMeasurement({ summary: { filesSelected: 3, batchCount: 0, totalDurationMs: 0 } }),
    runnerExitCode: 0,
  });
  assert.equal(noBatches.ok, false);

  // A non-zero runner exit is never a pass, even when the measurement looks clean.
  const unexplainedExit = evaluateReleaseGate({ measurement: fixtureMeasurement(), runnerExitCode: 1 });
  assert.equal(unexplainedExit.ok, false);

  // A batch that reported no results at all is a broken harness, not a clean
  // run: NODE_TEST_CONTEXT inherited from an outer node:test run does exactly
  // this and exits 0 (measured 2026-09-17).
  const silentHarness = evaluateReleaseGate({
    measurement: fixtureMeasurement({ tests: { passed: 0, failed: 0, baselined: 0 }, unbaselinedFailures: [], baselinedFailures: [] }),
    runnerExitCode: 0,
  });
  assert.equal(silentHarness.ok, false);
  assert.match(silentHarness.problems.join(' '), /no test results at all/);
  assert.equal(Object.hasOwn(runnerEnvironment(), 'NODE_TEST_CONTEXT'), false, 'the gate must not hand the test-worker marker to the runner');
});

test('release gate child environment removes inherited FORCE_COLOR and agent run environments do not set it', () => {
  const previousNoColor = process.env.NO_COLOR;
  const previousForceColor = process.env.FORCE_COLOR;
  process.env.NO_COLOR = '1';
  process.env.FORCE_COLOR = '0';
  try {
    const env = runnerEnvironment();
    assert.equal(env.NO_COLOR, '1');
    assert.equal(Object.hasOwn(env, 'FORCE_COLOR'), false);

    const child = spawnSync(process.execPath, ['-e', "process.stdout.write('color environment probe')"], {
      encoding: 'utf8',
      env,
      windowsHide: true,
    });
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
    assert.doesNotMatch(child.stderr, /NO_COLOR.*FORCE_COLOR|FORCE_COLOR.*NO_COLOR/);

    const spawnSource = readFileSync(join(repoRoot, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
    assert.doesNotMatch(spawnSource, /FORCE_COLOR:\s*['"]0['"]/,
      'queued run environments must not set FORCE_COLOR alongside NO_COLOR');

    const runtimeGateSource = readFileSync(join(repoRoot, 'scripts', 'git-probe-runtime-gate.mjs'), 'utf8');
    assert.match(runtimeGateSource, /env:\s*withoutConflictingColorEnvironment\(\)/,
      'the Linked Git runtime gate must use the sanitized child environment');
    const probeEnv = withoutConflictingColorEnvironment({ NO_COLOR: '1', FORCE_COLOR: '0' });
    assert.equal(probeEnv.NO_COLOR, '1');
    assert.equal(Object.hasOwn(probeEnv, 'FORCE_COLOR'), false);
  } finally {
    if (previousNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousNoColor;
    if (previousForceColor === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = previousForceColor;
  }
});

// ── 3. the real thing, end to end, against a fixture checkout ─────────────────

const FIXTURE_TEST_SOURCE = `import assert from 'node:assert/strict';
import test from 'node:test';

test('fixture known failure', () => {
  assert.equal('observed', 'expected');
});

test('fixture pass', () => {
  assert.equal(1, 1);
});
`;

const FIXTURE_SCRIPTS = [
  'run-electron-node-test-globs.mjs',
  'run-electron-node-test.mjs',
  'test-fixture-environment.mjs',
  'dependency-tree-preflight.mjs',
  'test-result-ledger-reporter.mjs',
  'release-test-gate.mjs',
  'kill-stale-orbit.mjs',
];

function linkNodeModules(root) {
  const link = join(root, 'node_modules');
  if (existsSync(link)) return;
  // The tree Node resolves, not <repoRoot>/node_modules: a Claude Code desktop
  // worktree has none of its own and resolves the canonical tree above it (#8015).
  const nodeModules = dirname(dirname(createRequire(import.meta.url).resolve('electron/package.json')));
  symlinkSync(nodeModules, link, isWindows ? 'junction' : 'dir');
}

function createFixture(name, { baseline }) {
  const root = join(scratchRoot, name);
  for (const directory of [join('scripts', 'lib'), join('tests', 'helpers'), 'test', 'src']) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  for (const file of FIXTURE_SCRIPTS) cpSync(join(repoRoot, 'scripts', file), join(root, 'scripts', file));
  copyFixtureModuleTree(repoRoot, root, ['src/managed-child-process.js', 'scripts/release-test-gate.mjs']);
  // This fixture exercises release verdict/baseline handling. The independent
  // real copied-runtime suite tests the probe gate itself; model its exit here.
  writeFileSync(join(root, 'scripts', 'git-probe-runtime-gate.mjs'), 'process.exitCode = 0;\n');
  cpSync(join(repoRoot, 'scripts', 'lib', 'release-test-summary.mjs'), join(root, 'scripts', 'lib', 'release-test-summary.mjs'));
  cpSync(join(repoRoot, 'tests', 'helpers', 'production-queue-guard.mjs'), join(root, 'tests', 'helpers', 'production-queue-guard.mjs'));
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'orbit-release-gate-fixture',
    version: '0.0.0-fixture',
    private: true,
    type: 'module',
    scripts: { 'test:default': packageJson.scripts['test:default'] },
  }, null, 2)}\n`);
  writeFileSync(join(root, 'test', 'fixture-gate.test.js'), FIXTURE_TEST_SOURCE);
  writeFileSync(join(root, 'scripts', 'test-failure-baseline.json'), `${JSON.stringify(baseline, null, 2)}\n`);
  writeFileSync(join(root, 'src', 'index.js'), '// present so the checkout-shaped fixture is honest\n');
  linkNodeModules(root);
  return root;
}

const FIXTURE_BASELINE = {
  _readme: 'Fixture baseline for tests/release-test-gate-7583.test.js.',
  failures: { 'test/fixture-gate.test.js': ['fixture known failure'] },
  total: 1,
};

test('release refuses a failed required probe runtime check before the baseline comparator', () => {
  const root = createFixture('probe-runtime-failure', { baseline: FIXTURE_BASELINE });
  writeFileSync(join(root, 'scripts', 'git-probe-runtime-gate.mjs'), 'process.exitCode = 1;\n');
  const result = runFixtureGate(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /linked Git probe runtime check failed/);
  assert.equal(existsSync(join(root, 'dist', 'RELEASE-TESTS-0.0.0-fixture.md')), false);
});

function runFixtureGate(root, args = [], env = {}) {
  const fixtureEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('ORBIT_RELEASE_')),
  );
  return spawnSync(process.execPath, [join(root, 'scripts', 'release-test-gate.mjs'), '--repo-root', root, ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...fixtureEnv, ...env },
  });
}

test('the gate exits 0 on baselined-only failures and non-zero on an unbaselined one', async () => {
  const root = createFixture('baseline-fixture', { baseline: FIXTURE_BASELINE });
  const git = args => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(['init', '--initial-branch=master']);
  git(['add', 'package.json', 'scripts', 'src', 'test']);
  const tree = git(['write-tree']);
  const commit = git(['-c', 'user.name=Gate fixture', '-c', 'user.email=gate@example.invalid', 'commit-tree', tree, '-m', 'gate source']);
  git(['update-ref', 'refs/heads/master', commit]);

  const parentSourceCommit = process.env.ORBIT_RELEASE_TEST_SOURCE_COMMIT;
  let passing;
  try {
    process.env.ORBIT_RELEASE_TEST_SOURCE_COMMIT = 'x';
    passing = runFixtureGate(root);
  } finally {
    if (parentSourceCommit === undefined) delete process.env.ORBIT_RELEASE_TEST_SOURCE_COMMIT;
    else process.env.ORBIT_RELEASE_TEST_SOURCE_COMMIT = parentSourceCommit;
  }
  assert.equal(passing.status, 0, `expected the fixture gate to pass\n${passing.stdout}\n${passing.stderr}`);
  assert.match(passing.stdout, /Result: PASS/);
  const summaryPath = join(root, 'dist', 'RELEASE-TESTS-0.0.0-fixture.md');
  const passingSummary = readFileSync(summaryPath, 'utf8');
  assert.match(passingSummary, /^Result: PASS$/m);
  assert.match(passingSummary, /^Files: 1$/m);
  assert.match(passingSummary, /^Baselined failures: 1$/m);
  assert.match(passingSummary, /^New failures: 0$/m);
  assert.match(passingSummary, /fixture known failure/);
  const parsed = parseReleaseTestSummary(passingSummary);
  assert.equal(parsed.result, 'PASS');
  assert.equal(parsed.files, 1);
  assert.equal(parsed.baselinedFailures, 1);
  assert.equal(parsed.newFailures, 0);
  assert.equal(parsed.version, '0.0.0-fixture');
  assert.ok(parsed.duration.length > 0, 'the summary must record a duration');
  assert.ok(parsed.platform.includes(process.platform), 'the summary must record the platform that produced it');
  assert.ok(parsed.runtime.length > 0, 'the summary must record the runtime that produced it');
  const savedPass = lookupReleaseTestResult(join(root, '.git'), [commit]);
  assert.equal(savedPass.ok, true);
  assert.equal(savedPass.passed, parsed.passed);
  assert.equal(savedPass.failed, parsed.failed);

  // Same fixture, same failure — but no longer baselined. This is the only
  // difference the gate is allowed to react to.
  writeFileSync(join(root, 'scripts', 'test-failure-baseline.json'), `${JSON.stringify({ _readme: 'empty fixture baseline', failures: {}, total: 0 }, null, 2)}\n`);
  const failing = runFixtureGate(root);
  assert.equal(failing.status, 1, `expected the fixture gate to fail\n${failing.stdout}\n${failing.stderr}`);
  assert.match(failing.stdout, /Result: FAIL/);
  const failingSummary = readFileSync(summaryPath, 'utf8');
  assert.match(failingSummary, /^Result: FAIL$/m);
  assert.match(failingSummary, /^New failures: 1$/m);
  assert.match(failingSummary, /test\/fixture-gate\.test\.js — fixture known failure/);
  const failingParsed = parseReleaseTestSummary(failingSummary);
  assert.equal(failingParsed.result, 'FAIL');
  assert.equal(failingParsed.newFailures, 1);
  assert.equal(failingParsed.baselinedFailures, 0);
  const savedFailure = lookupReleaseTestResult(join(root, '.git'), [commit]);
  assert.equal(savedFailure.ok, false);
  assert.equal(savedFailure.newFailures[0].name, 'fixture known failure');
  // Attribution may forgive a subset at the same revision, but that is not
  // evidence that the full release gate passed.
  writeFileSync(join(root, 'scripts/test-failure-baseline.json'), JSON.stringify(FIXTURE_BASELINE));
  const subset = runFixtureGate(root, ['--file', 'test/fixture-gate.test.js']);
  assert.equal(subset.status, 0, subset.stdout + subset.stderr);
  assert.equal(lookupReleaseTestResult(join(root, '.git'), [commit]).ok, false);
});

test('an inherited test-worker marker cannot turn a release run into a silent pass', () => {
  const root = createFixture('node-test-context-fixture', { baseline: FIXTURE_BASELINE });
  const run = runFixtureGate(root, [], { NODE_TEST_CONTEXT: 'child-v8' });
  assert.equal(run.status, 0, `expected the fixture gate to pass\n${run.stdout}\n${run.stderr}`);
  const parsed = parseReleaseTestSummary(readFileSync(join(root, 'dist', 'RELEASE-TESTS-0.0.0-fixture.md'), 'utf8'));
  assert.equal(parsed.result, 'PASS');
  assert.ok(parsed.passed > 0, 'the fixture tests must actually have run despite the inherited marker');
  assert.equal(parsed.failed, 1, 'the baselined failure must still have been observed');
  assert.equal(parsed.baselinedFailures, 1);
});

test('the override is recorded as "tests skipped" and is what the publisher accepts', () => {
  const root = createFixture('skip-fixture', { baseline: FIXTURE_BASELINE });
  const summaryPath = join(root, 'dist', 'RELEASE-TESTS-0.0.0-fixture.md');

  const unrecorded = runFixtureGate(root, ['--record-skip']);
  assert.equal(unrecorded.status, 1, 'the skip must refuse without ORBIT_SKIP_RELEASE_TESTS=1');
  assert.match(unrecorded.stderr, /requires ORBIT_SKIP_RELEASE_TESTS=1/);
  assert.equal(existsSync(summaryPath), false, 'a refused skip must not write evidence');

  const recorded = runFixtureGate(root, ['--record-skip'], { ORBIT_SKIP_RELEASE_TESTS: '1' });
  assert.equal(recorded.status, 0, `${recorded.stdout}\n${recorded.stderr}`);
  const body = readFileSync(summaryPath, 'utf8');
  assert.match(body, /^Result: SKIPPED$/m);
  assert.match(body, /tests skipped/);
  assert.match(body, /ORBIT_SKIP_RELEASE_TESTS=1/);
  assert.doesNotMatch(body, /^Result: PASS$/m);

  const verdict = judgeReleaseTestSummary({ root, version: '0.0.0-fixture' });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.override, true, 'the publisher must see the skip as a recorded override, not a pass');
  assert.match(verdict.message, /tests skipped/);
});

// ── 4. refusing while Orbit runs ──────────────────────────────────────────────

function findNodeBinary() {
  if (process.env.ORBIT_TEST_NODE_BIN && existsSync(process.env.ORBIT_TEST_NODE_BIN)) return process.env.ORBIT_TEST_NODE_BIN;
  const probe = spawnSync(isWindows ? 'where' : 'which', ['node'], { encoding: 'utf8', windowsHide: true });
  if (probe.status !== 0) return '';
  const candidates = String(probe.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return candidates.find(candidate => existsSync(candidate)) || '';
}

test('the Orbit-running check matches this checkout and ignores other Electron apps', () => {
  const root = join(scratchRoot, 'orbit-ownership-fixture');
  const mine = 'C:\\orbit worktrees\\slot-2';
  const candidates = [
    { Pid: 101, Name: 'electron.exe', Cmd: `${mine.toLowerCase()}\\node_modules\\electron\\dist\\electron.exe --app-path=${mine.toLowerCase()}` },
    { Pid: 102, Name: 'node.exe', Cmd: `"c:\\program files\\nodejs\\node.exe" ${mine.toLowerCase()}\\src\\index.js start` },
    { Pid: 103, Name: 'electron.exe', Cmd: '"c:\\program files\\microsoft vs code\\code.exe" --user-data-dir=c:\\users\\x\\appdata' },
    { Pid: 104, Name: 'node.exe', Cmd: '"c:\\program files\\nodejs\\node.exe" c:\\other-project\\src\\index.js' },
  ];
  const found = listRunningOrbitProcesses({ projectRoot: mine, candidates, myPid: 900, myParent: 899 });
  assert.equal(found.enumerated, true);
  assert.deepEqual(found.processes.map(entry => entry.Pid).sort(), [101, 102]);

  const foreignOnly = listRunningOrbitProcesses({ projectRoot: mine, candidates: [candidates[2], candidates[3]], myPid: 900, myParent: 899 });
  assert.deepEqual(foreignOnly.processes, []);
  assert.equal(root.length > 0, true);
});

test('the gate refuses to start while Orbit is running from the checkout it packages', async (t) => {
  const nodeBinary = findNodeBinary();
  if (!nodeBinary) {
    t.diagnostic('no standalone node binary on PATH, so a decoy Orbit process cannot be spawned');
    return;
  }
  const root = createFixture('orbit-running-fixture', { baseline: FIXTURE_BASELINE });
  const decoy = spawn(nodeBinary, ['-e', 'setTimeout(() => {}, 60000)', join(root, 'src', 'index.js')], {
    cwd: root,
    stdio: 'ignore',
    windowsHide: true,
  });
  decoy.unref();
  try {
    let visible = false;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const snapshot = listRunningOrbitProcesses({ projectRoot: root });
      if (snapshot.enumerated && snapshot.processes.some(entry => entry.Pid === decoy.pid)) {
        visible = true;
        break;
      }
      await sleep(400);
    }
    if (!visible) {
      t.diagnostic('the decoy process never appeared in the process table; the refusal was not exercised live');
      return;
    }

    const refused = spawnSync(nodeBinary, [gatePath, '--repo-root', root], { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(refused.status, 1, `${refused.stdout}\n${refused.stderr}`);
    assert.match(`${refused.stdout}${refused.stderr}`, /refused to start: Orbit is running from this checkout/);
    assert.match(`${refused.stdout}${refused.stderr}`, new RegExp(String(decoy.pid)));
    assert.equal(existsSync(join(root, 'dist', 'RELEASE-TESTS-0.0.0-fixture.md')), false, 'a refused gate must not leave evidence');
  } finally {
    try { decoy.kill('SIGKILL'); } catch { /* already gone */ }
  }
});

// ── 5. the summary format and the publisher's verdict ─────────────────────────

test('the summary records files, passed, baselined, new failures and duration', () => {
  const rendered = renderReleaseTestSummary({
    version: '9.9.9',
    generatedAt: '2026-09-16T00:00:00.000Z',
    result: 'FAIL',
    files: 190,
    filesOnDisk: 2011,
    passed: 4213,
    failed: 166,
    baselinedFailures: [{ file: 'test/known.test.js', name: 'known failure' }],
    newFailures: [{ file: 'tests/new.test.js', name: 'new failure' }],
    wedgedOrCrashedBatches: 0,
    durationMs: 432000,
    command: 'node scripts/run-electron-node-test-globs.mjs --test-force-exit test/*.test.js',
    knownBaselineFailures: 165,
  });
  const parsed = parseReleaseTestSummary(rendered);
  assert.equal(parsed.result, 'FAIL');
  assert.equal(parsed.files, 190);
  assert.equal(parsed.passed, 4213);
  assert.equal(parsed.failed, 166);
  assert.equal(parsed.baselinedFailures, 1);
  assert.equal(parsed.newFailures, 1);
  assert.equal(parsed.version, '9.9.9');
  assert.equal(parsed.duration, '7m 12s');
  assert.match(rendered, /tests\/new\.test\.js — new failure/);
  assert.equal(releaseTestSummaryName('9.9.9'), 'RELEASE-TESTS-9.9.9.md');
  assert.throws(() => renderReleaseTestSummary({ version: '9.9.9', result: 'MAYBE' }), /needs a result from/);

  const skipped = renderSkippedReleaseTestSummary({ version: '9.9.9', reason: 'fixture', confirmedBy: 'operator@host' });
  assert.equal(parseReleaseTestSummary(skipped).result, 'SKIPPED');
  assert.match(skipped, /tests skipped/);
  assert.equal(parseReleaseTestSummary('no result line here').result, 'UNKNOWN');
});

test('the publisher fails closed on missing, failing, mismatched and unknown evidence', () => {
  const root = join(scratchRoot, 'publish-verdict-fixture');
  mkdirSync(join(root, 'dist'), { recursive: true });
  const write = body => writeFileSync(join(root, 'dist', 'RELEASE-TESTS-1.2.3.md'), body);

  assert.equal(judgeReleaseTestSummary({ root, version: '1.2.3' }).reason, 'missing');

  write(renderReleaseTestSummary({ version: '1.2.3', result: 'PASS', files: 190, passed: 10, failed: 1, baselinedFailures: [{ file: 'a.test.js', name: 'known' }] }));
  assert.equal(judgeReleaseTestSummary({ root, version: '1.2.3' }).ok, true);
  assert.equal(judgeReleaseTestSummary({ root, version: '1.2.3' }).override, false);

  write(renderReleaseTestSummary({ version: '1.2.3', result: 'FAIL', files: 190, newFailures: [{ file: 'tests/new.test.js', name: 'new' }] }));
  const failed = judgeReleaseTestSummary({ root, version: '1.2.3' });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'failed');

  write(renderReleaseTestSummary({ version: '9.9.9', result: 'PASS', files: 190 }));
  const mismatched = judgeReleaseTestSummary({ root, version: '1.2.3' });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.reason, 'version-mismatch');

  write('# Orbit release tests — 1.2.3\n\nResult: probably fine\n\n## New failures\n\n- none\n');
  const unknown = judgeReleaseTestSummary({ root, version: '1.2.3' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'unknown-result');
  assert.match(unknown.message, /expected PASS or SKIPPED/);

  write(renderSkippedReleaseTestSummary({ version: '1.2.3' }));
  const skipped = judgeReleaseTestSummary({ root, version: '1.2.3' });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.override, true);

  write('Result: PASS\nVersion: 1.2.3\nNew failures: 3\n');
  assert.equal(judgeReleaseTestSummary({ root, version: '1.2.3' }).reason, 'failures-recorded');

  assert.equal(judgeReleaseTestSummary({ root, version: '' }).reason, 'no-version');
});

// ── 6. publish-release, through its own CLI ───────────────────────────────────

const fakeBin = join(scratchRoot, 'fake-bin');
const fakeGh = join(fakeBin, 'fake-gh.mjs');
mkdirSync(fakeBin, { recursive: true });
writeFileSync(fakeGh, `
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('gh fake\\n'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') process.exit(0);
if (args[0] === 'release' && args[1] === 'view') { process.stderr.write('release not found\\n'); process.exit(1); }
process.stderr.write('unsupported fake gh command: ' + args.join(' ') + '\\n');
process.exit(1);
`, 'utf8');

function runPublisher(args) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [publisherPath, ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ORBIT_CONFIG_DIR: join(scratchRoot, 'orbit-config'),
        ORBIT_GH_BIN: process.execPath,
        ORBIT_GH_ARGS_JSON: JSON.stringify([fakeGh]),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', code => resolveRun({ code, output }));
  });
}

test('publish-release refuses an Orbit draft with no passing release-test summary', async () => {
  const version = `0.0.${process.pid}`;
  DIST_FIXTURE_VERSIONS.add(version);
  const summaryPath = releaseTestSummaryPath(repoRoot, version);
  const artifact = join(scratchRoot, 'publish-artifact.exe');
  writeFileSync(artifact, 'artifact');
  const args = [
    '--raw-artifacts',
    '--repo', 'Badmrpotatohead/orbit-releases',
    '--tag', `v${version}`,
    '--title', 'Release test gate fixture',
    '--file', artifact,
    '--dry-run',
  ];

  const missing = await runPublisher(args);
  assert.equal(missing.code, 1, missing.output);
  assert.match(missing.output, /RELEASE-TESTS-.*\.md is missing/);
  assert.match(missing.output, /no release-test evidence exists/);
  assert.doesNotMatch(missing.output, /DRY RUN/);

  mkdirSync(join(repoRoot, 'dist'), { recursive: true });
  writeFileSync(summaryPath, renderReleaseTestSummary({
    version,
    result: 'FAIL',
    files: 190,
    failed: 1,
    newFailures: [{ file: 'tests/brand-new.test.js', name: 'brand new failure' }],
  }));
  const failed = await runPublisher(args);
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.output, /did not pass the release tests/);
  assert.doesNotMatch(failed.output, /DRY RUN/);

  writeFileSync(summaryPath, renderReleaseTestSummary({
    version,
    result: 'PASS',
    files: 190,
    passed: 4000,
    failed: 165,
    baselinedFailures: [{ file: 'test/known.test.js', name: 'known failure' }],
  }));
  const passing = await runPublisher(args);
  assert.equal(passing.code, 0, passing.output);
  assert.match(passing.output, /DRY RUN/);
  assert.match(passing.output, /release tests: dist\/RELEASE-TESTS-/);

  writeFileSync(summaryPath, renderSkippedReleaseTestSummary({ version, reason: 'fixture' }));
  const overridden = await runPublisher(args);
  assert.equal(overridden.code, 0, overridden.output);
  assert.match(overridden.output, /tests skipped for /);
  assert.match(overridden.output, /WITHOUT a passing release-test run/);

  rmSync(summaryPath, { force: true });
  DIST_FIXTURE_VERSIONS.delete(version);
});

// ── 7. the build scripts run the gate, and only the gate, before packaging ────

test('both release build scripts run the gate before they package', () => {
  const installer = readFileSync(join(repoRoot, 'build-installer.cmd'), 'utf8');
  const macRelease = readFileSync(join(repoRoot, 'scripts', 'build-mac-release.sh'), 'utf8');
  const releaseTestsCmd = readFileSync(join(repoRoot, 'scripts', 'release-tests.cmd'), 'utf8');
  const releaseTestsSh = readFileSync(join(repoRoot, 'scripts', 'release-tests.sh'), 'utf8');
  const publisher = readFileSync(publisherPath, 'utf8');
  const ci = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');

  assert.equal(packageJson.scripts['test:release-gate'], 'node scripts/release-test-gate.mjs');
  assert.equal(ci.includes('workflow_dispatch:'), true, 'CI must stay manually dispatched');
  assert.doesNotMatch(ci, /^\s{2}(push|pull_request|schedule):/m, 'no automatic CI trigger may be re-added');
  assert.equal(ci.includes('npm run test:release-gate'), false, 'the release gate must not be wired into Actions');

  const gateCall = installer.indexOf('release-tests.cmd');
  const buildCall = installer.indexOf('call npm run build');
  assert.ok(gateCall > 0 && buildCall > gateCall, 'the installer must run the gate before npm run build');
  assert.match(installer, /if errorlevel 1 \([\s\S]*exit \/b 1/, 'the installer must stop on a failed gate');
  assert.ok(macRelease.indexOf('release-tests.sh') > 0 && macRelease.indexOf('release-tests.sh') < macRelease.indexOf("npm run dist:mac"), 'the mac release must run the gate before the build');
  assert.match(macRelease, /RELEASE TESTS FAILED - packaging stopped/);

  for (const source of [releaseTestsCmd, releaseTestsSh]) {
    assert.match(source, /ORBIT_SKIP_RELEASE_TESTS/);
    assert.match(source, /SKIP TESTS/, 'the override must need a typed confirmation');
    assert.match(source, /--record-skip/, 'the override must be recorded');
    assert.match(source, /release-test-gate\.mjs/);
  }

  const guardCall = publisher.indexOf('assertReleaseTestEvidence(options)');
  assert.ok(guardCall > 0, 'publish-release must check the release-test evidence');
  assert.ok(publisher.indexOf('coordinatedDraft = ensureDraftRelease(options);') > guardCall, 'the evidence check must run before any draft is created');
});

// The Dispatch lanes are what actually build releases, and both of them must
// reach the publisher's evidence check. Before this, the win lane ran
// `npm run dist:win` (no gate at all, so 10 broken tests went unnoticed) and
// the mac lane wrote its summary inside a throwaway release worktree the
// publisher never sees — every Dispatch publish since #7583 failed with
// "dist/RELEASE-TESTS-<version>.md is missing".
test('both Dispatch lanes run the gate and stage its summary for the publisher', () => {
  const release = JSON.parse(readFileSync(join(repoRoot, 'orbit-release.json'), 'utf8'));
  const publisher = readFileSync(publisherPath, 'utf8');

  assert.match(String(release.platforms.win.buildCommand), /release-tests|release:win/, 'the Dispatch Windows lane must run the gate, not bare dist:win');
  assert.match(String(packageJson.scripts['release:win'] || ''), /release-tests\.cmd/, 'release:win must call the gate script');
  // Packaging must go through dist:win so npm runs predist:win (asset staging);
  // release-build-command-staging.test.js checks the full expanded chain.
  assert.match(String(packageJson.scripts['release:win'] || ''), /npm run dist:win/, 'release:win must package through dist:win');

  // validateArtifacts (src/modules/release-config.js) accepts plain strings
  // only; an object entry fails config validation and takes the whole Dispatch
  // panel down with "orbit-release.json could not be used".
  for (const target of ['win', 'mac']) {
    const artifacts = release.platforms[target].artifacts || [];
    assert.equal(artifacts.every(artifact => typeof artifact === 'string' && artifact.trim()), true, `${target} artifacts must all be non-empty strings`);
    assert.equal(artifacts.includes('dist/RELEASE-TESTS-*.md'), true, `${target} must stage its release-test summary with the build artifacts`);
  }

  assert.match(publisher, /evidenceRoot: stagedEvidenceRoot\(row, version\)/, 'a build-scoped publish must locate the staged summary');
  assert.match(publisher, /judgeReleaseTestSummary\(\{ root: options\.evidenceRoot \|\| root/, 'the evidence check must prefer the staged summary');
  // normalizeOptions rebuilds the options object field by field, so a field it
  // forgets is silently lost: 2.163.55 staged its summary and still refused to
  // publish because evidenceRoot never reached the check.
  assert.match(publisher, /evidenceRoot: base\.evidenceRoot \|\| null/, 'normalizeOptions must carry evidenceRoot through to the check');
});

// ── 8. the override flow in the real entry scripts ────────────────────────────

function makeFakeNodeBin(name, { exitCode, logPath, extension }) {
  const bin = join(scratchRoot, name);
  mkdirSync(bin, { recursive: true });
  if (extension === '.cmd') {
    writeFileSync(join(bin, 'node.cmd'), `@echo off\r\n>> "${logPath}" echo %*\r\nexit /b ${exitCode}\r\n`);
  } else {
    writeFileSync(join(bin, 'node'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${logPath}"\nexit ${exitCode}\n`, { mode: 0o755 });
  }
  return bin;
}

function runWindowsEntryPoint(bin, { input, skipOverride }) {
  // The entry point keeps the gate's full output in a file. Send these probe
  // runs to the scratch dir so they neither litter nor collide with the
  // operator's real build logs — the release gate itself runs this test, so an
  // outer gate run may hold its own log open while this one starts.
  const env = { ...process.env, PATH: `${bin};${process.env.PATH}`, ORBIT_RELEASE_TESTS_LOG_DIR: scratchRoot };
  if (skipOverride) env.ORBIT_SKIP_RELEASE_TESTS = '1';
  else delete env.ORBIT_SKIP_RELEASE_TESTS;
  return spawnSync('cmd.exe', ['/d', '/c', join('scripts', 'release-tests.cmd')], {
    cwd: repoRoot,
    input,
    encoding: 'utf8',
    windowsHide: true,
    env,
  });
}

test('the Windows override needs the typed confirmation and runs the gate otherwise', { skip: !isWindows && 'cmd.exe is Windows-only' }, async (t) => {
  const logPath = join(scratchRoot, 'cmd-node-argv.log');
  mkdirSync(scratchRoot, { recursive: true });
  rmSync(logPath, { force: true });

  const okBin = makeFakeNodeBin('fake-node-ok', { exitCode: 0, logPath, extension: '.cmd' });
  const failBin = makeFakeNodeBin('fake-node-fail', { exitCode: 1, logPath, extension: '.cmd' });

  const normal = runWindowsEntryPoint(okBin, { input: '' });
  assert.equal(normal.status, 0, `${normal.stdout}\n${normal.stderr}`);
  assert.match(normal.stdout, /Release tests passed/);
  assert.match(readFileSync(logPath, 'utf8'), /release-test-gate\.mjs/);
  assert.doesNotMatch(readFileSync(logPath, 'utf8'), /--record-skip/);

  rmSync(logPath, { force: true });
  const failing = runWindowsEntryPoint(failBin, { input: '' });
  assert.equal(failing.status, 1, `${failing.stdout}\n${failing.stderr}`);
  assert.match(failing.stdout, /RELEASE TESTS FAILED - packaging stopped/);
  assert.match(failing.stdout, /ORBIT_SKIP_RELEASE_TESTS=1/);

  rmSync(logPath, { force: true });
  const wrongConfirmation = runWindowsEntryPoint(okBin, { input: 'yes\r\n', skipOverride: true });
  assert.equal(wrongConfirmation.status, 1, `${wrongConfirmation.stdout}\n${wrongConfirmation.stderr}`);
  assert.match(wrongConfirmation.stdout, /Confirmation did not match/);
  assert.equal(existsSync(logPath), false, 'an unconfirmed override must not call the gate at all');

  const confirmed = runWindowsEntryPoint(okBin, { input: 'SKIP TESTS\r\n', skipOverride: true });
  assert.equal(confirmed.status, 0, `${confirmed.stdout}\n${confirmed.stderr}`);
  assert.match(confirmed.stdout, /RELEASE TESTS SKIPPED - EMERGENCY OVERRIDE/);
  assert.match(confirmed.stdout, /tests skipped/);
  assert.match(readFileSync(logPath, 'utf8'), /--record-skip/);

  rmSync(logPath, { force: true });
  const noInput = runWindowsEntryPoint(okBin, { input: '', skipOverride: true });
  assert.equal(noInput.status, 1, `${noInput.stdout}\n${noInput.stderr}`);
  assert.match(noInput.stdout, /Confirmation did not match/);
  assert.equal(existsSync(logPath), false, 'a blank confirmation must not call the gate');
  t.diagnostic(`cmd entry point exercised: ${normal.status}/${failing.status}/${wrongConfirmation.status}/${confirmed.status}/${noInput.status}`);
});

function findPosixBash() {
  const candidates = isWindows
    ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']
    : ['/bin/bash', '/usr/bin/bash', 'bash'];
  return candidates.find(candidate => existsSync(candidate) || (candidate === 'bash' && spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0)) || '';
}

test('the macOS override needs the typed confirmation and runs the gate otherwise', async (t) => {
  const bash = findPosixBash();
  if (!bash) {
    t.diagnostic('no bash on this machine; the release-tests.sh flow was not exercised');
    return;
  }
  const logPath = join(scratchRoot, 'sh-node-argv.log').replace(/\\/g, '/');
  const okBin = makeFakeNodeBin('fake-node-sh-ok', { exitCode: 0, logPath, extension: '' });
  rmSync(logPath, { force: true });

  const run = (input, skipOverride) => {
    const env = { ...process.env, PATH: `${okBin}:${process.env.PATH}` };
    if (skipOverride) env.ORBIT_SKIP_RELEASE_TESTS = '1';
    else delete env.ORBIT_SKIP_RELEASE_TESTS;
    return spawnSync(bash, [join(repoRoot, 'scripts', 'release-tests.sh')], {
      cwd: repoRoot,
      input,
      encoding: 'utf8',
      env,
    });
  };

  const normal = run('', false);
  assert.equal(normal.status, 0, `${normal.stdout}\n${normal.stderr}`);
  assert.match(normal.stdout, /Release tests passed/);
  assert.match(readFileSync(logPath, 'utf8'), /release-test-gate\.mjs/);

  rmSync(logPath, { force: true });
  const wrong = run('yes\n', true);
  assert.equal(wrong.status, 1, `${wrong.stdout}\n${wrong.stderr}`);
  assert.match(wrong.stderr, /Confirmation did not match/);
  assert.equal(existsSync(logPath), false, 'an unconfirmed override must not call the gate at all');

  const confirmed = run('SKIP TESTS\n', true);
  assert.equal(confirmed.status, 0, `${confirmed.stdout}\n${confirmed.stderr}`);
  assert.match(confirmed.stdout, /RELEASE TESTS SKIPPED - EMERGENCY OVERRIDE/);
  assert.match(confirmed.stdout, /tests skipped/);
  assert.match(readFileSync(logPath, 'utf8'), /--record-skip/);
  t.diagnostic(`sh entry point exercised via ${bash}: ${normal.status}/${wrong.status}/${confirmed.status}`);
});
