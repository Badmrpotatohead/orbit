// #8075: release health and attribution, called only by the existing alarm tick.
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from './managed-child-process.js';
import { writeJsonAtomic } from './utils/atomic-json.js';
import { bootstrapNativeDependencies, dependencyBootstrapIsVerified } from './modules/native-dependency-bootstrap.js';
import { cleanupReleaseWorktreeAsync, createIsolatedBuildEnvironment } from './modules/release-self-build.js';
import { resolveReleaseDependencyPlan } from './modules/release-dependency-plan.js';
import { resolveCiTestFiles } from '../scripts/release-test-gate.mjs';
import { log } from './logger.js';
import { orbitDir } from './paths.js';

const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATUS_PATH = join(orbitDir, 'nightly-release-check.json');
let running = false;
// #8455: from the scheduled time until the check finishes, the alarm owns new
// launches. `holding` covers the wait for rows already running; `running` covers
// the check itself. Both are read by the existing queue claim refusal.
let holding = false;
export function isNightlyReleaseCheckRunning(project) { return project === 'orbit' && (running || holding); }

// Longest wait for rows already running when the check is due. Measured basis:
// - the check itself is short: the last clean run (2026-10-18) took 79 s
//   (lastClean.verdict.durationMs = 79482 in ~/.orbit/nightly-release-check.json);
// - Orbit queue rows that finished in the 14 days to 2026-11-04 (n = 34,
//   completed + partial, started_at to completed_at) took p50 29 min, p75 48 min,
//   p90 105 min, max 164 min. A row already running when the hold begins has
//   only part of that left, so 60 minutes lets rows of typical length (up to
//   about p75) finish; only the long tail is still running at the cap.
// Past the cap the check runs anyway and records "ran with N runs active".
export const NIGHTLY_HOLD_CAP_MS = 60 * 60 * 1000;
export const NIGHTLY_RELEASE_DEFAULTS = Object.freeze({ enabled: true, time: '05:00' });

export function nightlyReleaseIsPrimary({ nodeId, nodes = [], settings = {} } = {}) {
  const primary = nodes.find(node => node.is_primary === true || node.isPrimary === true || node.primary === true);
  const primaryId = String(primary?.node_id || primary?.nodeId || settings.promptNumberAuthorityNodeId || '').trim().toLowerCase();
  return !!primaryId && primaryId === String(nodeId || '').trim().toLowerCase();
}

export function normalizeNightlyReleaseSettings(value = NIGHTLY_RELEASE_DEFAULTS) {
  if (!value || typeof value.enabled !== 'boolean' || !/^0[0-7]:[0-5]\d$/.test(value.time)) {
    throw new Error('Nightly release check requires enabled (boolean) and a local time before 08:00 (HH:MM).');
  }
  return { enabled: value.enabled, time: value.time };
}

export function readNightlyReleaseStatus(path = STATUS_PATH) {
  try {
    const status = JSON.parse(readFileSync(path, 'utf8'));
    return status && typeof status === 'object' && !Array.isArray(status) ? status : {};
  } catch { return {}; }
}

const failureKey = failure => `${failure.file}\0${failure.name}`;
const allFailures = verdict => [...(verdict.newFailures || []), ...(verdict.baselinedFailures || [])];

// Walk in ancestry order rather than assuming failures are monotonic. A fix
// followed by a regression must still name the first bad commit since clean.
export async function attributeNightlyFailures({ previousClean, commit, failures, git, replay }) {
  if (!previousClean?.commit || !failures.length) return { attributions: [], reason: 'no previous clean run' };
  const ancestor = await git(['merge-base', '--is-ancestor', previousClean.commit, commit], { allowFailure: true });
  if (ancestor.exitCode !== 0) return { attributions: [], reason: 'previous clean commit is outside current ancestry' };
  const files = [...new Set(failures.map(failure => failure.file))];
  const before = await replay(previousClean.commit, files);
  const alreadyPresent = new Set(allFailures(before).map(failureKey));
  const pending = new Map(failures.filter(failure => !alreadyPresent.has(failureKey(failure))).map(failure => [failureKey(failure), failure]));
  const history = await git(['rev-list', '--reverse', '--topo-order', '--ancestry-path', `${previousClean.commit}..${commit}`]);
  const attributions = [];
  for (const candidate of history.stdout.trim().split(/\s+/).filter(Boolean)) {
    if (!pending.size) break;
    const verdict = await replay(candidate, [...new Set([...pending.values()].map(failure => failure.file))]);
    const present = new Set(allFailures(verdict).map(failureKey));
    const introduced = [...pending].filter(([key]) => present.has(key));
    if (!introduced.length) continue;
    const subject = (await git(['show', '-s', '--format=%s', candidate])).stdout.trim();
    const promptNumber = subject.match(/\[Orbit\]\s+Prompt\s+#(\d+[a-z]?)/i)?.[1] || null;
    for (const [key, failure] of introduced) {
      attributions.push({ ...failure, commit: candidate, promptNumber, subject });
      pending.delete(key);
    }
  }
  return { attributions, alreadyPresent: failures.filter(failure => alreadyPresent.has(failureKey(failure))) };
}

// Fixed argv only; no shell, builds, queue writes or canonical npm operations.
export function runNightlyCommand(command, cwd, { env = process.env } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command.executable, command.args || [], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', exitCode => resolveRun({ exitCode, stdout, stderr }));
  });
}

export function createNightlyReleaseRunner({
  projectRoot,
  project = 'orbit',
  runCommand = runNightlyCommand,
  bootstrap = bootstrapNativeDependencies,
  gatePath = null,
} = {}) {
  const git = async (args, { allowFailure = false } = {}) => {
    const result = await runCommand({ executable: 'git', args }, projectRoot);
    if (!allowFailure && result.exitCode !== 0) throw new Error(result.stderr || result.stdout || `git ${args[0]} failed`);
    return result;
  };
  async function replay(commit, files = []) {
    const scratch = join(projectRoot, '.orbit', 'tmp');
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, 'nightly-release-'));
    const worktreePath = join(root, 'worktree');
    let added = false;
    try {
      await git(['worktree', 'add', '--detach', worktreePath, commit]);
      added = true;
      if (files.length) {
        const manifest = JSON.parse(readFileSync(join(worktreePath, 'package.json'), 'utf8'));
        const existing = resolveCiTestFiles(worktreePath, manifest);
        files = files.filter(file => existing.includes(file));
        // A failure in a newly added file did not exist before that file.
        if (!files.length) return { newFailures: [], baselinedFailures: [] };
      }
      const env = createIsolatedBuildEnvironment({ buildRoot: root, buildId: 'nightly-release-check', projectRoot, project });
      // Inherited Dispatch attribution must never relabel a manual/nightly run.
      delete env.ORBIT_RELEASE_TEST_SOURCE_COMMIT;
      delete env.NODE_TEST_CONTEXT;
      const plan = resolveReleaseDependencyPlan({ worktreePath, project, targetId: 'nightly-release-check', targetConfig: { kind: 'package' } });
      const evidence = await bootstrap({ worktreePath, projectRoot, buildId: 'nightly-release-check', env, runCommand, plan });
      if (!dependencyBootstrapIsVerified(evidence)) throw new Error('Nightly dependency bootstrap did not verify the Dispatch dependency contract.');
      const resultPath = join(root, 'verdict.json');
      const script = gatePath || (files.length ? join(SOURCE_ROOT, 'scripts', 'release-test-gate.mjs') : join(worktreePath, 'scripts', 'release-test-gate.mjs'));
      const result = await runCommand({ executable: 'node', args: [script, '--repo-root', worktreePath, '--result-out', resultPath, ...files.flatMap(file => ['--file', file])] }, worktreePath, { env });
      let verdict;
      try { verdict = JSON.parse(readFileSync(resultPath, 'utf8')); }
      catch { throw new Error(`Release gate produced no verdict: ${result.stderr || result.stdout}`); }
      if (verdict.wedgedBatches?.length || !verdict.files || verdict.passed + verdict.failed === 0) {
        throw new Error(`Release gate could not measure tests: ${(verdict.problems || []).join('; ')}`);
      }
      return verdict;
    } finally {
      // Removal failure is surfaced and evidence retained; never hide a leaked
      // registered worktree by deleting its directory behind Git's back.
      if (added) {
        const cleanup = await cleanupReleaseWorktreeAsync({ worktreePath, buildRoot: root });
        if (!cleanup.ok) throw new Error(`Nightly worktree cleanup failed: ${cleanup.error}`);
      } else rmSync(root, { recursive: true, force: true });
    }
  }
  return async ({ previousClean, attribute = true, remote = 'origin', branch = 'master' } = {}) => {
    await git(['fetch', remote, branch]);
    const commit = (await git(['rev-parse', `${remote}/${branch}`])).stdout.trim();
    let verdict;
    try { verdict = await replay(commit); }
    catch (error) { error.nightlyCommit = commit; throw error; }
    let attribution = { attributions: [] };
    if (attribute && !verdict.ok) {
      try { attribution = await attributeNightlyFailures({ previousClean, commit, failures: verdict.newFailures, git, replay }); }
      catch (error) { attribution = { attributions: [], reason: `attribution unavailable: ${error.message}` }; }
    }
    return { commit, verdict, state: verdict.ok ? 'passing' : 'failing', failingTests: verdict.newFailures, ...attribution, problems: verdict.problems };
  };
}

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

// One formatter for the Dispatch card, the HTTP status, logs and Needs You.
// `kind` is passing | failing | couldnt_run | running | waiting | none. A state
// that cannot be classified is reported as "Couldn't run", never as passing.
export function releaseHealth(result) {
  if (!result) return { kind: 'none', text: 'Release tests: no result yet', at: null };
  const at = result.completedAt || result.startedAt || null;
  const hash = result.commit ? String(result.commit).slice(0, 7) : 'unknown commit';
  const active = Number(result.ranWithActiveRuns || result.activeRuns || 0);
  const suffix = result.ranWithActiveRuns > 0 && result.state !== 'running' ? ` (ran with ${plural(active, 'run')} active)` : '';
  if (result.state === 'passing') return { kind: 'passing', text: `Release tests passing on ${hash}${suffix}`, at };
  if (result.state === 'running') return { kind: 'running', text: 'Release tests running now', at };
  if (result.state === 'waiting') {
    return { kind: 'waiting', text: `Release tests waiting for ${plural(active, 'running prompt')} to finish`, at };
  }
  if (result.state === 'failing') {
    const count = (result.failingTests || []).length;
    const prompts = [...new Set((result.attributions || []).map(item => item.promptNumber).filter(Boolean))];
    const first = prompts.length ? `, first broken by ${prompts.map(number => `#${number}`).join(', ')}` : '';
    return { kind: 'failing', text: `${count ? `${count} failing` : 'Release tests failing'} on ${hash}${first}${suffix}`, at };
  }
  const reason = result.error || (result.state === 'skipped' ? `skipped, ${result.reason || 'no reason recorded'}` : result.reason) || 'no reason recorded';
  return { kind: 'couldnt_run', text: `Couldn't run: ${reason}`, at };
}

export function nightlyReleaseStatusLine(result) {
  const health = releaseHealth(result);
  if (health.kind === 'failing') {
    const files = [...new Set((result.failingTests || []).map(item => item.file))];
    return files.length ? `${health.text} (${files.join(', ')})` : health.text;
  }
  return health.text;
}

export function nightlyReleaseNeedsYouWarning(status) {
  const result = status?.latestCheck;
  const unmeasured = result?.state === 'unmeasured';
  if (result?.state !== 'failing' && !unmeasured) return null;
  return {
    key: 'nightly-release-check', policyKey: 'nightly-release-check', conditionId: 'nightly-release-check',
    project: 'orbit', kind: 'release_test_failure',
    title: unmeasured ? "Nightly release check couldn't run" : 'Nightly release tests need a fix',
    reason: nightlyReleaseStatusLine(result), createdAt: result.completedAt,
    actions: [{ type: 'review-release-tests', conditionId: 'nightly-release-check', primary: true }],
    userDecision: unmeasured ? 'Review why the release tests could not be measured before the next release.'
      : 'Review the failing tests and attributed commit before the next release.',
    whatOrbitIsDoing: 'Orbit will check again on the next night.',
    metadata: result,
  };
}

// An explicit "Run release tests" updates the same status the nightly check
// writes, so the Dispatch card has one line. Orbit's own project only.
export async function recordManualReleaseCheck(result, {
  error = null, node = null, now = new Date(),
  readStatus = readNightlyReleaseStatus,
  writeStatus = status => writeJsonAtomic(STATUS_PATH, status),
} = {}) {
  const status = await readStatus();
  const previous = status.latestCheck;
  const entry = error
    ? { state: 'unmeasured', commit: result?.commit || null, failingTests: [], attributions: [], error: String(error) }
    : { ...result, source: 'manual', node };
  // A manual run does not attribute; keep the nightly blame for the same commit.
  if (!error && entry.state === 'failing' && !entry.attributions?.length && previous?.commit === entry.commit) {
    entry.attributions = previous.attributions || [];
  }
  entry.completedAt = now.toISOString();
  const next = { ...status, latest: entry, latestCheck: entry, lastClean: entry.state === 'passing' ? entry : status.lastClean };
  await writeStatus(next);
  return { status: next, health: releaseHealth(entry) };
}

export function createNightlyReleaseOccurrence({
  isPrimary, activeRunCount, run,
  readStatus = readNightlyReleaseStatus,
  writeStatus = status => writeJsonAtomic(STATUS_PATH, status),
  logger = log,
  onUpdate = () => {},
  holdCapMs = NIGHTLY_HOLD_CAP_MS,
} = {}) {
  return async (settings, date) => {
    const alarm = normalizeNightlyReleaseSettings(settings?.nightlyReleaseCheck);
    if (!alarm.enabled || !await isPrimary()) {
      if (!running) holding = false;
      return false;
    }
    const minutes = date.getHours() * 60 + date.getMinutes();
    const [hour, minute] = alarm.time.split(':').map(Number);
    if (minutes < hour * 60 + minute) return false;
    const key = [date.getFullYear(), date.getMonth() + 1, date.getDate()].join('-');
    const status = await readStatus();
    if (status.occurrence === key) {
      if (!running) holding = false;
      return false;
    }
    if (running) return false;
    // The hold is set before the count so no launch can slip between them; the
    // queue claim refuses every launch while it is set. The count is a
    // synchronous read on the existing scheduler tick; no timer is added.
    holding = true;
    let keepHolding = false;
    try {
      const active = Number(activeRunCount());
      const since = status.hold?.occurrence === key ? Date.parse(status.hold.since) : date.getTime();
      if (active > 0 && date.getTime() - since < holdCapMs) {
        keepHolding = true;
        if (status.hold?.occurrence !== key || status.hold.activeRuns !== active) {
          const sinceIso = new Date(since).toISOString();
          const waiting = { ...status, hold: { occurrence: key, since: sinceIso, activeRuns: active },
            latest: { state: 'waiting', activeRuns: active, startedAt: sinceIso } };
          await writeStatus(waiting);
          onUpdate(waiting);
          logger(`[nightly-release-check] holding new launches; waiting for ${plural(active, 'running prompt')} to finish`);
        }
        return false;
      }
      running = true;
      // Persist admission before launching; a restart cannot double-run tonight.
      const started = { ...status, occurrence: key, hold: null,
        latest: { state: 'running', startedAt: date.toISOString(), ...(active > 0 ? { ranWithActiveRuns: active } : {}) } };
      await writeStatus(started);
      onUpdate(started);
      logger(`[nightly-release-check] started: isolated origin/master release gate${active > 0 ? ` (ran with ${plural(active, 'run')} active)` : ''}`);
      let result;
      try { result = await run({ previousClean: status.lastClean }); }
      // The gate could not measure tests: its own state, never a pass.
      catch (error) { result = { state: 'unmeasured', commit: error.nightlyCommit || null, failingTests: [], attributions: [], error: error.message }; }
      if (active > 0) result.ranWithActiveRuns = active;
      result.completedAt = new Date().toISOString();
      const completed = { ...status, occurrence: key, hold: null, latest: result, latestCheck: result,
        lastClean: result.state === 'passing' ? result : status.lastClean };
      await writeStatus(completed);
      onUpdate(completed);
      logger(`[nightly-release-check] ${result.state}: ${nightlyReleaseStatusLine(result)}`);
      return true;
    } finally {
      running = false;
      if (!keepHolding) holding = false;
    }
  };
}
