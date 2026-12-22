#!/usr/bin/env node
// Release test gate — the CI test set, run locally against the exact version
// about to be packaged.
//
// WHY THIS EXISTS. GitHub Actions stopped running automatically on 2026-09-13
// (cost), so the only automatic check left is the local suite — and the local
// suite is not the CI suite. `npm run test:default` runs
// `test/*.test.js tests/*.test.js`:
//
//   * in CI's POSIX shell those globs expand to `.test.js` files only — 190 of
//     them today;
//   * on Windows cmd.exe nothing expands them, so the runner's own Node-side
//     expansion takes over and adds every `.test.js` AND `.test.mjs` file —
//     2011 files today.
//
// The known-failure baseline in scripts/test-failure-baseline.json was recorded
// against CI's set, so on Windows the extra 1821 files are unbaselined by
// construction and the two sets are not interchangeable. This gate therefore
// resolves CI's set ITSELF (POSIX `*.test.js` semantics), passes the resulting
// file names explicitly so no shell can change them, and hands them to the same
// runner with the same options `test:default` uses — inheriting the existing
// baseline logic rather than reimplementing it.
//
// It also refuses to start while Orbit is running from this checkout: the
// release build packages this working tree, and the tests must not race a live
// instance for the same files, ports, and database.
import { spawnSync } from '../src/managed-child-process.js';
import { withoutConflictingColorEnvironment } from './lib/child-process-environment.mjs';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { recordReleaseTestResult } from './lib/release-test-results.mjs';
import { listRunningOrbitProcesses } from './kill-stale-orbit.mjs';
import {
  releaseTestSummaryName,
  releaseTestSummaryPath,
  renderReleaseTestSummary,
  renderSkippedReleaseTestSummary,
} from './lib/release-test-summary.mjs';

const moduleRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const FAILURE_BASELINE_RELATIVE = join('scripts', 'test-failure-baseline.json');

/**
 * Read the command CI's `test:default` runs, so this gate follows it instead of
 * duplicating it. Returns the runner script, its options, and its globs.
 */
export function parseTestDefaultCommand(packageJson) {
  const script = packageJson?.scripts?.['test:default'];
  if (typeof script !== 'string' || !script.trim()) {
    throw new Error('package.json has no `test:default` script, so the release gate cannot learn the CI test set.');
  }
  const tokens = script.split(/\s+/).filter(Boolean);
  const runnerIndex = tokens.findIndex(token => token.endsWith('run-electron-node-test-globs.mjs'));
  if (runnerIndex < 0) {
    throw new Error(`\`test:default\` does not run scripts/run-electron-node-test-globs.mjs: ${script}`);
  }
  const rest = tokens.slice(runnerIndex + 1);
  const options = rest.filter(token => token.startsWith('-'));
  const globs = rest.filter(token => !token.startsWith('-'));
  if (globs.length === 0) {
    throw new Error(`\`test:default\` names no test globs: ${script}`);
  }
  return { runner: tokens[runnerIndex], options, globs };
}

/**
 * Expand one `<dir>/*.test.js` glob the way CI's shell does.
 *
 * POSIX shells match exactly `.test.js`; the runner's Node-side fallback also
 * accepts `.test.mjs`, which is why this is not delegated to it.
 */
export function expandCiTestGlob(repoRoot, glob) {
  const match = String(glob).match(/^([^/*\\]+)\/\*\.test\.js$/);
  if (!match) {
    throw new Error(`Unsupported release test glob ${JSON.stringify(glob)}; expected <dir>/*.test.js.`);
  }
  const directory = join(repoRoot, match[1]);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter(file => file.endsWith('.test.js'))
    .sort()
    .map(file => `${match[1]}/${file}`);
}

/** Exactly the file set CI's `npm run test:default` runs, in the runner's order. */
export function resolveCiTestFiles(repoRoot, packageJson) {
  const { globs } = parseTestDefaultCommand(packageJson);
  const files = [...new Set(globs.flatMap(glob => expandCiTestGlob(repoRoot, glob)))];
  if (files.length === 0) {
    throw new Error(`The CI test set resolved to zero files under ${repoRoot} for globs: ${globs.join(', ')}`);
  }
  return files;
}

/**
 * Stress files kept out of the installer gate. These drive real Git worktrees
 * and launch/slot timeouts for minutes, so they stay in CI's test:default set
 * and run on demand with `npm run test:stress`. The three launch-timeout files
 * that already use the runner's serial slow-file lane are deliberately not
 * listed here. ORBIT_RELEASE_INCLUDE_STRESS=1 puts the remaining files back
 * into a release run.
 */
export const RELEASE_GATE_STRESS_FILES = Object.freeze([
  'tests/launch-timeout-provisioned-pool-bootstrap.test.js',
  'tests/launch-timeout-provisioned-pool-runner.test.js',
  'tests/repository-snapshot-4990.test.js',
  'tests/slot-leak-8368-rounds.test.js',
  'tests/slot-leak-8368.test.js',
]);

/** The CI set minus the stress files, unless the operator asked for them. */
export function releaseGateFiles(ciFiles, env = process.env) {
  if (env.ORBIT_RELEASE_INCLUDE_STRESS === '1') return [...ciFiles];
  const stress = new Set(RELEASE_GATE_STRESS_FILES);
  return ciFiles.filter(file => !stress.has(file));
}

export function describeReleaseGateBlockers(blockers = []) {
  return blockers
    .map(blocker => `  pid ${blocker.Pid} ${String(blocker.Cmd || blocker.Exe || blocker.Name || '').trim()}`.trimEnd());
}

/**
 * Decide the gate's verdict from what the runner actually reported.
 *
 * Non-zero only for unbaselined failures, wedged/timed-out batches, and a run
 * that produced no usable measurement. Baselined failures alone are a pass.
 */
export function evaluateReleaseGate({ measurement, runnerExitCode } = {}) {
  const problems = [];
  const newFailures = [];
  const wedgedBatches = [];
  let files = 0;
  let filesOnDisk = 0;
  let passed = 0;
  let failed = 0;
  let baselinedFailures = [];
  let durationMs = 0;

  if (!measurement || typeof measurement !== 'object') {
    problems.push('the test runner wrote no readable measurement, so which tests ran cannot be established');
  } else {
    files = Number(measurement.summary?.filesSelected ?? measurement.coverage?.selectedCount ?? 0);
    filesOnDisk = Number(measurement.summary?.filesOnDisk ?? measurement.coverage?.onDiskCount ?? 0);
    durationMs = Number(measurement.summary?.totalDurationMs ?? 0);
    passed = Number(measurement.tests?.passed ?? 0);
    failed = Number(measurement.tests?.failed ?? 0);
    baselinedFailures = Array.isArray(measurement.baselinedFailures) ? measurement.baselinedFailures : [];
    for (const entry of Array.isArray(measurement.unbaselinedFailures) ? measurement.unbaselinedFailures : []) {
      newFailures.push({ file: String(entry?.file ?? 'unknown'), name: String(entry?.name ?? 'unknown') });
    }
    for (const batch of Array.isArray(measurement.problemBatches) ? measurement.problemBatches : []) {
      wedgedBatches.push(batch);
    }
    if (files === 0) problems.push('the runner selected zero test files');
    if (Number(measurement.summary?.batchCount ?? 0) === 0 && files > 0) {
      problems.push('the runner reported no completed batches, so no test results exist');
    }
    // Measured 2026-09-17: a node:test run that inherits NODE_TEST_CONTEXT (the
    // marker node's own test runner sets for its workers) executes no tests at
    // all and exits 0. A batch that reported nothing is a broken harness, never
    // a pass, so this is refused rather than counted as zero failures.
    if (files > 0 && Number(measurement.summary?.batchCount ?? 0) > 0 && passed + failed === 0) {
      problems.push('the run reported no test results at all, which means the harness did not execute the suite');
    }
  }

  if (newFailures.length > 0) {
    problems.push(`${newFailures.length} failure(s) are not in ${FAILURE_BASELINE_RELATIVE}`);
  }
  if (wedgedBatches.length > 0) {
    problems.push(`${wedgedBatches.length} batch(es) wedged, timed out, or failed without reporting a result`);
  }
  if (Number(runnerExitCode) !== 0) {
    problems.push(`the test runner exited ${runnerExitCode}`);
  }
  return {
    ok: problems.length === 0,
    problems,
    newFailures,
    wedgedBatches,
    files,
    filesOnDisk,
    passed,
    failed,
    baselinedFailures,
    durationMs,
  };
}

export function knownBaselineCount(repoRoot) {
  try {
    const parsed = JSON.parse(readFileSync(join(repoRoot, FAILURE_BASELINE_RELATIVE), 'utf8'));
    return Object.values(parsed?.failures ?? {}).reduce((sum, names) => sum + (Array.isArray(names) ? names.length : 0), 0);
  } catch {
    return 0;
  }
}

/**
 * What this run's evidence was produced on.
 *
 * A baseline banked on one runtime and replayed on another reads as new
 * failures, so the record has to say which runtime wrote it.
 */
export function describeRunEnvironment(repoRoot) {
  let electron = '';
  try {
    electron = String(JSON.parse(readFileSync(join(repoRoot, 'node_modules', 'electron', 'package.json'), 'utf8')).version || '');
  } catch {
    electron = '';
  }
  return {
    platform: `${process.platform} ${process.arch}`,
    runtime: electron
      ? `electron ${electron} via scripts/run-electron-node-test.mjs (gate process: node ${process.versions.node})`
      : `node ${process.versions.node}; no electron binary resolved under node_modules`,
  };
}

function readPackageJson(repoRoot) {
  return JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
}

function safeResolveFileCount(repoRoot, packageJson) {
  try {
    return resolveCiTestFiles(repoRoot, packageJson).length;
  } catch {
    return 0;
  }
}

/**
 * The environment a release run hands to the test runner.
 *
 * NODE_TEST_CONTEXT is removed deliberately: it is the marker node's own test
 * runner sets for its worker processes, and an inherited one makes a nested
 * `node --test` run execute nothing while exiting 0 (measured 2026-09-17 — a
 * fixture batch reported no events at all). A release gate that inherited it
 * would "pass" without running a single test.
 */
export function runnerEnvironment() {
  const env = withoutConflictingColorEnvironment();
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function writeFileEnsuringDirectory(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

export function usage() {
  return [
    "Usage: node scripts/release-test-gate.mjs [--repo-root <dir>] [--record-skip] [--help]",
    '',
    "Runs the file set CI's `npm run test:default` runs, with the same baseline",
    'logic. Exits 0 when every failure it saw is already baselined; non-zero when a',
    'failure is new, a batch wedges, or the run produced no measurement.',
    '',
    '--record-skip  Write dist/RELEASE-TESTS-<version>.md recording that tests were',
    '               skipped. Requires ORBIT_SKIP_RELEASE_TESTS=1 (the build-script',
    '               override); it never runs tests, and publish-release.mjs accepts',
    '               it only as an explicit, recorded override.',
  ].join('\n');
}

export function parseGateArgs(argv = []) {
  const args = { repoRoot: '', recordSkip: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--repo-root') {
      args.repoRoot = String(argv[index + 1] ?? '').trim();
      if (!args.repoRoot) throw new Error('--repo-root requires a directory.');
      index += 1;
    } else if (arg.startsWith('--repo-root=')) {
      args.repoRoot = arg.slice('--repo-root='.length).trim();
      if (!args.repoRoot) throw new Error('--repo-root requires a directory.');
    } else if (arg === '--result-out' || arg === '--file') {
      const value = String(argv[++index] || '').trim();
      if (!value) throw new Error(`${arg} requires a value.`);
      if (arg === '--result-out') args.resultOut = value;
      else (args.files ||= []).push(value.replace(/\\/g, '/'));
    } else if (arg === '--record-skip') {
      args.recordSkip = true;
    } else if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

export function recordSkip(repoRoot, { version, files = 0, reason = '', command = 'node scripts/release-test-gate.mjs --record-skip' } = {}) {
  if (String(process.env.ORBIT_SKIP_RELEASE_TESTS || '') !== '1') {
    throw new Error('--record-skip requires ORBIT_SKIP_RELEASE_TESTS=1; the override is only recorded when the operator set it deliberately.');
  }
  const summaryPath = releaseTestSummaryPath(repoRoot, version);
  const confirmedBy = `${process.env.USERNAME || process.env.USER || 'unknown user'}@${process.env.COMPUTERNAME || process.env.HOSTNAME || 'unknown host'}`;
  writeFileEnsuringDirectory(summaryPath, renderSkippedReleaseTestSummary({
    version,
    reason,
    confirmedBy,
    files,
    command,
  }));
  return summaryPath;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseGateArgs(argv);
  if (args.help) {
    console.log(usage());
    return 0;
  }
  const repoRoot = resolve(args.repoRoot || moduleRoot);
  const packageJson = readPackageJson(repoRoot);
  const version = String(packageJson.version || '').trim();
  if (!version) throw new Error(`${join(repoRoot, 'package.json')} has no version.`);

  if (args.recordSkip) {
    const summaryPath = recordSkip(repoRoot, {
      version,
      files: safeResolveFileCount(repoRoot, packageJson),
      reason: 'ORBIT_SKIP_RELEASE_TESTS=1 with an interactive confirmation in the release build script',
    });
    console.log(`Release tests skipped by override — wrote ${summaryPath}`);
    console.log('publish-release.mjs treats this version as an explicitly recorded override.');
    return 0;
  }

  // Capture identity before running: later version changes cannot relabel evidence.
  let commonDir = null, sourceCommit = null;
  if (existsSync(join(repoRoot, '.git'))) {
    const gitValue = argv => {
      const result = spawnSync('git', argv, { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
      if (result.status !== 0) throw new Error(result.stderr || 'Release test source identity could not be read.');
      return result.stdout.trim();
    };
    commonDir = resolve(repoRoot, gitValue(['rev-parse', '--git-common-dir']));
    sourceCommit = process.env.ORBIT_RELEASE_TEST_SOURCE_COMMIT || gitValue(['rev-parse', 'HEAD']);
  }
  const persist = verdict => {
    // Attribution replays a subset, so it must never replace full gate evidence.
    if (commonDir && !args.files?.length) recordReleaseTestResult(commonDir, { ...verdict, commit: sourceCommit });
  };
  const refused = problem => {
    const verdict = { ok: false, passed: 0, failed: 0, files: 0, newFailures: [], baselinedFailures: [], wedgedBatches: [], problems: [problem] };
    persist(verdict);
    if (args.resultOut) writeFileEnsuringDirectory(resolve(args.resultOut), JSON.stringify(verdict));
    return 1;
  };

  const preflight = listRunningOrbitProcesses({ projectRoot: repoRoot });
  if (!preflight.enumerated) {
    console.error('Release tests refused to start: the process table could not be read, so a running Orbit cannot be ruled out.');
    if (preflight.error) console.error(`  ${preflight.error}`);
    console.error('Quit any Orbit instance on this machine and retry, or build with the recorded override.');
    return refused('The process table could not be read.');
  }
  if (preflight.processes.length > 0) {
    console.error('Release tests refused to start: Orbit is running from this checkout.');
    for (const line of describeReleaseGateBlockers(preflight.processes)) console.error(line);
    console.error('');
    console.error('Orbit must be fully quit before the release build: this gate tests and packages');
    console.error('this working tree, and a live instance holds the same files, ports, and database.');
    console.error('Quit Orbit from the tray, then run the release gate again.');
    return refused('Orbit is running from this checkout.');
  }

  const probeRuntime = spawnSync(process.execPath, [join(repoRoot, 'scripts/git-probe-runtime-gate.mjs')],
    { cwd: repoRoot, stdio: 'inherit', env: runnerEnvironment() });
  if (probeRuntime.error || probeRuntime.status !== 0) {
    console.error('Release tests blocked: linked Git probe runtime check failed.');
    return refused('Linked Git probe runtime check failed.');
  }

  const { runner, options, globs } = parseTestDefaultCommand(packageJson);
  const ciFiles = resolveCiTestFiles(repoRoot, packageJson);
  // Nightly attribution replays only failing CI files, using this same runner
  // and the baseline belonging to the candidate commit.
  if (args.files?.some(file => !ciFiles.includes(file))) throw new Error('Attribution files must belong to the CI release set.');
  const gateFiles = releaseGateFiles(ciFiles);
  const files = args.files?.length ? [...new Set(args.files)] : gateFiles;
  if (files.some(file => file.includes('*'))) {
    throw new Error('The resolved CI test set still contains a glob; it must be listed explicitly.');
  }
  console.log(`Release tests: ${files.length} file(s) from CI's test set (${globs.join(' ')}), listed explicitly so no shell can change it.`);
  if (!args.files?.length && gateFiles.length < ciFiles.length) {
    console.log(`Release tests: ${ciFiles.length - gateFiles.length} stress file(s) left to npm run test:stress (set ORBIT_RELEASE_INCLUDE_STRESS=1 to include them).`);
  }
  console.log(`Runner: ${runner} ${options.join(' ')}`);

  const measurementRelative = join('.orbit', 'tmp', `release-tests-measurement-${process.pid}.json`);
  const measurementAbsolute = join(repoRoot, measurementRelative);
  rmSync(measurementAbsolute, { force: true });
  const command = `node ${runner} ${[...options, `--measurement-out=${measurementRelative}`, ...files].join(' ')}`;
  const startedAt = performance.now();
  const run = spawnSync(process.execPath, [
    join(repoRoot, runner),
    ...options,
    `--measurement-out=${measurementRelative}`,
    ...files,
  ], {
    cwd: repoRoot,
    stdio: 'inherit',
    windowsHide: process.platform === 'win32',
    env: runnerEnvironment(),
  });
  const elapsedMs = performance.now() - startedAt;

  let measurement = null;
  try {
    measurement = JSON.parse(readFileSync(measurementAbsolute, 'utf8'));
  } catch {
    measurement = null;
  } finally {
    rmSync(measurementAbsolute, { force: true });
  }

  const runnerExitCode = run.error ? 1 : (run.status ?? 1);
  if (run.error) console.error(`Release tests: the runner could not be started: ${run.error.message}`);

  const verdict = evaluateReleaseGate({ measurement, runnerExitCode });
  persist(verdict);
  if (args.resultOut) writeFileEnsuringDirectory(resolve(args.resultOut), JSON.stringify(verdict));
  const durationMs = verdict.durationMs || elapsedMs;
  const summaryPath = releaseTestSummaryPath(repoRoot, version);
  const environment = describeRunEnvironment(repoRoot);
  writeFileEnsuringDirectory(summaryPath, renderReleaseTestSummary({
    version,
    result: verdict.ok ? 'PASS' : 'FAIL',
    files: verdict.files,
    filesOnDisk: verdict.filesOnDisk,
    passed: verdict.passed,
    failed: verdict.failed,
    baselinedFailures: verdict.baselinedFailures,
    newFailures: verdict.newFailures,
    wedgedOrCrashedBatches: verdict.wedgedBatches.length,
    durationMs,
    command,
    knownBaselineFailures: knownBaselineCount(repoRoot),
    platform: environment.platform,
    runtime: environment.runtime,
  }));

  console.log(`Release tests (CI test:default file set): ${verdict.files} file(s) in ${Math.round(elapsedMs / 1000)}s.`);
  console.log(`  passed ${verdict.passed}, failed ${verdict.failed} — ${verdict.baselinedFailures.length} baselined, ${verdict.newFailures.length} new.`);
  if (verdict.newFailures.length > 0) {
    console.log('  New failures:');
    for (const entry of verdict.newFailures) console.log(`    - ${entry.file} — ${entry.name}`);
  }
  for (const batch of verdict.wedgedBatches) {
    console.log(`  ${batch.kind || 'PROBLEM BATCH'}: ${Array.isArray(batch.files) ? batch.files.join(', ') : ''}`);
  }
  console.log(`  Result: ${verdict.ok ? 'PASS' : 'FAIL'} — wrote dist/${releaseTestSummaryName(version)}`);
  for (const problem of verdict.problems) console.error(`Release tests: ${problem}`);
  if (!verdict.ok) {
    console.error('');
    console.error('*** RELEASE TESTS FAILED — packaging must stop here. ***');
    console.error(`Emergency override (recorded in dist/${releaseTestSummaryName(version)} as "tests skipped"):`);
    console.error('  set ORBIT_SKIP_RELEASE_TESTS=1    # then re-run the build script and type the confirmation');
  }
  return verdict.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then(code => process.exit(code))
    .catch((error) => {
      console.error(`Release tests: ${error?.message || error}`);
      process.exit(1);
    });
}
