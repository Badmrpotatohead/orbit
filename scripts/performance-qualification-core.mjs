import { createHash } from 'node:crypto';
import { execFileSync } from '../src/managed-child-process.js';
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PERFORMANCE_QUALIFICATION_SCHEMA = 'orbit-performance-qualification/v1';

export const PERFORMANCE_TIERS = Object.freeze({
  B: Object.freeze({
    authorityMode: 'routine',
    durationMs: 5 * 60_000,
    minimumCycles: 5,
    starts: Object.freeze(['cold', 'warm']),
  }),
  C: Object.freeze({
    authorityMode: 'release',
    durationMs: 30 * 60_000,
    minimumCycles: 30,
    starts: Object.freeze(['cold', 'warm']),
  }),
});

const SOURCE_EXTENSIONS = new Set(['.cjs', '.css', '.html', '.js', '.json', '.mjs']);
const AUTHORITY_NAME = /performance|concurrent-launch-recovery-6801|server-memory-retention-soak-6802|pipeline-paint-plateau-authority/i;
const WORKFLOW_NAME = /^(?:release|performance-release-authority)\.ya?ml$/i;
const REQUIRED_MEMORY_SCENARIOS = Object.freeze([
  'successful',
  'failed',
  'cancelled',
  'retry',
  'timeout',
  'forced-exit',
  'disconnect-reconnect',
  'large-noisy-output',
  'completion-harvest',
  'worktree-process-cleanup',
]);
const REQUIRED_ACTIONS = Object.freeze([
  'approval',
  'retry',
  'dismissal',
  'cancel',
  'manual-refresh',
  'pipeline-navigation',
]);
export const REQUIRED_INTEGRATED_GATE_LABELS = Object.freeze([
  'No unexplained renderer freeze over 200 ms.',
  'No renderer freeze over 500 ms.',
  'Renderer long-task p95 below 50 ms.',
  'Every task over 100 ms attributed.',
  'Server event-loop p95 below 50 ms.',
  'No unexplained server hold over 200 ms.',
  'UI actions acknowledge within 150 ms.',
  'Renderer CPU returns below 5% when idle.',
  'No positive retained-resource slope.',
  'Renderer and server memory remain below 5% growth per hour after warm-up.',
  'Expensive workload concurrency respects configured weights.',
  'No unaudited descendant survives the 30-second shutdown bound.',
  'Terminal memory reaches its documented bound.',
  'Zero false server-unreachable transitions.',
  'Zero API timeouts.',
  'Zero lost or duplicate queue transitions.',
  'Zero indefinitely starved projects.',
]);
export const REQUIRED_TIER_A_CHECKS = Object.freeze([
  'covered-source-manifest',
  'candidate-cleanliness',
  'qualification-duration-floors',
  'existing-authority-composition',
  'hidden-renderer-authority',
  'release-gate-wiring',
  'static-performance-hotpath-gate',
  'candidate-stable-during-tier-a',
]);

function normalizeRelative(value) {
  return String(value || '').split(path.sep).join('/');
}

function comparePath(left, right) {
  return left < right ? -1 : (left > right ? 1 : 0);
}

function appendFiles(root, relativeRoot, predicate, output) {
  const absoluteRoot = path.join(root, relativeRoot);
  if (!existsSync(absoluteRoot)) return;
  const visit = (absoluteDirectory) => {
    for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
      const absolute = path.join(absoluteDirectory, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = normalizeRelative(path.relative(root, absolute));
      if (predicate(relative, entry.name)) output.add(relative);
    }
  };
  visit(absoluteRoot);
}

export function collectCoveredSourceFiles(root = REPO_ROOT) {
  const output = new Set();
  const sourcePredicate = (relative) => SOURCE_EXTENSIONS.has(path.extname(relative).toLowerCase());
  appendFiles(root, 'src', sourcePredicate, output);
  appendFiles(root, 'electron', sourcePredicate, output);
  appendFiles(root, 'scripts', (relative, name) => (
    SOURCE_EXTENSIONS.has(path.extname(name).toLowerCase()) && AUTHORITY_NAME.test(relative)
  ), output);
  appendFiles(root, 'tests', (relative, name) => (
    SOURCE_EXTENSIONS.has(path.extname(name).toLowerCase()) && AUTHORITY_NAME.test(relative)
  ), output);
  appendFiles(root, path.join('.github', 'workflows'), (relative, name) => WORKFLOW_NAME.test(name), output);
  for (const relative of ['package.json', 'package-lock.json']) {
    if (existsSync(path.join(root, relative))) output.add(relative);
  }
  return [...output].sort(comparePath);
}

export function computeCoveredSourceManifest({
  root = REPO_ROOT,
  files = collectCoveredSourceFiles(root),
} = {}) {
  const hash = createHash('sha256');
  const records = [];
  for (const relativeValue of [...files].map(normalizeRelative).sort(comparePath)) {
    const absolute = path.join(root, ...relativeValue.split('/'));
    if (!existsSync(absolute) || !statSync(absolute).isFile()) {
      throw new Error('Covered performance source is missing: ' + relativeValue);
    }
    const bytes = readFileSync(absolute);
    const fileSha256 = createHash('sha256').update(bytes).digest('hex');
    hash.update(relativeValue);
    hash.update('\0');
    hash.update(String(bytes.length));
    hash.update('\0');
    hash.update(bytes);
    records.push({ path: relativeValue, bytes: bytes.length, sha256: fileSha256 });
  }
  return {
    algorithm: 'sha256:path-null-size-null-content:v1',
    sourceDigest: hash.digest('hex'),
    fileCount: records.length,
    files: records,
  };
}

function gitText(root, args) {
  return String(execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })).trim();
}

export function captureCandidateIdentity({
  root = REPO_ROOT,
  gitState = null,
  files = null,
} = {}) {
  const source = computeCoveredSourceManifest({ root, files: files || collectCoveredSourceFiles(root) });
  const state = gitState || {
    head: gitText(root, ['rev-parse', 'HEAD']),
    branch: gitText(root, ['branch', '--show-current']),
    status: gitText(root, ['status', '--porcelain=v1', '--untracked-files=all']),
  };
  const status = String(state.status || '');
  return {
    head: String(state.head || '').trim(),
    branch: String(state.branch || '').trim() || null,
    clean: status.trim().length === 0,
    dirtyEntries: status ? status.split(/\r?\n/).filter(Boolean) : [],
    sourceDigest: source.sourceDigest,
    sourceDigestAlgorithm: source.algorithm,
    coveredFileCount: source.fileCount,
    coveredFiles: source.files,
  };
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => (
    JSON.stringify(key) + ':' + canonicalJson(value[key])
  )).join(',') + '}';
}

export function digestJson(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function finite(value) {
  return Number.isFinite(Number(value));
}

function add(failures, condition, message) {
  if (!condition) failures.push(message);
}

function validateCandidateBinding(evidenceCandidate, currentCandidate, failures, { requireClean = true } = {}) {
  add(failures, evidenceCandidate && typeof evidenceCandidate === 'object', 'candidate identity is missing');
  if (!evidenceCandidate || typeof evidenceCandidate !== 'object') return;
  add(failures, !requireClean || evidenceCandidate.clean === true, 'qualified candidate was dirty');
  add(failures, !requireClean || currentCandidate.clean === true, 'current release worktree is dirty');
  add(failures, String(evidenceCandidate.head || '') === String(currentCandidate.head || ''), 'evidence Git HEAD does not match current Git HEAD');
  add(failures, String(evidenceCandidate.sourceDigest || '') === String(currentCandidate.sourceDigest || ''), 'covered-source digest is stale');
  add(failures, String(evidenceCandidate.sourceDigestAlgorithm || '') === String(currentCandidate.sourceDigestAlgorithm || ''), 'covered-source digest algorithm differs');
  add(failures, Number(evidenceCandidate.coveredFileCount) === Number(currentCandidate.coveredFileCount), 'covered-source file count differs');
}

function validateRun(run, tier, candidate, failures) {
  const requirements = PERFORMANCE_TIERS[tier];
  const prefix = 'run ' + String(run?.startMode || '<missing>') + ': ';
  add(failures, run && typeof run === 'object', prefix + 'record is missing');
  if (!run || typeof run !== 'object') return;
  add(failures, requirements.starts.includes(run.startMode), prefix + 'start mode is invalid');
  add(failures, run.skipped !== true, prefix + 'was skipped');
  add(failures, run.status === 'PASS', prefix + 'status is not PASS');
  add(failures, Number(run.exitCode) === 0, prefix + 'authority process did not exit successfully');
  add(failures, finite(run.durationMs) && Number(run.durationMs) >= requirements.durationMs, prefix + 'wall duration is below the tier floor');
  add(failures, run.candidateStable === true, prefix + 'candidate changed while the authority was running');
  for (const boundary of ['candidateBefore', 'candidateAfter']) {
    add(failures, String(run?.[boundary]?.head || '') === String(candidate.head || ''), prefix + boundary + ' Git HEAD differs');
    add(failures, String(run?.[boundary]?.sourceDigest || '') === String(candidate.sourceDigest || ''), prefix + boundary + ' covered-source digest differs');
    add(failures, tier !== 'C' || run?.[boundary]?.clean === true, prefix + boundary + ' worktree was dirty');
  }
  add(failures, run.authority && typeof run.authority === 'object', prefix + 'embedded authority evidence is missing');
  if (!run.authority || typeof run.authority !== 'object') return;
  add(failures, run.evidenceSha256 === digestJson(run.authority), prefix + 'embedded authority evidence digest differs');

  const authority = run.authority;
  add(failures, authority?.qualificationStartMode === run.startMode, prefix + 'nested start mode differs');
  add(
    failures,
    (authority?.qualificationPredecessorEvidenceSha256 || null) === (run.predecessorEvidenceSha256 || null),
    prefix + 'nested predecessor evidence digest differs',
  );
  const mode = authority?.modes?.[requirements.authorityMode];
  const qualification = mode?.qualification;
  const renderer = mode?.renderer;
  const launch = mode?.launch;
  const memory = mode?.memory;
  const laneResults = mode?.laneResults;

  add(failures, authority?.overall?.status === 'PASS', prefix + 'integrated authority status is not PASS');
  add(failures, String(authority?.candidate?.commit || '') === String(candidate.head || ''), prefix + 'nested candidate commit differs');
  add(failures, mode && typeof mode === 'object', prefix + requirements.authorityMode + ' mode evidence is missing');
  if (!mode || typeof mode !== 'object') return;
  add(failures, qualification?.passed === true, prefix + 'qualification verdict is not PASS');
  add(failures, finite(qualification?.durationMs) && Number(qualification.durationMs) >= requirements.durationMs, prefix + 'measured duration is below the tier floor');
  add(failures, finite(qualification?.workloadCycles) && Number(qualification.workloadCycles) >= requirements.minimumCycles, prefix + 'workload cycles are incomplete');
  add(failures, Array.isArray(qualification?.gates) && qualification.gates.length >= 17, prefix + 'gate table is incomplete');
  if (Array.isArray(qualification?.gates)) {
    add(failures, qualification.gates.every(gate => gate?.passed === true && gate?.status === 'PASS'), prefix + 'one or more gates failed');
    const labels = new Set(qualification.gates.map(gate => String(gate?.label || '')));
    for (const label of REQUIRED_INTEGRATED_GATE_LABELS) {
      add(failures, labels.has(label), prefix + 'required gate is missing: ' + label);
    }
  }
  add(failures, Array.isArray(qualification?.failedGates) && qualification.failedGates.length === 0, prefix + 'failed-gate list is nonempty or missing');

  for (const lane of ['renderer', 'launch', 'memory']) {
    add(failures, laneResults?.[lane]?.status === 'passed', prefix + lane + ' lane is missing, partial, or failed');
  }

  add(failures, renderer?.authority?.publicationState === 'parent-acknowledged', prefix + 'renderer evidence publication was not fully acknowledged');
  add(failures, typeof renderer?.scenarioVersion === 'string' && renderer.scenarioVersion.length > 0, prefix + 'renderer scenario version is missing');
  add(failures, renderer?.fixture?.workloadComplete === true, prefix + 'renderer workload did not complete');
  add(failures, Number(renderer?.fixture?.concurrentRunningPrompts) === 3, prefix + 'three-prompt workload was not proven');
  add(failures, Array.isArray(renderer?.fixture?.workloadErrors) && renderer.fixture.workloadErrors.length === 0, prefix + 'renderer workload errors are missing or nonempty');
  add(failures, Number(renderer?.fixture?.sequenceRecoveries) === 1, prefix + 'SSE sequence-gap recovery evidence is incomplete');
  add(failures, Number(renderer?.lifecycle?.cycles) >= Math.max(requirements.minimumCycles, 30), prefix + 'renderer lifecycle cycles are incomplete');
  add(failures, Array.isArray(renderer?.lifecycle?.ownerFailures) && renderer.lifecycle.ownerFailures.length === 0, prefix + 'renderer lifecycle owner failures are missing or nonempty');
  add(failures, renderer?.preserved?.selectionPreserved === true, prefix + 'selection preservation was not proven');
  add(failures, renderer?.preserved?.interactionLockObserved === true, prefix + 'interaction-lock coverage was not proven');
  add(failures, renderer?.preserved?.pinnedLayoutObserved === true, prefix + 'pinned-layout coverage was not proven');

  const actionNames = new Set((renderer?.renderer?.actionLatencies || []).map(entry => String(entry?.name || '')));
  for (const name of REQUIRED_ACTIONS) add(failures, actionNames.has(name), prefix + 'missing action coverage: ' + name);
  add(failures, finite(renderer?.renderer?.longTasks?.p95Ms), prefix + 'renderer long-task p95 metric is missing');
  add(failures, finite(renderer?.renderer?.longTasks?.maxMs), prefix + 'renderer long-task maximum metric is missing');
  add(failures, Array.isArray(renderer?.browser?.samples) && renderer.browser.samples.length >= 2, prefix + 'renderer process samples are incomplete');

  const terminalCleanup = Object.values(renderer?.fixture?.postTerminalCleanup || {});
  add(failures, terminalCleanup.length === 3, prefix + 'three terminal cleanup records are required');
  add(failures, terminalCleanup.length === 3 && terminalCleanup.every(entry => entry?.aliveAfter30s === false), prefix + 'a terminal cleanup record is missing or failed');

  add(failures, launch?.fixture?.realDisposableGitWorktrees === true, prefix + 'real disposable Git worktrees were not exercised');
  add(failures, launch?.fixture?.realLinkedDependencyProvisioning === true, prefix + 'real dependency provisioning was not exercised');
  add(failures, finite(launch?.eventLoop?.sampleCount) && Number(launch.eventLoop.sampleCount) > 0, prefix + 'server event-loop samples are missing');
  add(failures, finite(launch?.eventLoop?.p95Ms), prefix + 'server event-loop p95 metric is missing');
  add(failures, Array.isArray(launch?.requests?.records) && launch.requests.records.length > 0, prefix + 'request accounting is missing');
  add(failures, launch?.requests?.outcomes && finite(launch.requests.outcomes.timedOut), prefix + 'request outcomes are incomplete');
  const assertionRows = Object.entries(launch?.assertions || {});
  add(failures, assertionRows.length >= 15, prefix + 'launch assertion table is incomplete');
  add(failures, assertionRows.length >= 15 && assertionRows.every(([, passed]) => passed === true), prefix + 'one or more launch assertions failed');

  add(failures, memory?.ok === true, prefix + 'memory authority is not PASS');
  add(failures, memory?.mode === (tier === 'C' ? 'release' : 'focused'), prefix + 'memory authority mode differs');
  add(failures, Number(memory?.cycles) >= Math.max(requirements.minimumCycles, 30), prefix + 'terminal/memory cycles are incomplete');
  add(failures, Array.isArray(memory?.failures) && memory.failures.length === 0, prefix + 'memory authority failures are missing or nonempty');
  add(failures, Array.isArray(memory?.metrics?.samples) && memory.metrics.samples.length >= Math.max(requirements.minimumCycles, 20), prefix + 'memory sample series is incomplete');
  const scenarios = new Set(Array.isArray(memory?.scenarios) ? memory.scenarios : []);
  for (const scenario of REQUIRED_MEMORY_SCENARIOS) add(failures, scenarios.has(scenario), prefix + 'missing terminal/memory scenario: ' + scenario);
}

export function validateQualificationEvidence(evidence, currentCandidate, {
  requiredTier = 'C',
} = {}) {
  const failures = [];
  add(failures, evidence && typeof evidence === 'object', 'qualification evidence is missing');
  if (!evidence || typeof evidence !== 'object') return { passed: false, failures };
  add(failures, evidence.schema === PERFORMANCE_QUALIFICATION_SCHEMA, 'qualification schema is unsupported');
  add(failures, evidence.fixture !== true, 'fixture evidence cannot authorize release');
  add(failures, evidence.tier === requiredTier, 'qualification tier is not ' + requiredTier);
  add(failures, evidence.status === 'PASS', 'qualification status is not PASS');
  add(failures, evidence.partial !== true, 'qualification is marked partial');
  add(failures, evidence.skipped !== true, 'qualification is marked skipped');
  add(failures, evidence.tierA?.passed === true, 'Tier A evidence is missing or failed');
  add(failures, evidence.tierA?.fixture !== true, 'fixture Tier A evidence cannot authorize release');
  const tierAChecks = new Map((Array.isArray(evidence.tierA?.checks) ? evidence.tierA.checks : [])
    .map(check => [String(check?.name || ''), check]));
  for (const name of REQUIRED_TIER_A_CHECKS) {
    add(failures, tierAChecks.get(name)?.passed === true, 'Tier A check is missing or failed: ' + name);
  }
  validateCandidateBinding(evidence.candidate, currentCandidate, failures, { requireClean: requiredTier === 'C' });
  add(failures, String(evidence?.tierA?.candidate?.head || '') === String(evidence?.candidate?.head || ''), 'Tier A Git HEAD differs from runtime evidence');
  add(failures, String(evidence?.tierA?.candidate?.sourceDigest || '') === String(evidence?.candidate?.sourceDigest || ''), 'Tier A covered-source digest differs from runtime evidence');
  add(failures, String(evidence?.tierA?.finalCandidate?.head || '') === String(evidence?.candidate?.head || ''), 'Tier A final Git HEAD differs from runtime evidence');
  add(failures, String(evidence?.tierA?.finalCandidate?.sourceDigest || '') === String(evidence?.candidate?.sourceDigest || ''), 'Tier A final covered-source digest differs from runtime evidence');
  add(failures, requiredTier !== 'C' || evidence?.tierA?.finalCandidate?.clean === true, 'Tier A final worktree was dirty');

  const expectedStarts = PERFORMANCE_TIERS[requiredTier]?.starts || [];
  const runs = Array.isArray(evidence.runs) ? evidence.runs : [];
  add(failures, runs.length === expectedStarts.length, 'cold/warm run set is incomplete');
  add(failures, runs[0]?.startMode === 'cold' && runs[1]?.startMode === 'warm', 'cold/warm runs are out of order');
  const coldRun = runs.find(run => run?.startMode === 'cold');
  const warmRun = runs.find(run => run?.startMode === 'warm');
  add(
    failures,
    Boolean(coldRun?.evidenceSha256)
      && warmRun?.predecessorEvidenceSha256 === coldRun?.evidenceSha256,
    'warm run is not chained to the successful cold-run evidence',
  );
  for (const startMode of expectedStarts) {
    const matching = runs.filter(run => run?.startMode === startMode);
    add(failures, matching.length === 1, 'exactly one ' + startMode + ' run is required');
    if (matching.length === 1) validateRun(matching[0], requiredTier, evidence.candidate, failures);
  }

  return {
    passed: failures.length === 0,
    failures,
    tier: requiredTier,
    candidateHead: currentCandidate?.head || null,
    sourceDigest: currentCandidate?.sourceDigest || null,
  };
}
