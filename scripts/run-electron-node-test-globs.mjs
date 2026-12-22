import { execFileSync, spawnSync } from '../src/managed-child-process.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { checkDependencyTree } from './dependency-tree-preflight.mjs';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const cliArgs = process.argv.slice(2);
const writeBaseline = cliArgs.includes('--write-baseline');
const requireFullCoverage = cliArgs.includes('--require-full-coverage');
const coverageCheckOnly = cliArgs.includes('--coverage-check-only');
let measurementOut = null;
const rawArgs = [];
for (let index = 0; index < cliArgs.length; index += 1) {
  const arg = cliArgs[index];
  if (arg === '--write-baseline' || arg === '--require-full-coverage' || arg === '--coverage-check-only') continue;
  if (arg === '--measurement-out') {
    if (!cliArgs[index + 1] || cliArgs[index + 1].startsWith('--')) {
      throw new Error('--measurement-out requires a path.');
    }
    measurementOut = cliArgs[index + 1];
    index += 1;
    continue;
  }
  if (arg.startsWith('--measurement-out=')) {
    measurementOut = arg.slice('--measurement-out='.length);
    continue;
  }
  rawArgs.push(arg);
}
if (measurementOut === '') throw new Error('--measurement-out requires a path.');
const orbitStateDir = join(repoRoot, '.orbit');
const ledgerPath = join(orbitStateDir, 'test-result-ledger.json');
// Tracked, unlike the ledger in .orbit/ — that is the whole point.
const FAILURE_BASELINE_PATH = join(repoRoot, 'scripts', 'test-failure-baseline.json');

function expandTestGlob(arg) {
  const match = arg.match(/^([^/]+)\/\*\.test\.(?:js|mjs)$/);
  if (!match) return [arg];
  const directory = join(repoRoot, match[1]);
  return readdirSync(directory)
    .filter(file => file.endsWith('.test.js') || file.endsWith('.test.mjs'))
    .sort()
    .map(file => `${match[1]}/${file}`);
}

function normalizePath(path) {
  return relative(repoRoot, resolve(repoRoot, path)).replace(/\\/g, '/');
}

function changedFilesFromGit() {
  try {
    return execFileSync('git', ['diff', '--name-only', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/).filter(Boolean);
  } catch (error) {
    throw new Error(`Unable to determine changed files: ${error.message}`);
  }
}

function allTestFiles() {
  return ['test', 'tests'].flatMap(directory => {
    const path = join(repoRoot, directory);
    return existsSync(path)
      ? readdirSync(path).filter(file => /\.test\.(?:js|mjs)$/.test(file)).map(file => `${directory}/${file}`)
      : [];
  }).sort();
}

function testImportsChangedFile(testFile, changedFile) {
  const body = readFileSync(join(repoRoot, testFile), 'utf8');
  const imports = body.matchAll(/(?:import\s+(?:[^'";]+?\s+from\s+)?|import\s*\()(['"])([^'"]+)\1/g);
  for (const match of imports) {
    const specifier = match[2];
    if (!specifier.startsWith('.')) continue;
    const imported = resolve(dirname(join(repoRoot, testFile)), specifier);
    const candidates = extname(imported)
      ? [imported]
      : [imported, `${imported}.js`, `${imported}.mjs`, join(imported, 'index.js')];
    if (candidates.some(candidate => normalizePath(candidate) === changedFile)) return true;
  }
  return false;
}

function selectChangedFileTests(changedFiles) {
  const normalized = [...new Set(changedFiles.map(normalizePath))];
  const selected = allTestFiles().filter(testFile => normalized.includes(testFile)
    || normalized.some(changedFile => testImportsChangedFile(testFile, changedFile)));
  if (selected.length === 0) throw new Error(`Changed-files lane selected no test suites for: ${normalized.join(', ')}`);
  console.log(`Changed-files lane selected ${selected.length} suite(s): ${selected.join(', ')}`);
  return selected;
}

function parseArgs(argv) {
  const changedFilesArg = argv.find(arg => arg === '--changed-files' || arg.startsWith('--changed-files='));
  if (!changedFilesArg) return argv;
  const remaining = argv.filter(arg => arg !== changedFilesArg);
  const changedFiles = changedFilesArg.startsWith('--changed-files=')
    ? changedFilesArg.slice('--changed-files='.length).split(',').filter(Boolean)
    : changedFilesFromGit();
  return [...remaining, ...selectChangedFileTests(changedFiles)];
}

function readLedger() {
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    return parsed?.schemaVersion === 1 && parsed.tests && typeof parsed.tests === 'object'
      ? parsed : { schemaVersion: 1, tests: {} };
  } catch (error) {
    if (error.code === 'ENOENT') return { schemaVersion: 1, tests: {} };
    throw new Error(`Unable to read test result ledger: ${error.message}`);
  }
}

function updateLedger(events) {
  const ledger = readLedger();
  const now = new Date().toISOString();
  const failures = [];
  for (const event of events) {
    if (!event.file || !event.name) continue;
    const file = normalizePath(event.file);
    const key = `${file}\u0000${event.name}`;
    const previous = ledger.tests[key];
    const entry = previous?.status === event.status
      ? { ...previous, consecutiveRuns: (previous.consecutiveRuns ?? 1) + 1, lastObservedAt: now }
      : { file, name: event.name, status: event.status, firstObservedAt: now, lastObservedAt: now, consecutiveRuns: 1 };
    ledger.tests[key] = entry;
    if (event.status === 'fail') failures.push(entry);
  }
  mkdirSync(orbitStateDir, { recursive: true });
  writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
  return failures;
}

function printFailureSummary(failures) {
  const stale = failures.filter(entry => entry.consecutiveRuns > 1);
  const fresh = failures.filter(entry => entry.consecutiveRuns === 1);
  for (const entry of stale) console.error(`STALE FAILURE (failing since ${entry.firstObservedAt}, ${entry.consecutiveRuns} consecutive runs): ${entry.file} — ${entry.name}. This is persistent, not flaky.`);
  for (const entry of fresh) console.error(`NEW FAILURE: ${entry.file} — ${entry.name}`);
  console.error(`Test failure summary: ${fresh.length} new failure(s), ${stale.length} stale failure(s).`);
}

const args = parseArgs(rawArgs);
const eventLog = join(orbitStateDir, `test-result-events-${process.pid}.jsonl`);

const expandedArgs = args.flatMap(expandTestGlob);
const testOptions = expandedArgs.filter(arg => arg.startsWith('-'));
const testFiles = expandedArgs.filter(arg => !arg.startsWith('-'));

// Applied here too (not just in run-electron-node-test.mjs) so a caller that
// only ever talks to this globs runner -- npm's test:default/test:full among
// them -- gets the same bound without package.json duplicating it. An explicit
// caller flag still wins; run-electron-node-test.mjs sees it already present
// and does not add a second one.
// Match the single-file runner's bound (2f6d655b2). #8249 measured the
// repository-snapshot suite completing 19/19 in 142165ms on Windows after
// this stale 120000ms override killed it at 120001ms in the release gate.
const DEFAULT_TEST_TIMEOUT_MS = 240000;
if (!testOptions.includes('--test-force-exit')) testOptions.push('--test-force-exit');
if (!testOptions.some(arg => arg === '--test-timeout' || arg.startsWith('--test-timeout='))) {
  testOptions.push(`--test-timeout=${DEFAULT_TEST_TIMEOUT_MS}`);
}
const filesOnDisk = allTestFiles();
const filesOnDiskSet = new Set(filesOnDisk);
const selectedFiles = [...new Set(testFiles.map(normalizePath).filter(file => filesOnDiskSet.has(file)))].sort();
const selectedFilesSet = new Set(selectedFiles);
const missingFiles = filesOnDisk.filter(file => !selectedFilesSet.has(file));
const measurementPath = measurementOut ? resolve(repoRoot, measurementOut) : null;
if (measurementPath) {
  const relativeMeasurementPath = relative(repoRoot, measurementPath);
  if (isAbsolute(relativeMeasurementPath) || relativeMeasurementPath === '..'
    || relativeMeasurementPath.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
    throw new Error('--measurement-out must stay inside the repository.');
  }
}
const measurement = {
  schemaVersion: 1,
  coverage: {
    selectedCount: selectedFiles.length,
    onDiskCount: filesOnDisk.length,
    selectedFiles,
    filesOnDisk,
    missingFiles,
  },
  summary: {
    filesSelected: selectedFiles.length,
    filesOnDisk: filesOnDisk.length,
    batchCount: 0,
    unbaselinedFailureCount: 0,
    wedgedOrCrashedBatchCount: 0,
    totalDurationMs: 0,
  },
  unbaselinedFailures: [],
  baselinedFailures: [],
  // Per-test result counts, so a caller (the release gate) can report what the
  // run actually saw without parsing the spec reporter's output.
  tests: { passed: 0, failed: 0, baselined: 0 },
  problemBatches: [],
  batches: [],
};

function writeMeasurement() {
  if (!measurementPath) return;
  mkdirSync(dirname(measurementPath), { recursive: true });
  writeFileSync(measurementPath, `${JSON.stringify(measurement, null, 2)}\n`);
  console.log(`Full-coverage measurement written to ${normalizePath(measurementPath)}.`);
}

console.log(`Test coverage: selected ${selectedFiles.length} of ${filesOnDisk.length} test file(s) on disk.`);
if (requireFullCoverage && missingFiles.length > 0) {
  const preview = missingFiles.slice(0, 8).join(', ');
  const remainder = missingFiles.length > 8 ? `, and ${missingFiles.length - 8} more` : '';
  console.error(`FULL COVERAGE REQUIRED: selected ${selectedFiles.length} of ${filesOnDisk.length} test file(s); missing ${missingFiles.length}: ${preview}${remainder}.`);
  writeMeasurement();
  process.exit(1);
}
if (coverageCheckOnly) {
  console.log('Coverage check only: no tests were run.');
  writeMeasurement();
  process.exit(0);
}
// Fail once, up front, rather than once per batch.
if (!checkDependencyTree({ purpose: 'test', repoRoot, electron: true })) process.exit(1);
mkdirSync(orbitStateDir, { recursive: true });
rmSync(eventLog, { force: true });
const TEST_BATCH_SIZE = 40;
// A wedged batch used to hang the whole suite until CI killed the job an hour
// later, with no output naming what stalled. --test-timeout cannot help: it
// governs test bodies inside the Electron process, and the batch never reaches
// its summary, so this spawnSync blocks on a child that will never exit. Bound
// the child here instead, where the block actually happens.
// Raised with the per-test timeout (240s): a batch carrying two 42s-idle
// git-driven files on a loaded machine needs more than 300s, and a batch
// timeout is never forgiven by the baseline.
const BATCH_TIMEOUT_MS = Number(process.env.ORBIT_TEST_BATCH_TIMEOUT_MS || 600000);
// Naming 40 suspects still leaves a manual bisect. When a batch wedges, re-run
// its files one at a time so the log names the exact offenders. Healthy files
// return in seconds, so the isolation pass costs little beyond the wedged ones,
// and a total budget keeps a pathological batch from replacing the hang it
// diagnoses.
const ISOLATE_TIMEOUT_MS = Number(process.env.ORBIT_TEST_ISOLATE_TIMEOUT_MS || 60000);
const ISOLATE_BUDGET_MS = Number(process.env.ORBIT_TEST_ISOLATE_BUDGET_MS || 600000);
let isolateBudgetLeft = ISOLATE_BUDGET_MS;
let exitCode = 0;

// Heavy real-git / launch-pipeline suites. Inside a 40-file concurrent batch
// each one gets a sliver of the machine and crosses the 240s per-file bound
// (release builds 3197cdb6 and 21d80489 both killed these same eight files at
// 240000ms; slot-leak-8368 alone needs ~205s on an idle PC). They run after
// the other batches as one eight-file batch with a 15-minute per-file bound
// (measured together on the PC: 71/71 in 426s; one-file-per-process took ~16
// minutes and pushed the Windows target build past its 30-minute command
// bound). They stay in the gate: a real failure or hang still fails the run.
const SLOW_SERIAL_FILES = new Set([
  'tests/launch-timeout-absent.test.js',
  'tests/launch-timeout-leftover-chain.test.js',
  'tests/launch-timeout-provisioned-none.test.js',
  'tests/launch-timeout-provisioned-pool-bootstrap.test.js',
  'tests/launch-timeout-provisioned-pool-runner.test.js',
  'tests/repository-snapshot-4990.test.js',
  'tests/slot-leak-8368-rounds.test.js',
  'tests/slot-leak-8368.test.js',
]);
const SLOW_FILE_TEST_TIMEOUT_MS = Number(process.env.ORBIT_SLOW_TEST_TIMEOUT_MS || 900000);
const SLOW_FILE_PROCESS_TIMEOUT_MS = SLOW_FILE_TEST_TIMEOUT_MS + 120000;

function slowFileTestOptions() {
  const callerTimeout = testOptions.find(arg => arg.startsWith('--test-timeout='));
  const callerMs = callerTimeout ? Number(callerTimeout.split('=')[1]) : 0;
  const timeoutMs = Math.max(SLOW_FILE_TEST_TIMEOUT_MS, Number.isFinite(callerMs) ? callerMs : 0);
  return [...testOptions.filter(arg => arg !== '--test-timeout' && !arg.startsWith('--test-timeout=')), `--test-timeout=${timeoutMs}`];
}

function runTestFiles(files, timeoutMs, { quiet = false, options = testOptions, childTimeoutMs = null } = {}) {
  return spawnSync(process.execPath, [
    'scripts/run-electron-node-test.mjs',
    ...options,
    ...files,
  ], {
    cwd: repoRoot,
    // Probe runs must not append to the ledger feed; only the real batch counts.
    // The heavy batch outlives the wrapper's own 600s child bound, so it is
    // raised to fit inside this process bound (wrapper bound + its 30s grace).
    env: {
      ...process.env,
      ORBIT_TEST_EVENT_LOG: quiet ? `${eventLog}.probe` : eventLog,
      ...(childTimeoutMs ? { ORBIT_TEST_CHILD_TIMEOUT_MS: String(childTimeoutMs) } : {}),
    },
    stdio: quiet ? 'ignore' : 'inherit',
    windowsHide: process.platform === 'win32',
    timeout: timeoutMs,
    // SIGTERM, not SIGKILL: on POSIX the wrapper starts electron detached in its
    // own process group, and only the wrapper's SIGTERM handler kills that group.
    // A SIGKILLed wrapper left the wedged electron orphaned under init, spinning
    // a core for hours after the suite ended. (Windows treats both alike.)
    killSignal: 'SIGTERM',
  });
}

function isolateWedgedFiles(batch) {
  const wedged = [];
  for (const file of batch) {
    if (isolateBudgetLeft <= 0) {
      console.error(`ISOLATION BUDGET EXHAUSTED: stopped before ${file}; remaining files in this batch were not probed.`);
      break;
    }
    const startedAt = Date.now();
    const probe = runTestFiles([file], Math.min(ISOLATE_TIMEOUT_MS, isolateBudgetLeft), { quiet: true });
    isolateBudgetLeft -= Date.now() - startedAt;
    if (probe.error?.code === 'ETIMEDOUT') {
      console.error(`WEDGED FILE: ${file} did not exit within ${ISOLATE_TIMEOUT_MS}ms on its own.`);
      wedged.push(file);
    }
  }
  if (wedged.length === 0) {
    console.error('ISOLATION INCONCLUSIVE: no single file wedged alone, so the hang needs more than one file to reproduce.');
  }
  rmSync(`${eventLog}.probe`, { force: true });
  return wedged;
}

// ── Known-failure baseline ────────────────────────────────────────────────────
// The suite finishes in about three minutes, so runtime was never why it only ran
// weekly — it ran weekly because it is RED, and a permanently red job gets ignored
// and then skipped. The NEW-vs-STALE distinction above cannot fix that on its own:
// the ledger lives in .orbit/, which is gitignored, so CI starts every run with an
// empty ledger and reports all ~165 known failures as brand new.
//
// So the known failures are baselined in a tracked file, the same ratchet already
// used for lint-baseline.json and git-spawn-baseline.json. A run passes when every
// failure it saw is already in the baseline; any failure that is NOT baselined fails
// the job. That makes the suite a real gate on every push today, while the existing
// 165 stay visible as debt that can only shrink.
//
// An infrastructure failure — a wedged batch, a spawn error, or a batch that exits
// non-zero without reporting a single test result — is never forgiven, because there
// is no evidence of WHICH tests ran. Only reported test failures can be baselined.
function loadFailureBaseline() {
  if (!existsSync(FAILURE_BASELINE_PATH)) return null;
  const parsed = JSON.parse(readFileSync(FAILURE_BASELINE_PATH, 'utf8'));
  const keys = new Set();
  for (const [file, names] of Object.entries(parsed.failures ?? {})) {
    for (const name of names) keys.add(`${file}\u0000${name}`);
  }
  return keys;
}

function writeFailureBaseline(failures) {
  const grouped = {};
  for (const entry of failures) (grouped[entry.file] ??= []).push(entry.name);
  for (const names of Object.values(grouped)) names.sort();
  const payload = {
    _readme:
      'Known-failing tests, recorded so the full suite can gate every push while these '
      + 'are worked off. A run passes only when every failure it observes is listed here; '
      + 'anything new fails the job, and so does any wedged or crashed batch. Regenerate '
      + 'with `npm run test:default -- --write-baseline` only when the list is moving DOWN.',
    failures: Object.fromEntries(Object.keys(grouped).sort().map(file => [file, grouped[file]])),
    total: failures.length,
  };
  writeFileSync(FAILURE_BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`Wrote ${normalizePath(FAILURE_BASELINE_PATH)} — ${failures.length} known failure(s).`);
}

function applyFailureBaseline(failures, batchOutcomes, currentExitCode) {
  if (writeBaseline) {
    writeFailureBaseline(failures);
    return { exitCode: 0, unexpected: [], infra: [], silent: [] };
  }
  const baseline = loadFailureBaseline();
  if (!baseline) return { exitCode: currentExitCode, unexpected: [], infra: [], silent: [] };

  const infra = batchOutcomes.filter(outcome => outcome.infraFailure);
  for (const outcome of infra) {
    console.error(`NOT FORGIVEN: a batch failed to run to completion (${outcome.files.length} file(s)); the baseline only forgives reported test failures.`);
    outcome.notForgivenReason = 'infrastructure failure';
  }

  // A batch that exited non-zero while reporting no failing test is a crash, not a
  // test result. Forgiving it would let a whole batch disappear silently.
  const reportedFailureFiles = new Set(failures.map(entry => entry.file));
  const silent = batchOutcomes.filter(outcome => !outcome.infraFailure && outcome.status !== 0
    && !outcome.files.some(file => reportedFailureFiles.has(normalizePath(file))));
  for (const outcome of silent) {
    console.error(`NOT FORGIVEN: a batch exited ${outcome.status} without reporting a failing test; treating as a crash, not a known failure.`);
    outcome.notForgivenReason = 'non-zero exit without a reported failing test';
  }

  const unexpected = failures.filter(entry => !baseline.has(`${entry.file}\u0000${entry.name}`));
  for (const entry of unexpected) console.error(`UNBASELINED FAILURE: ${entry.file} — ${entry.name}`);

  const observed = new Set(failures.map(entry => `${entry.file}\u0000${entry.name}`));
  // Only files this run actually executed can be said to have started passing —
  // otherwise a single-file run reports the other 164 baselined tests as "fixed".
  const ranFiles = new Set(testFiles.map(normalizePath));
  const fixed = [...baseline].filter(key => !observed.has(key) && ranFiles.has(key.split('\u0000')[0]));

  if (unexpected.length || infra.length || silent.length) {
    console.error(`Baseline check: ${unexpected.length} unbaselined failure(s), ${infra.length + silent.length} batch(es) that did not report cleanly.`);
    return { exitCode: 1, unexpected, infra, silent };
  }
  if (fixed.length) {
    console.log(`Baseline check: ${fixed.length} baselined test(s) now pass — rerun with --write-baseline to bank it.`);
  }
  console.log(`Baseline check: OK — ${failures.length} known failure(s), none new.`);
  return { exitCode: 0, unexpected, infra, silent };
}

// Windows rejects the fully expanded suite with ENAMETOOLONG. Run the same
// selected files in bounded batches so the preloaded production-queue guard is
// active for every test process rather than silently skipping the suite.
const batchOutcomes = [];
const suiteStartedAt = performance.now();
const isSlowSerialFile = file => SLOW_SERIAL_FILES.has(normalizePath(file));
const batchedFiles = testFiles.filter(file => !isSlowSerialFile(file));
const slowFiles = testFiles.filter(isSlowSerialFile);
const runPlan = [];
for (let index = 0; index < batchedFiles.length; index += TEST_BATCH_SIZE) {
  runPlan.push({ index, batch: batchedFiles.slice(index, index + TEST_BATCH_SIZE), timeoutMs: BATCH_TIMEOUT_MS, options: testOptions });
}
if (slowFiles.length) {
  runPlan.push({ index: batchedFiles.length, batch: slowFiles, timeoutMs: SLOW_FILE_PROCESS_TIMEOUT_MS, options: slowFileTestOptions(), childTimeoutMs: SLOW_FILE_PROCESS_TIMEOUT_MS - 60000 });
  console.log(`Running ${slowFiles.length} heavy test file(s) as their own batch after the others (per-file bound ${SLOW_FILE_TEST_TIMEOUT_MS}ms).`);
}
for (const { index, batch, timeoutMs, options, childTimeoutMs = null } of runPlan) {
  const batchStartedAt = performance.now();
  const result = runTestFiles(batch, timeoutMs, { options, childTimeoutMs });
  let failureType = null;
  let wedgedFiles = [];
  if (result.error?.code === 'ETIMEDOUT') {
    console.error(`BATCH TIMEOUT: batch ${index}-${index + batch.length - 1} exceeded ${timeoutMs}ms and was killed. Isolating ${batch.length} files to name the offenders...`);
    failureType = 'timeout';
    wedgedFiles = isolateWedgedFiles(batch);
  } else if (result.error) {
    console.error(result.error.message);
    failureType = 'spawn error';
  }
  // `result.error` is the runner failing to run (timeout, spawn failure); a non-zero
  // status with no error is the ordinary "some test failed" exit. Keep them apart so
  // the baseline below can forgive the second without ever forgiving the first.
  batchOutcomes.push({
    indexStart: index,
    indexEnd: index + batch.length - 1,
    files: batch,
    durationMs: Math.round(performance.now() - batchStartedAt),
    infraFailure: Boolean(result.error),
    failureType,
    wedgedFiles,
    status: result.status ?? null,
  });
  if (result.error || result.status !== 0) exitCode = 1;
}

let measurementFinalized = false;
try {
  const events = existsSync(eventLog)
    ? readFileSync(eventLog, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
  const failures = updateLedger(events);
  if (failures.length > 0) printFailureSummary(failures);
  const baselineResult = applyFailureBaseline(failures, batchOutcomes, exitCode);
  exitCode = baselineResult.exitCode;
  measurement.unbaselinedFailures = baselineResult.unexpected.map(({ file, name }) => ({ file, name }));
  // Counted from the same events the baseline decision used. `--write-baseline`
  // is a maintenance mode that rewrites the baseline, so the known/unknown split
  // it would report is meaningless; there every failure stays visible as-is.
  const baselineKeys = writeBaseline ? null : loadFailureBaseline();
  const baselinedFailures = baselineKeys
    ? failures.filter(entry => baselineKeys.has(`${entry.file}\u0000${entry.name}`))
    : [];
  measurement.baselinedFailures = baselinedFailures.map(({ file, name }) => ({ file, name }));
  measurement.tests = {
    passed: events.filter(event => event.status === 'pass' && event.file && event.name).length,
    failed: failures.length,
    baselined: baselinedFailures.length,
  };
  for (const outcome of batchOutcomes) {
    if (outcome.failureType === 'timeout') {
      measurement.problemBatches.push({
        kind: 'BATCH_TIMEOUT',
        indexStart: outcome.indexStart,
        indexEnd: outcome.indexEnd,
        files: outcome.files,
      });
    }
    if (outcome.wedgedFiles.length > 0) {
      measurement.problemBatches.push({
        kind: 'WEDGED_FILE',
        indexStart: outcome.indexStart,
        indexEnd: outcome.indexEnd,
        files: outcome.files,
        wedgedFiles: outcome.wedgedFiles,
      });
    }
    if (outcome.notForgivenReason) {
      measurement.problemBatches.push({
        kind: 'NOT_FORGIVEN',
        indexStart: outcome.indexStart,
        indexEnd: outcome.indexEnd,
        files: outcome.files,
        reason: outcome.notForgivenReason,
      });
    }
  }
  measurement.batches = batchOutcomes.map(outcome => ({
    indexStart: outcome.indexStart,
    indexEnd: outcome.indexEnd,
    files: outcome.files,
    durationMs: outcome.durationMs,
    status: outcome.status,
    infraFailure: outcome.infraFailure,
  }));
  measurement.summary = {
    filesSelected: selectedFiles.length,
    filesOnDisk: filesOnDisk.length,
    batchCount: batchOutcomes.length,
    unbaselinedFailureCount: measurement.unbaselinedFailures.length,
    wedgedOrCrashedBatchCount: new Set([...baselineResult.infra, ...baselineResult.silent]
      .map(outcome => outcome.indexStart)).size,
    totalDurationMs: Math.round(performance.now() - suiteStartedAt),
  };
  measurementFinalized = true;
} finally {
  if (!measurementFinalized) {
    measurement.batches = batchOutcomes.map(outcome => ({
      indexStart: outcome.indexStart,
      indexEnd: outcome.indexEnd,
      files: outcome.files,
      durationMs: outcome.durationMs,
      status: outcome.status,
      infraFailure: outcome.infraFailure,
    }));
    measurement.summary.batchCount = batchOutcomes.length;
    measurement.summary.totalDurationMs = Math.round(performance.now() - suiteStartedAt);
  }
  try {
    writeMeasurement();
  } finally {
    rmSync(eventLog, { force: true });
  }
}
process.exit(exitCode);
