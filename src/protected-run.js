import {
  chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import { execFileSync, spawnSync } from './instrumented-child-process.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isQueueChurnPath, protectedHooksDir, protectedLineageDir, protectedRunsDir, quarantinedCommitsDir, repositorySnapshotsDir } from './paths.js';
import { normalizeStagedPatch } from './staged-patch.js';
import { scanForSecrets } from './apollo/secret-scan.js';
import { assessCommitContaminationEvidence, CONTAMINATION_EVIDENCE_STATES } from './commit-contamination-evidence.js';

export const PROTECTED_RUN_SCHEMA_VERSION = 1;
export const PROTECTED_RUN_TTL_MS = 24 * 60 * 60 * 1000;
export const CONTAMINATED_COMMIT_MESSAGE = 'A commit was created outside Orbit’s safety check and included unrelated work. Orbit did not mark it shipped. No files or history were changed automatically. The project is paused for recovery.';
export const COMMIT_BOUNDARY_MODES = Object.freeze({
  ISOLATED_INDEX: 'isolated-index-v1',
  SHARED_INDEX_GUARD: 'shared-index-guard-v1',
});

// ── #5059 — Explicit protected-run attempt state machine ─────────────────────
// One protected run -> many guarded attempts -> zero or one CONFIRMED safe task
// commit. A BLOCKED attempt is EVIDENCE, not consumption. Permanent consumption
// happens only when Orbit ties a validated staged patch to the actual resulting
// commit. The old ACTIVE/GUARD_VALIDATED/GUARD_BLOCKED `status` field collapsed
// "validated" and "consumed" and made the FIRST block permanently lock the token.
//
//   ACTIVE            -> VALIDATING           (claim, atomic compare-and-set)
//   VALIDATING        -> BLOCKED_RETRYABLE    (non-SAFE decision)
//   VALIDATING        -> VALIDATED_SAFE        (SAFE decision, NOT yet consumed)
//   BLOCKED_RETRYABLE -> VALIDATING            (retry, atomic claim)
//   BLOCKED_RETRYABLE -> TERMINAL_BLOCKED      (cap/rule hit)
//   VALIDATED_SAFE    -> COMMIT_CONFIRMED      (commit hash tied to validated patch)
//   COMMIT_CONFIRMED  -> CONSUMED
export const ATTEMPT_STATES = Object.freeze({
  ACTIVE: 'ACTIVE',
  VALIDATING: 'VALIDATING',
  BLOCKED_RETRYABLE: 'BLOCKED_RETRYABLE',
  VALIDATED_SAFE: 'VALIDATED_SAFE',
  COMMIT_CONFIRMED: 'COMMIT_CONFIRMED',
  CONSUMED: 'CONSUMED',
  TERMINAL_BLOCKED: 'TERMINAL_BLOCKED',
  QUARANTINED: 'QUARANTINED',
});

// Legacy `status` projection. The rest of Orbit (cleanup, finalization reads,
// dashboard) still keys on the old vocabulary; keep it a pure mirror of the
// authoritative attemptState so nothing downstream forks the model (#5004).
const LEGACY_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  VALIDATING: 'ACTIVE',
  BLOCKED_RETRYABLE: 'GUARD_BLOCKED',
  VALIDATED_SAFE: 'GUARD_VALIDATED',
  COMMIT_CONFIRMED: 'COMMIT_VALIDATED',
  CONSUMED: 'COMMIT_VALIDATED',
  TERMINAL_BLOCKED: 'GUARD_BLOCKED',
  QUARANTINED: 'QUARANTINED',
});

// Reverse map for artifacts written before attemptState existed (schema v1 rows
// carry only `status`). Never trust a missing attemptState as ACTIVE blindly.
const LEGACY_STATUS_TO_ATTEMPT = Object.freeze({
  ACTIVE: 'ACTIVE',
  GUARD_VALIDATED: 'VALIDATED_SAFE',
  GUARD_BLOCKED: 'BLOCKED_RETRYABLE',
  ORIGINAL_HOOK_BLOCKED: 'BLOCKED_RETRYABLE',
  COMMIT_VALIDATED: 'CONSUMED',
  QUARANTINED: 'QUARANTINED',
});

// States a fresh guarded attempt may legitimately claim from. A read of any other
// state fails closed (TOKEN_REPLAYED). VALIDATED_SAFE reads as resolvable so a
// post-validation commit failure never looks "used up" — the retry claim path
// reconciles it. VALIDATING is in-flight and NOT readable/claimable except via the
// owner-aware stale-recovery path (a live validation must never be stolen).
const READ_RESOLVABLE = new Set(['ACTIVE', 'BLOCKED_RETRYABLE', 'VALIDATED_SAFE']);
const CLAIMABLE = new Set(['ACTIVE', 'BLOCKED_RETRYABLE']);

// Anti-bypass caps. THREAT MODEL: a blocked attempt NEVER lets an unsafe commit
// through — the guard already rejected it. These caps exist ONLY to stop a
// pathological retry loop, not to stop bypass. Legitimate agents may need several
// corrections, so the generic cap is generous; identical repeated contamination
// (the same rejected paths + classification) terminalizes FASTER because a loop
// that keeps re-staging the exact same unrelated work will never converge.
const DEFAULT_BLOCK_CAP = 8;
const DEFAULT_SAME_CONTAMINATION_CAP = 3;
const MAX_ATTEMPT_RECORDS = 50;
const LOCK_LEASE_MS = 10 * 60 * 1000;

// Stable per-process identity so a lock can name a provably-live owner. A killed
// guard leaves a lock whose pid is dead on THIS host; a different host cannot be
// proven dead, so only lease expiry (plus non-liveness) recovers it.
const PROCESS_NONCE = randomUUID();
const HOST_ID = (() => { try { return hostname(); } catch { return 'unknown-host'; } })();

const sha256 = value => createHash('sha256').update(value).digest('hex');
const stableValue = value => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  return value;
};
const stable = value => JSON.stringify(stableValue(value));
export function canonicalRepositoryRoot(repositoryRoot) {
  const resolved = resolve(repositoryRoot);
  return (realpathSync.native || realpathSync)(resolved);
}

const normalizedRoot = value => canonicalRepositoryRoot(value).replace(/[\\/]+$/, '').toLowerCase();
const repositoryIdentityForRoot = value => sha256(Buffer.from(normalizedRoot(value)));

function assertSameRepositoryRoot(recordedRoot, currentRoot) {
  const recorded = canonicalRepositoryRoot(recordedRoot);
  const current = canonicalRepositoryRoot(currentRoot);
  if (repositoryIdentityForRoot(recorded) !== repositoryIdentityForRoot(current)) {
    throw Object.assign(
      new Error(`Protected run token belongs to another repository (recorded root: ${recorded}; current Git root: ${current})`),
      { code: 'TOKEN_CROSS_REPOSITORY', recordedRoot: recorded, currentRoot: current },
    );
  }
  return current;
}

function envInt(name, fallback) {
  const parsed = Number.parseInt(String(process.env[name] ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const normalizeGuardPath = value => String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/');

export function isBookkeepingOnlyCommit(paths = []) {
  const normalized = [...new Set((paths || []).map(normalizeGuardPath).filter(Boolean))];
  if (!normalized.length) return false;
  return normalized.every(path =>
    /^COMPLETION_LOG(?:\.[^/]+)?$/i.test(path)
    || /^context\/audits\/.+/i.test(path)
    || /^context\/handoffs\/.+/i.test(path)
    || /^orbit-mobile\/dist\/.+/i.test(path)
    || /^\.gitattributes$/i.test(path));
}

function claimedPathsFromState(state) {
  return new Set([
    ...(Array.isArray(state?.claimedPaths) ? state.claimedPaths : []),
    ...(Array.isArray(state?.outcomePaths) ? state.outcomePaths : []),
  ].map(normalizeGuardPath).filter(Boolean));
}

function stateCanOwnFiles(state) {
  const attemptState = attemptStateOf(state);
  return !['CONSUMED', 'TERMINAL_BLOCKED', 'QUARANTINED'].includes(attemptState)
    && state?.status !== 'COMMIT_VALIDATED';
}

function resolveCaps(overrides = {}) {
  return {
    blockCap: Number.isFinite(Number(overrides.blockCap)) && Number(overrides.blockCap) > 0
      ? Number(overrides.blockCap) : envInt('ORBIT_GUARD_BLOCK_CAP', DEFAULT_BLOCK_CAP),
    sameContaminationCap: Number.isFinite(Number(overrides.sameContaminationCap)) && Number(overrides.sameContaminationCap) > 0
      ? Number(overrides.sameContaminationCap) : envInt('ORBIT_GUARD_SAME_CONTAMINATION_CAP', DEFAULT_SAME_CONTAMINATION_CAP),
  };
}

function ensurePrivateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch { /* Windows ACLs are inherited. */ }
}

function atomicJson(path, value) {
  ensurePrivateDir(dirname(path));
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(temp, 0o600); } catch { /* best effort on Windows */ }
  try { rmSync(path, { force: true }); } catch { /* absent */ }
  renameSync(temp, path);
  try { chmodSync(path, 0o600); } catch { /* best effort on Windows */ }
}

function git(root, args, opts = {}) {
  const { input = undefined, allowFailure = false, env = {} } = opts;
  try {
    const childEnv = { ...process.env, ...env };
    for (const [key, value] of Object.entries(childEnv)) {
      if (value == null) delete childEnv[key];
    }
    return execFileSync('git', args, {
      cwd: root, env: childEnv, input, encoding: 'utf8', windowsHide: true,
      maxBuffer: 64 * 1024 * 1024, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', allowFailure ? 'pipe' : 'inherit'],
    });
  } catch (error) {
    if (allowFailure) return '';
    throw error;
  }
}

function parseNameStatusZ(output) {
  const fields = String(output || '').split('\0').filter(Boolean);
  const rows = [];
  for (let index = 0; index < fields.length; index += 1) {
    const token = fields[index];
    const tab = token.indexOf('\t');
    const status = tab >= 0 ? token.slice(0, tab) : token;
    const firstPath = tab >= 0 ? token.slice(tab + 1) : fields[++index];
    if (!firstPath) continue;
    if (/^[RC]/.test(status)) rows.push({ status, oldPath: firstPath, path: fields[++index] });
    else rows.push({ status, path: firstPath });
  }
  return rows.filter(row => row.path);
}

function parseHeadTreeZ(output) {
  const entries = new Map();
  for (const field of String(output || '').split('\0').filter(Boolean)) {
    const match = field.match(/^(\d{6}) \w+ ([0-9a-f]{40,64})\t([\s\S]+)$/);
    if (match) entries.set(match[3].replace(/\\/g, '/'), { mode: match[1], blob: match[2] });
  }
  return entries;
}

function stagedPatchForGuard(root, env, treeHash, deadline = {}) {
  const patch = git(root, ['diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-color'], { env, ...deadline });
  return normalizeStagedPatch(patch, { treeHash });
}

// A shared index can retain a staged deletion after the deleting run has already
// committed. When the file is present again and its filtered worktree blob is
// exactly HEAD's blob, that deletion cannot represent current work. Clear only
// this narrow residue before attribution so it cannot contaminate later runs.
function clearStaleStagedDeletions(root, env, deadline = {}) {
  const rows = parseNameStatusZ(git(root, ['diff', '--cached', '--name-status', '-z'], { env, ...deadline }));
  if (!rows.some(row => row.status[0] === 'D')) return { cleared: [], rows };
  const headEntries = parseHeadTreeZ(git(root, ['ls-tree', '-rz', 'HEAD'], {
    env: { ...env, GIT_INDEX_FILE: null }, allowFailure: true, ...deadline,
  }));
  const rootPath = resolve(root);
  const cleared = [];
  for (const row of rows) {
    if (row.status[0] !== 'D') continue;
    const path = row.path.replace(/\\/g, '/');
    const head = headEntries.get(path);
    const worktreePath = resolve(rootPath, path);
    if (!head || (worktreePath !== rootPath && !worktreePath.startsWith(`${rootPath}/`) && !worktreePath.startsWith(`${rootPath}\\`)) || !existsSync(worktreePath)) continue;
    const worktreeBlob = git(root, ['hash-object', `--path=${path}`, '--', path], { allowFailure: true, ...deadline }).trim();
    if (!worktreeBlob || worktreeBlob !== head.blob) continue;
    git(root, ['reset', '-q', 'HEAD', '--', path], { env, ...deadline });
    const entry = { code: 'STALE_STAGED_DELETION_CLEARED', path };
    cleared.push(entry);
    console.error(`${entry.code} path=${path}`);
  }
  const remainingRows = cleared.length
    ? parseNameStatusZ(git(root, ['diff', '--cached', '--name-status', '-z'], { env, ...deadline }))
    : rows;
  return { cleared, rows: remainingRows };
}

function isProcessAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try { process.kill(numeric, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; } // exists but not signalable => alive
}

export function tokenIdentifier(token) { return sha256(Buffer.from(String(token || ''), 'utf8')); }
const statePath = (tokenId, stateDir = protectedRunsDir) => join(stateDir, `${tokenId}.json`);

function protectedPayload(state) {
  const copy = { ...state };
  delete copy.integrity;
  return copy;
}

function sealState(state) {
  const payload = protectedPayload(state);
  return { ...payload, integrity: { algorithm: 'sha256', hash: sha256(Buffer.from(stable(payload), 'utf8')) } };
}

function writeState(state, stateDir = protectedRunsDir) {
  atomicJson(statePath(state.tokenId, stateDir), sealState(state));
  return state;
}

function readStateById(tokenId, stateDir = protectedRunsDir) {
  if (!/^[0-9a-f]{64}$/.test(String(tokenId || ''))) throw Object.assign(new Error('Invalid protected run identifier'), { code: 'TOKEN_TAMPERED' });
  const path = statePath(tokenId, stateDir);
  if (!existsSync(path)) throw Object.assign(new Error('Unknown protected run token'), { code: 'TOKEN_UNKNOWN' });
  const state = JSON.parse(readFileSync(path, 'utf8'));
  const payload = protectedPayload(state);
  if (state.schemaVersion !== PROTECTED_RUN_SCHEMA_VERSION || state.tokenId !== tokenId
      || state.integrity?.hash !== sha256(Buffer.from(stable(payload), 'utf8'))) {
    throw Object.assign(new Error('Protected run state failed integrity validation'), { code: 'TOKEN_TAMPERED' });
  }
  return state;
}

// The authoritative attempt state, tolerant of pre-#5059 artifacts that stored
// only `status`. Never guesses ACTIVE for an unknown status.
function attemptStateOf(state) {
  if (state.attemptState && Object.prototype.hasOwnProperty.call(ATTEMPT_STATES, state.attemptState)) return state.attemptState;
  return LEGACY_STATUS_TO_ATTEMPT[state.status] || 'ACTIVE';
}

function setAttemptState(state, next, extra = {}) {
  if (!Object.prototype.hasOwnProperty.call(ATTEMPT_STATES, next)) throw new Error(`Invalid attempt state: ${next}`);
  state.attemptState = next;
  state.status = LEGACY_STATUS[next] || state.status;
  Object.assign(state, extra);
  return state;
}

// ── Per-lineage anti-bypass ledger (item 6) ─────────────────────────────────
// Tracked at the ROOT QUEUE LINEAGE, not the per-attempt token, so a fallback or
// relaunch with a fresh token inherits (and cannot reset) the contamination
// history. A fresh token starts ACTIVE but the lineage cap still governs it.
const lineagePath = (lineageId, lineageDir = protectedLineageDir) =>
  join(lineageDir, `${sha256(Buffer.from(String(lineageId || 'unknown'), 'utf8'))}.json`);

function readLineage(lineageId, lineageDir = protectedLineageDir) {
  const path = lineagePath(lineageId, lineageDir);
  if (!existsSync(path)) return { schemaVersion: 1, lineageId: String(lineageId), consecutiveBlocked: 0, fingerprints: {}, terminalBlocked: false, updatedAt: null };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    const payload = { ...parsed }; delete payload.integrity;
    if (parsed.integrity?.hash !== sha256(Buffer.from(stable(payload), 'utf8'))) {
      // Tampered/corrupt ledger fails toward SAFETY, not bypass: treat as already terminal.
      return { schemaVersion: 1, lineageId: String(lineageId), consecutiveBlocked: 0, fingerprints: {}, terminalBlocked: true, updatedAt: null, corrupt: true };
    }
    return parsed;
  } catch {
    return { schemaVersion: 1, lineageId: String(lineageId), consecutiveBlocked: 0, fingerprints: {}, terminalBlocked: true, updatedAt: null, corrupt: true };
  }
}

function writeLineage(ledger, lineageDir = protectedLineageDir) {
  const payload = { ...ledger }; delete payload.integrity; delete payload.corrupt;
  atomicJson(lineagePath(ledger.lineageId, lineageDir), { ...payload, integrity: { algorithm: 'sha256', hash: sha256(Buffer.from(stable(payload), 'utf8')) } });
  return ledger;
}

function contaminationFingerprint(rejectedPaths = [], classifications = []) {
  const paths = [...new Set((rejectedPaths || []).map(String).filter(Boolean))].sort();
  const cls = (classifications || []).map(item => `${item?.path || ''}:${item?.classification || ''}`).sort();
  return sha256(Buffer.from(`${paths.join(' ')}||${cls.join(' ')}`, 'utf8')).slice(0, 32);
}

// Record ONE blocked attempt against the lineage and decide terminality. Returns
// { terminal, reason, consecutiveBlocked, sameContamination }.
function recordLineageBlock({ lineageId, fingerprint, caps, lineageDir = protectedLineageDir }) {
  const ledger = readLineage(lineageId, lineageDir);
  if (ledger.terminalBlocked) return { terminal: true, reason: ledger.corrupt ? 'LINEAGE_LEDGER_CORRUPT' : 'LINEAGE_CAP_EXHAUSTED', consecutiveBlocked: ledger.consecutiveBlocked, sameContamination: ledger.fingerprints[fingerprint] || 0 };
  ledger.consecutiveBlocked = Number(ledger.consecutiveBlocked || 0) + 1;
  ledger.fingerprints = ledger.fingerprints || {};
  ledger.fingerprints[fingerprint] = Number(ledger.fingerprints[fingerprint] || 0) + 1;
  const sameContamination = ledger.fingerprints[fingerprint];
  let terminal = false; let reason = null;
  if (sameContamination >= caps.sameContaminationCap) { terminal = true; reason = 'IDENTICAL_CONTAMINATION_REPEATED'; }
  else if (ledger.consecutiveBlocked >= caps.blockCap) { terminal = true; reason = 'BLOCK_CAP_EXHAUSTED'; }
  ledger.terminalBlocked = terminal;
  ledger.updatedAt = new Date().toISOString();
  writeLineage(ledger, lineageDir);
  return { terminal, reason, consecutiveBlocked: ledger.consecutiveBlocked, sameContamination };
}

// A SAFE consume is the ONLY thing that resets the consecutive-blocked counter
// (item 3) and clears the lineage cap.
function resetLineageOnConsume(lineageId, lineageDir = protectedLineageDir) {
  const ledger = readLineage(lineageId, lineageDir);
  if (ledger.corrupt) return ledger; // never resurrect a tampered ledger on a mismatch
  ledger.consecutiveBlocked = 0;
  ledger.fingerprints = {};
  ledger.terminalBlocked = false;
  ledger.lastConsumedAt = new Date().toISOString();
  ledger.updatedAt = ledger.lastConsumedAt;
  return writeLineage(ledger, lineageDir);
}

export function readLineageLedger(lineageId, { lineageDir = protectedLineageDir } = {}) {
  return readLineage(lineageId, lineageDir);
}

function hookScript(nodePath, guardPath) {
  const q = value => String(value).replace(/\\/g, '/').replace(/'/g, `'\\''`);
  return `#!/bin/sh\nexec '${q(nodePath)}' '${q(guardPath)}' \"$@\"\n`;
}

// Commit hooks run in fresh Node processes. Pointing them at the live source
// tree lets another prompt expose a half-written guard refactor to every active
// run. Snapshot the small relative-import graph instead, so a run validates
// with the exact guard runtime that existed when the run was provisioned.
function snapshotGuardRuntime(entryPaths, hookDir) {
  const entries = entryPaths.map(value => resolve(value));
  const sourceRoot = dirname(entries[0]);
  const runtimeDir = join(hookDir, 'runtime');
  ensurePrivateDir(runtimeDir);
  // secret-scan loads redact.js as data through fs rather than an import, so it
  // must be part of the immutable runtime snapshot explicitly.
  const pending = [...entries, join(sourceRoot, 'redact.js')].filter(existsSync);
  const copied = new Set();
  const dependencyPattern = /(?:\bfrom\s*|\bimport\s*)["'](\.[^"']+)["']|new\s+URL\(\s*["'](\.[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;

  while (pending.length) {
    const sourcePath = pending.pop();
    if (copied.has(sourcePath)) continue;
    const relativePath = sourcePath.slice(sourceRoot.length + 1).replace(/\\/g, '/');
    if (!relativePath || relativePath.startsWith('../') || isAbsolute(relativePath)) {
      throw new Error(`Protected guard dependency escapes its source root: ${sourcePath}`);
    }
    const source = readFileSync(sourcePath, 'utf8');
    const destination = join(runtimeDir, ...relativePath.split('/'));
    ensurePrivateDir(dirname(destination));
    writeFileSync(destination, source, { encoding: 'utf8', mode: 0o600 });
    copied.add(sourcePath);

    for (const match of source.matchAll(dependencyPattern)) {
      const specifier = match[1] || match[2];
      if (!specifier) continue;
      const dependency = resolve(dirname(sourcePath), specifier);
      if (existsSync(dependency)) pending.push(dependency);
    }
  }

  writeFileSync(join(runtimeDir, 'package.json'), '{"type":"module"}\n', { encoding: 'utf8', mode: 0o600 });
  return entries.map(entry => join(runtimeDir, entry.slice(sourceRoot.length + 1)));
}

function executableOnPath(command) {
  if (isAbsolute(command) && existsSync(command)) return resolve(command);
  const pathValue = process.env.PATH || process.env.Path || '';
  const extensions = process.platform === 'win32'
    ? ['.exe', '.com', '.cmd', '.bat', '']
    : [''];
  for (const directory of String(pathValue).split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = resolve(directory, `${command}${extension}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error(`Could not resolve ${command} on PATH`);
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function createProtectedGitWrapper({ hookDir, indexPath }) {
  const wrapperDir = join(hookDir, 'bin');
  ensurePrivateDir(wrapperDir);
  const gitExecutable = executableOnPath('git');
  if (process.platform === 'win32') {
    const wrapperPath = join(wrapperDir, 'git.cmd');
    writeFileSync(wrapperPath, [
      '@echo off',
      'setlocal',
      `set "GIT_INDEX_FILE=${indexPath}"`,
      `"${gitExecutable}" %*`,
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n'), { encoding: 'utf8', mode: 0o700 });
    return { wrapperDir, wrapperPath, gitExecutable };
  }
  const wrapperPath = join(wrapperDir, 'git');
  writeFileSync(wrapperPath, [
    '#!/bin/sh',
    `export GIT_INDEX_FILE=${shellSingleQuote(indexPath)}`,
    `exec ${shellSingleQuote(gitExecutable)} "$@"`,
    '',
  ].join('\n'), { encoding: 'utf8', mode: 0o700 });
  try { chmodSync(wrapperPath, 0o700); } catch { /* best effort */ }
  return { wrapperDir, wrapperPath, gitExecutable };
}

// #5812 — auto-salvage has a deliberately narrower ownership rule than the
// protected commit guard: every candidate must be a whole path this run claimed
// and no live/recent competing run may claim that path.  This is intentionally
// not a hunk merger; any ambiguity remains stranded for a human to split.
export function evaluateWholeFileAutoSalvage({ queueRowId, repositoryRoot, candidatePaths = [], stateDir = protectedRunsDir } = {}) {
  const candidates = [...new Set(candidatePaths.map(normalizeGuardPath).filter(Boolean))].sort();
  if (!queueRowId || !repositoryRoot || !candidates.length) {
    return { ok: false, reason: 'missing-whole-file-candidates', candidates };
  }
  const own = findProtectedRunForRow(queueRowId, { stateDir });
  if (!own) return { ok: false, reason: 'missing-run-ownership-audit', candidates };
  const ownClaims = claimedPathsFromState(own);
  const unclaimed = candidates.filter(path => !ownClaims.has(path));
  if (unclaimed.length) return { ok: false, reason: 'candidate-not-claimed-by-run', candidates, unclaimed };
  const boundary = evaluateFileLevelCommitBoundary({
    queueRowId,
    candidatePaths: candidates,
    activeStates: activeFileClaimStates(repositoryRoot, stateDir, queueRowId, candidates),
  });
  if (!boundary.ok) {
    return { ok: false, reason: 'whole-file-attribution-ambiguous', candidates, conflicts: boundary.conflicts };
  }
  return { ok: true, candidates, claimedPaths: [...ownClaims].sort() };
}

function activeFileClaimStates(repositoryRoot, stateDir, queueRowId, candidatePaths = []) {
  if (!existsSync(stateDir)) return [];
  const identity = repositoryIdentityForRoot(repositoryRoot);
  const states = [];
  for (const name of readdirSync(stateDir).filter(value => /^[0-9a-f]{64}\.json$/.test(value))) {
    try {
      const state = readStateById(name.slice(0, -5), stateDir);
      if (repositoryIdentityForRoot(state.repositoryRoot) !== identity || Number(state.queueRowId) === Number(queueRowId)) continue;
      if (stateCanOwnFiles(state)) states.push(state);
    } catch {
      // A corrupt active ledger is not safe to ignore. Represent it as a
      // repository-wide conflict so source commits fail closed.
      states.push({ queueRowId: -1, attemptState: 'ACTIVE', claimedPaths: [...candidatePaths] });
    }
  }
  return states;
}

// ── Owner-aware lock (item 4) ────────────────────────────────────────────────
// Lock metadata names a provable owner so recovery is never age-only. Acquisition
// and recovery are atomic: exclusive create, then rename-based compare-and-delete
// keyed on the observed lock nonce — never a blind unlink of a stale-LOOKING file.
function lockMeta(runTokenId) {
  return { pid: process.pid, processNonce: PROCESS_NONCE, host: HOST_ID, runTokenId, lockNonce: randomUUID(), acquiredAt: new Date().toISOString(), leaseExpiresAt: new Date(Date.now() + LOCK_LEASE_MS).toISOString() };
}

function isLockRecoverable(meta, now = Date.now()) {
  if (!meta || typeof meta !== 'object') return true; // corrupt/empty lock is recoverable
  const sameHost = meta.host === HOST_ID;
  const ownerAlive = sameHost && isProcessAlive(meta.pid);
  if (ownerAlive) return false; // a LIVE owner is never removed on age/lease alone
  if (sameHost && meta.pid && !isProcessAlive(meta.pid)) return true; // provably dead owner
  const leaseExpired = !meta.leaseExpiresAt || Date.parse(meta.leaseExpiresAt) <= now;
  return leaseExpired; // cross-host: recover only when lease expired AND not provably alive
}

function acquireOwnerLock(lockPath, runTokenId) {
  const meta = lockMeta(runTokenId);
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd;
    try { fd = openSync(lockPath, 'wx', 0o600); }
    catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let existing = null;
      try { existing = JSON.parse(readFileSync(lockPath, 'utf8')); } catch { existing = null; }
      if (!isLockRecoverable(existing)) throw Object.assign(new Error('Protected run token is already in use'), { code: 'TOKEN_REPLAYED' });
      // Atomic recovery: rename the stale lock aside keyed on its nonce. If a
      // racing recoverer already moved it, our rename fails ENOENT and we retry.
      const aside = `${lockPath}.recover.${meta.lockNonce}`;
      try { renameSync(lockPath, aside); } catch { continue; }
      rmSync(aside, { force: true });
      continue;
    }
    try { writeSync(fd, JSON.stringify(meta)); } catch { /* holding the fd is the guarantee */ }
    return { fd, path: lockPath, meta };
  }
  throw Object.assign(new Error('Protected run token is already in use'), { code: 'TOKEN_REPLAYED' });
}

function releaseOwnerLock(lock) {
  if (!lock) return;
  try { if (lock.fd != null) closeSync(lock.fd); } catch { /* ignore */ }
  // Compare-and-delete keyed on our nonce: only remove the file if it is still ours.
  try {
    const current = JSON.parse(readFileSync(lock.path, 'utf8'));
    if (current?.lockNonce && current.lockNonce !== lock.meta.lockNonce) return;
  } catch { /* unreadable — fall through to best-effort remove */ }
  rmSync(lock.path, { force: true });
}

function appendAttempt(state, record) {
  state.attempts = Array.isArray(state.attempts) ? state.attempts : [];
  state.attempts.push(record);
  if (state.attempts.length > MAX_ATTEMPT_RECORDS) state.attempts = state.attempts.slice(-MAX_ATTEMPT_RECORDS);
}

// Reconcile a re-entered VALIDATED_SAFE (the agent ran `git commit` again) or a
// stale VALIDATING (a prior guard was killed mid-validation). Runs ONLY under the
// lock, so the previous owner is provably gone. Returns the state made resolvable.
function reconcileForClaim(state, root, { stateDir, lineageDir }) {
  const current = attemptStateOf(state);
  if (current === 'VALIDATED_SAFE') {
    const staged = state.stagedEvidence || {};
    let landed = false;
    try {
      const headTree = git(root, ['rev-parse', 'HEAD^{tree}'], { allowFailure: true }).trim();
      landed = !!staged.indexTree && !!headTree && headTree === staged.indexTree;
    } catch { landed = false; }
    if (landed) {
      // The one safe commit already landed. Confirm+consume it against the
      // validated patch, reset the lineage counter, THEN re-arm a fresh attempt
      // so a follow-up commit in the same run is not permanently locked.
      setAttemptState(state, 'COMMIT_CONFIRMED');
      setAttemptState(state, 'CONSUMED', { commitEvidence: { treeHash: staged.indexTree, confirmedAt: new Date().toISOString(), source: 'reentry-reconcile', safeNonce: state.safeNonce || null } });
      resetLineageOnConsume(state.lineageId, lineageDir);
      setAttemptState(state, 'ACTIVE', { safeNonce: null, recoveryReason: 'SAFE_COMMIT_CONFIRMED_REARM', reArmedAt: new Date().toISOString() });
    } else {
      // git commit failed AFTER SAFE validation (signing/hook/identity/runtime).
      // The token must return to resolvable, never stuck consumed.
      setAttemptState(state, 'ACTIVE', { safeNonce: null, recoveryReason: 'SAFE_COMMIT_NOT_OBSERVED' });
    }
    writeState(state, stateDir);
    return state;
  }
  if (current === 'VALIDATING') {
    // A dead guard left a durable VALIDATING attempt. Reconcile it: back to
    // BLOCKED_RETRYABLE if it had already blocked this run, else ACTIVE — WITH
    // recoveryReason evidence so the stale recovery is auditable.
    const priorBlocked = (state.attempts || []).some(a => a.decision && a.decision !== 'SAFE' && a.finishedAt);
    setAttemptState(state, priorBlocked ? 'BLOCKED_RETRYABLE' : 'ACTIVE', { recoveryReason: 'STALE_VALIDATING_RECOVERED' });
    const open = (state.attempts || []).find(a => !a.finishedAt);
    if (open) { open.finishedAt = new Date().toISOString(); open.recoveryReason = 'STALE_VALIDATING_RECOVERED'; }
    writeState(state, stateDir);
    return state;
  }
  return state;
}

// Atomic claim: reconcile, require a claimable state, then compare-and-set into
// VALIDATING. Runs under the owner-aware lock so two concurrent attempts cannot
// both observe the token as reusable.
function claimForValidation(token, root, { stateDir, lineageDir, now = Date.now() }) {
  const tokenId = tokenIdentifier(token);
  const state = readStateById(tokenId, stateDir);
  if (Date.parse(state.expiresAt) <= now) throw Object.assign(new Error('Protected run token expired'), { code: 'TOKEN_EXPIRED' });
  assertSameRepositoryRoot(state.repositoryRoot, root);
  reconcileForClaim(state, root, { stateDir, lineageDir });
  const claimable = attemptStateOf(state);
  if (claimable === 'TERMINAL_BLOCKED') throw Object.assign(new Error('Protected run reached its retry cap and cannot commit'), { code: 'TOKEN_TERMINAL_BLOCKED' });
  if (!CLAIMABLE.has(claimable)) throw Object.assign(new Error('Protected run token has already been used'), { code: 'TOKEN_REPLAYED' });
  // A fresh token inherits its lineage's exhausted cap — a fallback/relaunch must
  // NOT bypass the anti-loop cap by minting a new token.
  const ledger = readLineage(state.lineageId, lineageDir);
  if (ledger.terminalBlocked) {
    setAttemptState(state, 'TERMINAL_BLOCKED', { recoveryReason: ledger.corrupt ? 'LINEAGE_LEDGER_CORRUPT' : 'LINEAGE_CAP_EXHAUSTED' });
    writeState(state, stateDir);
    throw Object.assign(new Error('Protected run lineage reached its retry cap and cannot commit'), { code: 'TOKEN_TERMINAL_BLOCKED' });
  }
  const attemptId = randomUUID();
  setAttemptState(state, 'VALIDATING', { pid: process.pid, processNonce: PROCESS_NONCE, host: HOST_ID, claimedAt: new Date().toISOString(), currentAttemptId: attemptId });
  appendAttempt(state, { attemptId, startedAt: new Date().toISOString(), finishedAt: null, indexTreeHash: null, stagedPatchHash: null, decision: null, blockedPaths: [], classifications: [], lockNonce: null, recoveryReason: null });
  writeState(state, stateDir);
  return { state, attemptId };
}

function persistOriginalHookResult(state, result, stateDir) {
  state.originalHookResult = { exitCode: result.status ?? 1, signal: result.signal || null, completedAt: new Date().toISOString() };
  writeState(state, stateDir);
}

function finishOpenAttempt(state, fields) {
  const open = (state.attempts || []).find(a => a.attemptId === state.currentAttemptId && !a.finishedAt)
    || (state.attempts || []).find(a => !a.finishedAt);
  if (open) Object.assign(open, { finishedAt: new Date().toISOString() }, fields);
  return open;
}

// git runs commit hooks against TEMPORARY index files, not the configured
// GIT_INDEX_FILE — verified empirically 2026-07-17 with a hook probe:
//   plain `git add` + `git commit`  -> hook sees <boundary>            (exact)
//   `git commit -a`                 -> hook sees <boundary>.lock
//   `git commit -- <pathspec>`      -> hook sees <gitdir>/next-index-<pid>.lock
// All three are the same isolated-boundary regime (the temp indexes are derived
// FROM the boundary index git was launched with); strict equality was rejecting
// every commit -a and every commit-by-pathspec from correctly provisioned agents.
function indexMatchesBoundary(activeIndex, expectedIndex, root = null, deadline = {}) {
  if (activeIndex === expectedIndex || activeIndex === `${expectedIndex}.lock`) return true;
  if (root && /^next-index-\d+\.lock$/.test(basename(activeIndex))) {
    try {
      const gitDir = resolve(root, git(root, ['rev-parse', '--git-dir'], deadline).trim());
      return dirname(activeIndex) === gitDir;
    } catch { return false; }
  }
  return false;
}

function resolveActiveIndex(root, requestedIndex = null, deadline = {}) {
  const raw = requestedIndex || git(root, ['rev-parse', '--git-path', 'index'], {
    env: { GIT_INDEX_FILE: null },
    ...deadline,
  }).trim();
  return isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
}

function recordEarlyGuardBlock(preState, code, stateDir) {
  const lockPath = `${statePath(preState.tokenId, stateDir)}.lock`;
  const lock = acquireOwnerLock(lockPath, preState.tokenId);
  try {
    const state = readStateById(preState.tokenId, stateDir);
    state.lastGuardBlock = {
      code,
      evidence: `commit_blocked_by_guard:${code}`,
      worktreePreserved: true,
      at: new Date().toISOString(),
    };
    writeState(state, stateDir);
  } finally {
    releaseOwnerLock(lock);
  }
}

function commitEvidence(repositoryRoot, commitHash) {
  const fullCommitHash = git(repositoryRoot, ['rev-parse', `${commitHash}^{commit}`]).trim();
  const treeHash = git(repositoryRoot, ['rev-parse', `${fullCommitHash}^{tree}`]).trim();
  const patch = git(repositoryRoot, ['show', '--format=', '--binary', '--full-index', '--no-ext-diff', '--no-color', fullCommitHash]);
  return { commitHash: fullCommitHash, treeHash, patchHash: sha256(Buffer.from(patch, 'utf8')) };
}

const commitReceiptsDir = stateDir => join(stateDir, 'commit-receipts');
const commitReceiptId = (repositoryIdentity, commitHash) =>
  sha256(Buffer.from(`${repositoryIdentity}\0${commitHash}`, 'utf8'));

// Exactly-once claim for the resulting commit. Exclusive file creation is the
// atomic compare-and-set: distinct commits use distinct paths and never block
// one another; the same commit hash can have only one successful claimant.
function claimCommitReceipt({ state, evidence, commitGrantId, stateDir }) {
  const receiptId = commitReceiptId(state.repositoryIdentity, evidence.commitHash);
  const directory = commitReceiptsDir(stateDir);
  ensurePrivateDir(directory);
  const path = join(directory, `${receiptId}.json`);
  let fd;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw Object.assign(new Error('Commit has already consumed a protected commit grant'), {
        code: 'TOKEN_REPLAYED',
        commitHash: evidence.commitHash,
      });
    }
    throw error;
  }
  const receipt = {
    schemaVersion: 1,
    receiptId,
    repositoryIdentity: state.repositoryIdentity,
    commitHash: evidence.commitHash,
    tokenId: state.tokenId,
    queueRowId: state.queueRowId,
    commitGrantId,
    claimedAt: new Date().toISOString(),
  };
  try {
    writeSync(fd, `${JSON.stringify(receipt, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return receipt;
}

export function findProtectedRunForRow(queueRowId, { stateDir = protectedRunsDir } = {}) {
  if (!existsSync(stateDir)) return null;
  const states = [];
  for (const name of readdirSync(stateDir).filter(value => /^[0-9a-f]{64}\.json$/.test(value))) {
    try {
      const state = readStateById(name.slice(0, -5), stateDir);
      if (Number(state.queueRowId) === Number(queueRowId)) states.push(state);
    } catch { /* corrupt state cannot participate in ownership */ }
  }
  return states.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] || null;
}

// Read-only ownership evidence for quarantine triage. A path is only reported
// when a live or recently-completed guarded run explicitly declared it.
export function liveRunOwnershipForQuarantine(repositoryRoot, classifications = [], { stateDir = protectedRunsDir } = {}) {
  const wanted = new Set((classifications || []).filter(item => item?.classification === 'CONCURRENT_CHANGED').map(item => String(item.path || '')).filter(Boolean));
  const byPath = Object.fromEntries([...wanted].map(path => [path, []]));
  if (!wanted.size || !existsSync(stateDir)) return { byPath };
  const identity = repositoryIdentityForRoot(repositoryRoot);
  for (const name of readdirSync(stateDir).filter(value => /^[0-9a-f]{64}\.json$/.test(value))) {
    try {
      const state = readStateById(name.slice(0, -5), stateDir);
      if (repositoryIdentityForRoot(state.repositoryRoot) !== identity) continue;
      const activityAt = Date.parse(state.updatedAt || state.finishedAt || state.createdAt || 0);
      const recentlyCompleted = Number.isFinite(activityAt) && (Date.now() - activityAt) <= (6 * 60 * 60 * 1000);
      const live = isProcessAlive(state.pid) || attemptStateOf(state) === 'ACTIVE';
      if (!live && !recentlyCompleted) continue;
      const declared = new Set([...(state.outcomePaths || []), ...(state.stagedEvidence?.paths || [])].map(String));
      for (const path of wanted) {
        if (declared.has(path)) byPath[path].push({ queueRowId: state.queueRowId, prompt: `Prompt #${state.authoritativePromptNumber || state.queueRowId}`, attemptState: attemptStateOf(state) });
      }
    } catch { /* missing or invalid protected state is not ownership evidence */ }
  }
  return { byPath };
}

function quarantineMessage(reason) {
  return reason === 'SECRET_PATTERN'
    ? 'A secret pattern was detected in this commit. Orbit did not mark it shipped. Review the matched patterns before resuming the queue.'
    : CONTAMINATED_COMMIT_MESSAGE;
}

export function isCommitQuarantined(commitHash, { quarantineDir = quarantinedCommitsDir } = {}) {
  return /^[0-9a-f]{7,64}$/i.test(String(commitHash || '')) && existsSync(join(quarantineDir, `${commitHash}.json`));
}

export function findRepositoryQuarantine(repositoryRoot, { quarantineDir = quarantinedCommitsDir, commitHash = null } = {}) {
  if (!existsSync(quarantineDir)) return null;
  const identity = sha256(Buffer.from(normalizedRoot(repositoryRoot)));
  for (const name of readdirSync(quarantineDir).filter(value => /^[0-9a-f]{7,64}\.json$/i.test(value))) {
    if (commitHash && name.slice(0, -5) !== String(commitHash)) continue;
    try {
      const evidence = JSON.parse(readFileSync(join(quarantineDir, name), 'utf8'));
      if (evidence.repositoryIdentity === identity) return evidence;
    } catch { /* corrupt quarantine evidence is retained and ignored here */ }
  }
  return null;
}

/** Async launch-safe counterpart to findRepositoryQuarantine. */
export async function findRepositoryQuarantineAsync(repositoryRoot, { quarantineDir = quarantinedCommitsDir, commitHash = null } = {}) {
  try { await access(quarantineDir); } catch { return null; }
  const identity = sha256(Buffer.from(normalizedRoot(repositoryRoot)));
  let names;
  try { names = await readdir(quarantineDir); } catch { return null; }
  for (const name of names) {
    if (!/^[0-9a-f]{7,64}\.json$/i.test(name)) continue;
    if (commitHash && name.slice(0, -5) !== String(commitHash)) continue;
    try {
      const evidence = JSON.parse(await readFile(join(quarantineDir, name), 'utf8'));
      if (evidence.repositoryIdentity === identity) return evidence;
    } catch { /* corrupt quarantine evidence is retained and ignored here */ }
  }
  return null;
}

export function recoverRepositoryQuarantine(repositoryRoot, { commitHash = null, quarantineDir = quarantinedCommitsDir } = {}) {
  const evidence = findRepositoryQuarantine(repositoryRoot, { quarantineDir, commitHash });
  if (!evidence) return { ok: false, reason: 'QUARANTINE_NOT_FOUND' };
  const requestedCommit = String(commitHash || '').trim();
  if (requestedCommit && requestedCommit !== String(evidence.commitHash || '')) {
    return { ok: false, reason: 'QUARANTINE_COMMIT_MISMATCH', evidence };
  }
  rmSync(join(quarantineDir, `${evidence.commitHash}.json`), { force: true });
  return { ok: true, evidence };
}

const BENIGN_WORKTREE_CLASSIFICATIONS = new Set(['UNTRACKED_PREEXISTING', 'PREEXISTING_UNCHANGED', 'CONCURRENT_CHANGED']);

const GUARD_BASELINE_ERROR = 'guard baseline missing; cannot evaluate; commit NOT reviewed';
const GUARD_ARTIFACT_PATHS = ['results/', 'context/audits/', '.orbit-artifacts/'];

function trackedPaths(repositoryRoot, paths) {
  const candidates = [...new Set((paths || []).map(String).filter(Boolean))];
  if (!candidates.length) return new Set();
  return new Set(git(repositoryRoot, ['ls-files', '-z', '--', ...candidates], { allowFailure: true })
    .split('\0').map(value => value.trim()).filter(Boolean));
}

// Git is authoritative for whether a path is untracked. Snapshot corruption must
// never turn a long-tracked repository into a fabricated list of "new" files.
function selfTriageClassifications(repositoryRoot, classifications = []) {
  const tracked = trackedPaths(repositoryRoot, classifications
    .filter(item => item?.classification === 'UNTRACKED_NEW').map(item => item.path));
  const invalidUntracked = [];
  const valid = [];
  for (const item of classifications) {
    if (item?.classification === 'UNTRACKED_NEW' && tracked.has(String(item.path))) {
      invalidUntracked.push(String(item.path));
      continue;
    }
    valid.push(item);
  }
  return { classifications: valid, invalidUntracked };
}

function isBaselineToolError(staged, classifications) {
  const guardCode = String(staged?.guardCode || staged?.validatorState || '').toUpperCase();
  return /SNAPSHOT_(?:MISSING|CORRUPT)|BASELINE_(?:MISSING|EMPTY|WRONG)/.test(guardCode)
    || classifications.some(item => item?.classification === 'SNAPSHOT_UNKNOWN');
}

function commitSubject(repositoryRoot, commitHash) {
  return git(repositoryRoot, ['show', '-s', '--format=%s', commitHash], { allowFailure: true }).trim();
}

function commitStaysWithinExpectedScope(repositoryRoot, commitHash, state) {
  const paths = [...committedPaths(repositoryRoot, commitHash)];
  const expected = (state?.outcomePaths || []).map(value => String(value).replace(/\\/g, '/').replace(/^\.\//, ''));
  const hasExpectedScope = expected.length > 0;
  const inScope = path => expected.some(scope => path === scope || path.startsWith(`${scope.replace(/\/$/, '')}/`))
    || GUARD_ARTIFACT_PATHS.some(prefix => path.startsWith(prefix));
  const promptNumber = String(state?.authoritativePromptNumber || '').replace(/^#/, '');
  const subjectMatches = promptNumber && new RegExp(`\\bPrompt\\s+#${promptNumber}(?:\\b|\\s|—|-)`, 'i').test(commitSubject(repositoryRoot, commitHash));
  return {
    scoped: paths.length > 0 && hasExpectedScope && subjectMatches && paths.every(inScope),
    paths,
    // A missing declaration is uncertainty, not evidence that every committed path is rejected.
    unexpectedPaths: hasExpectedScope ? paths.filter(path => !inScope(path)) : [],
    expectedScopePresent: hasExpectedScope,
    subjectMatches,
  };
}

function recordNonBlockingReview(state, review, stateDir) {
  state.commitReview = { ...(state.commitReview || {}), ...review, reviewedAt: new Date().toISOString(), blocking: false };
  writeState(state, stateDir);
}

function committedPaths(repositoryRoot, commitHash) {
  return new Set(git(repositoryRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', commitHash])
    .split(/\r?\n/).map(value => value.trim()).filter(Boolean));
}

function isOrbitArtifactPath(path) {
  const normalized = String(path || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return isQueueChurnPath(normalized)
    || normalized.startsWith('.orbit/')
    || normalized.startsWith('.orbit-artifacts/')
    || normalized.startsWith('context/audits/')
    || /(?:^|\/)run-result[^/]*\.json$/i.test(normalized)
    || /(?:^|\/)\.orbit\/runs\/[^/]+\.result\.json$/i.test(normalized);
}

function isOrbitChoreSubject(subject) {
  return /\b(?:chore|projection-reconcile)\b/i.test(String(subject || ''))
    && /(?:orbit-auto|completion log|projection-reconcile)/i.test(String(subject || ''));
}

function commitPatchHasSecret(repositoryRoot, commitHash) {
  const patch = git(repositoryRoot, ['show', '--format=', '--no-ext-diff', '--no-color', commitHash], { allowFailure: true });
  return scanForSecrets(patch);
}

function recordQuarantineSkip({ state, commitHash, repositoryRoot, files, reason, quarantineDir }) {
  const record = {
    schemaVersion: 1,
    commitHash,
    repositoryIdentity: sha256(Buffer.from(normalizedRoot(repositoryRoot))),
    queueRowId: state?.queueRowId ?? null,
    promptNumber: state?.authoritativePromptNumber ?? null,
    files: [...new Set(files)].slice(0, 200),
    classificationReason: reason,
    logLine: `[quarantine-skip] ${commitHash} ${reason}`,
    recordedAt: new Date().toISOString(),
  };
  ensurePrivateDir(quarantineDir);
  atomicJson(join(quarantineDir, `${commitHash}.skip.json`), record);
  return record;
}

export function listCommitQuarantineSkips(repositoryRoot, { quarantineDir = quarantinedCommitsDir } = {}) {
  if (!existsSync(quarantineDir)) return [];
  const identity = sha256(Buffer.from(normalizedRoot(repositoryRoot)));
  return readdirSync(quarantineDir)
    .filter(name => /^[0-9a-f]{7,64}\.skip\.json$/i.test(name))
    .flatMap(name => {
      try {
        const record = JSON.parse(readFileSync(join(quarantineDir, name), 'utf8'));
        return record.repositoryIdentity === identity ? [record] : [];
      } catch { return []; }
    });
}

function classifyQuarantineOverlap({ state, repositoryRoot, commitHash, classifications }) {
  const secretScan = commitPatchHasSecret(repositoryRoot, commitHash);
  if (secretScan.found) return { kind: 'REAL', reason: 'SECRET_PATTERN', secretMatches: secretScan.matches };
  const files = [...committedPaths(repositoryRoot, commitHash)];
  const subject = commitSubject(repositoryRoot, commitHash);
  const allArtifacts = files.length > 0 && files.every(isOrbitArtifactPath);
  const containsCompletionLog = files.some(path => /^COMPLETION_LOG(?:\.archive)?\.md$/i.test(path));
  if (allArtifacts && (!containsCompletionLog || isOrbitChoreSubject(subject))) {
    return { kind: 'BENIGN', reason: containsCompletionLog ? 'ORBIT_AUTO_BOOKKEEPING_CHORE' : 'ORBIT_RUN_ARTIFACT', files };
  }
  return { kind: 'REAL', reason: 'UNATTRIBUTED_COMMIT_CONTENT', files };
}

function isBenignWorktreeOnlyMismatch(staged, repositoryRoot, commitHash) {
  const rejectedPaths = (staged?.rejectedPaths || []).map(String).filter(Boolean);
  const classifications = Array.isArray(staged?.classifications) ? staged.classifications : [];
  if (rejectedPaths.length > 0 || classifications.length === 0) return false;
  if (staged.rootSnapshotId == null || staged.attemptSnapshotId == null) return false;
  if (!classifications.every(item => BENIGN_WORKTREE_CLASSIFICATIONS.has(String(item?.classification || '')))) return false;
  const committed = committedPaths(repositoryRoot, commitHash);
  // Concurrent work that never entered this commit is proof that the protected
  // staging boundary held, not contamination.
  return classifications.every(item => !item?.path || !committed.has(String(item.path)));
}

export function cleanupProtectedRunArtifacts({ activeQueueRowIds = [], terminalQueueRowIds = [], livePids = [], stateDir = protectedRunsDir, hooksRoot = protectedHooksDir, now = Date.now() } = {}) {
  if (!existsSync(stateDir)) return { removed: [], preserved: [] };
  const active = new Set(activeQueueRowIds.map(Number));
  const terminalRows = new Set(terminalQueueRowIds.map(Number));
  const live = new Set(livePids.map(Number));
  const removed = [], preserved = [];
  for (const name of readdirSync(stateDir).filter(value => /^[0-9a-f]{64}\.json$/.test(value))) {
    const tokenId = name.slice(0, -5);
    let state;
    try { state = readStateById(tokenId, stateDir); } catch { preserved.push(tokenId); continue; }
    const quarantined = state.status === 'QUARANTINED' || (state.quarantinedCommits || []).length > 0;
    const owned = active.has(Number(state.queueRowId)) || active.has(Number(state.rootQueueRowId)) || live.has(Number(state.pid));
    const expired = Date.parse(state.expiresAt) <= now;
    const attemptState = attemptStateOf(state);
    // A BLOCKED_RETRYABLE run that is still owned must NEVER be swept — the agent
    // may yet correct and commit. Only unowned+expired/terminal artifacts go.
    const terminal = ['COMMIT_VALIDATED', 'GUARD_BLOCKED', 'ORIGINAL_HOOK_BLOCKED', 'CANCELLED', 'FAILED', 'TERMINAL_NO_COMMIT'].includes(state.status)
      || ['CONSUMED', 'TERMINAL_BLOCKED'].includes(attemptState)
      || terminalRows.has(Number(state.queueRowId));
    if (!quarantined && !owned && (expired || terminal)) {
      rmSync(statePath(tokenId, stateDir), { force: true });
      rmSync(join(hooksRoot, tokenId), { recursive: true, force: true });
      removed.push(tokenId);
    } else preserved.push(tokenId);
  }
  return { removed, preserved };
}
