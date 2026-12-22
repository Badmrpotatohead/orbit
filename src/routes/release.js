import express from 'express';
import { privateBuildRequested, assertPrivateBuildRequest, preparePrivateBuildSource, privateBuildConfig } from '../modules/private-build-source.js';
import { projectDispatchBuild } from '../dispatch-build-read-model.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, openSync, readSync, closeSync, fstatSync } from 'node:fs';
import { join } from 'node:path';
import { readReleaseConfig, writeEditableReleaseConfig, writeReleaseConfig } from '../modules/release-config.js';
import { detectReleaseTargets } from '../modules/release-detect.js';
import { listSecrets } from '../vault.js';
import {
  BUILD_LOG_MAX_TAIL_BYTES,
  cancelReleaseBuild,
  getBuild,
  getLiveBuildStatus,
  hasActiveBuild,
  listBuilds,
  recordReleaseBuildFailure,
  resumeMobileReleaseUpload,
  runReleaseCommand,
  startReleaseBuild,
  tailBuildLog,
} from '../modules/build-runner.js';
import {
  buildPublishPreflight,
  fetchBuildArtifactsForPublish,
  goLivePublish,
  getPublishLogPath,
  startPublishDraft,
  tailPublishLog,
} from '../modules/publish-runner.js';
import {
  fetchRemoteHistory,
  fetchRemoteBuildCapability,
  getRemoteBuildNodes,
  redactRemoteBuildText,
  releaseMobileAction,
  requestRemoteBuild,
  requestRemoteBuildCancellation,
  requestRemoteReleasePreflight,
  subscribeBuild,
} from '../modules/remote-build-client.js';
import { getDb } from '../queue.js';
import { dispatchNodeReadiness, remoteDispatchReadiness, runDispatchReleaseTests } from '../dispatch-release-tests.js';
import { recordManualReleaseCheck, releaseHealth } from '../nightly-release-check.js';
import { releaseBuildFailure } from '../../scripts/lib/release-test-results.mjs';
import { execGitInWorker, runWithGitLane } from '../git-executor.js';
import { validateSelfBuildHostTarget } from '../modules/release-self-build.js';
import { readMobileBuildHistory } from '../mobile-build-history.js';
import { releaseCommandAuthority, releaseCommandState } from '../modules/release-command.js';
import { pruneArtifacts, retentionPreview } from '../modules/artifact-retention.js';
import {
  applyRecordedProvenance,
  inspectRequestedReleaseVersion,
  inspectReleaseVersionRefs,
  discardStagedReleaseVersion,
  promoteStagedReleaseVersion,
  publishRequestedReleaseTag,
  releaseCheckoutEdits,
  resolveReleaseSource,
  stageRequestedReleaseVersion,
  verifyReleaseVersionCommitReachable,
  verifyStagedReleaseVersionCommit,
} from '../modules/release-provenance.js';
import {
  buildReleaseNodePreflight,
  runReleaseGroupPreflight,
} from '../modules/release-version-preflight.js';
import { configuredIosBundleIdentifier } from '../appstore.js';
import {
  assertBuildSourceWriteAllowed,
  registerBuildSourceCheckout,
} from '../build-source-immutability.js';
import {
  claimReleaseIntent,
  createReleaseIntent,
  getReleaseIntent,
  listReleaseIntents,
  redactReleaseIntentText,
  recordedReleaseIntentBuildId,
  updateReleaseIntent,
} from '../release-intents.js';
import {
  acceptReleaseGroup,
  claimReleaseGroupPublication,
  completeReleaseGroupPublication,
  createOrResolveReleaseGroup,
  failReleaseGroup,
  getReleaseGroup,
  getReleaseGroupMember,
  listReleaseGroups,
  markReleaseGroupMemberStarted,
  recordReleaseGroupMemberOutcome,
  recordReleaseGroupProvenance,
  releaseGroupArtifactEvidence,
  recoverInterruptedReleaseGroupPublications,
  resetReleaseGroupForRetry,
} from '../release-groups.js';

const RELEASE_CONFIG_ERROR = 'Release config is missing or invalid.';
const REMOTE_BUILD_TERMINAL_GRACE_MS = 30_000;
// Measured 2026-09-15 from v2.163.44: Mac history id 1789482518753051
// remained "running" after its build completed because a replay miss had no
// successor. 45s is 22 dashboard poll intervals; the 0/5/15/30s retries bound
// that replacement settlement path to 50s instead of keeping a live record forever.
const REMOTE_BUILD_STREAM_SILENCE_MS = 45_000;
const REMOTE_BUILD_HISTORY_RETRY_DELAYS_MS = Object.freeze([0, 5_000, 15_000, 30_000]);
// Perf recovery lane F: the remote node controls how many rows it returns in
// build:history:response (uncapped) — a busy Mac can hand back thousands of
// rows, and the handler ran a synchronous enrichment loop plus res.json over
// the whole thing (measured 300-620ms response-flush event-loop blocks). Cap
// to the newest N before enrichment/serialization; `total` lets the caller
// know rows were shed. N=50 matches the dashboard's remote-history render
// (it does not page past what the server returns) and comfortably covers the
// local-build page size of 30 used elsewhere in this file.
const REMOTE_BUILDS_MAX_SHOWN = 50;
const remoteBuildTails = new Map();
const requestedVersionRecords = new Map();
const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const REMOTE_BUILD_STATUS_BY_CODE = {
  missing_node: 409,
  node_offline: 409,
  relay_send_failed: 503,
  node_timeout: 504,
  release_tag_required: 400,
  release_tag_fetch_failed: 409,
  intent_claimed: 409,
  remote_start_failed: 502,
};

function releaseSyncGitEnv() {
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[name];
  }
  for (const name of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(name)) delete env[name];
  }
  return env;
}

async function releaseSyncGit(projectRoot, args, options = {}) {
  const { stdout } = await execGitInWorker(projectRoot, args, {
    label: 'release-source-sync',
    timeout: 120_000,
    env: releaseSyncGitEnv(),
    ...options,
  });
  const output = String(stdout || '');
  return options.trimOutput === false ? output : output.trim();
}

function pathsFromPorcelainZ(output) {
  const fields = String(output || '').split('\0');
  const paths = new Set();
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (path) paths.add(path);
    if (status.includes('R') || status.includes('C')) {
      const original = fields[++index];
      if (original) paths.add(original);
    }
  }
  return paths;
}

function pathsFromNulList(output) {
  return new Set(String(output || '').split('\0').filter(Boolean));
}

function mergeOverwritePaths(error) {
  const output = `${error?.stdout || ''}\n${error?.stderr || ''}\n${error?.message || ''}`;
  const match = output.match(/following files would be overwritten by merge:\s*([\s\S]*?)(?:\n\s*(?:Please|Aborting|$))/i);
  if (!match) return [];
  return match[1].split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function syncRefusal({ code, error, head, behindBefore, aheadBefore, refusedFiles = [] }) {
  return { ok: false, code, error, behindBefore, aheadBefore, head, refusedFiles };
}

// This is deliberately separate from assertReleaseSourceCurrent(): release
// dispatch refuses stale source state, while this operator-clicked route may
// only fast-forward the canonical checkout after proving it is safe.
export async function analyzeReleaseSourceMaster(projectRoot, projectConfig = {}) {
  const { remote, branch } = await resolveReleaseSource(projectRoot, projectConfig);
  const analysis = { remote, branch, remoteTip: null };
  const result = value => ({ ...analysis, result: value });
  let currentBranch = null;
  try {
    currentBranch = await releaseSyncGit(projectRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeout: 10_000 });
  } catch {
    // A detached HEAD is a refusal below, not an infrastructure failure.
  }
  const headBefore = await releaseSyncGit(projectRoot, ['rev-parse', 'HEAD'], { timeout: 10_000 });
  const branchRef = `refs/heads/${branch}`;
  const remoteRef = `refs/remotes/${remote}/${branch}`;
  await releaseSyncGit(projectRoot, ['fetch', '--no-tags', remote, `${branchRef}:${remoteRef}`]);
  const remoteTip = await releaseSyncGit(projectRoot, ['rev-parse', '--verify', remoteRef], { timeout: 10_000 });
  analysis.remoteTip = remoteTip;
  const counts = await releaseSyncGit(projectRoot, ['rev-list', '--left-right', '--count', `${headBefore}...${remoteTip}`], { timeout: 10_000 });
  const [aheadBefore = 0, behindBefore = 0] = counts.split(/\s+/).map(value => Number(value) || 0);
  // The configured workspace is the operator's source checkout; master may
  // live only as an integration ref. Its actual HEAD must still pass the same
  // ancestry, unpublished-commit and local-overlap checks below.
  const workspaceBranch = String(projectConfig.settings?.worktree?.workspaceBranch || '').trim().replace(/^refs\/heads\//, '');
  if (currentBranch !== branch && (!workspaceBranch || currentBranch !== workspaceBranch)) {
    return result(syncRefusal({
      code: 'release_branch_mismatch',
      error: `This checkout is on ${currentBranch || 'a detached HEAD'}, not ${workspaceBranch ? `${branch} or the configured workspace ${workspaceBranch}` : branch}. Please ask an administrator to sync it.`,
      head: headBefore, behindBefore, aheadBefore,
    }));
  }
  if (aheadBefore > 0) {
    return result(syncRefusal({
      code: 'release_source_ahead',
      error: `This checkout has ${aheadBefore} commits that haven't been shared. Please ask an administrator to sync them.`,
      head: headBefore,
      behindBefore,
      aheadBefore,
    }));
  }
  if (behindBefore === 0) return result({ ok: true, behindBefore, aheadBefore, head: headBefore, refusedFiles: [] });

  const [statusOutput, incomingOutput] = await Promise.all([
    releaseSyncGit(projectRoot, ['status', '--porcelain=v1', '--untracked-files=all', '-z'], { trimOutput: false, timeout: 10_000 }),
    releaseSyncGit(projectRoot, ['diff', '--name-only', '-z', `${headBefore}..${remoteTip}`], { trimOutput: false, timeout: 10_000 }),
  ]);
  const dirtyPaths = pathsFromPorcelainZ(statusOutput);
  const refusedFiles = [...pathsFromNulList(incomingOutput)].filter(path => dirtyPaths.has(path));
  if (refusedFiles.length) {
    return result(syncRefusal({
      code: 'release_checkout_dirty',
      error: `Sync refused because uncommitted changes would be overwritten: ${refusedFiles.join(', ')}.`,
      head: headBefore,
      behindBefore,
      aheadBefore,
      refusedFiles,
    }));
  }

  return result({ ok: true, behindBefore, aheadBefore, head: headBefore, refusedFiles: [] });
}

export async function syncReleaseSourceMaster(projectRoot, projectConfig = {}) {
  const { remote, branch, result } = await analyzeReleaseSourceMaster(projectRoot, projectConfig);
  if (!result.ok || result.behindBefore === 0) return result;
  const { head: headBefore, behindBefore, aheadBefore } = result;

  try {
    await releaseSyncGit(projectRoot, ['merge', '--ff-only', `${remote}/${branch}`]);
  } catch (error) {
    const overwritten = mergeOverwritePaths(error);
    if (overwritten.length) {
      return syncRefusal({
        code: 'release_checkout_dirty',
        error: `Sync refused because uncommitted changes would be overwritten: ${overwritten.join(', ')}.`,
        head: headBefore,
        behindBefore,
        aheadBefore,
        refusedFiles: overwritten,
      });
    }
    throw error;
  }
  const head = await releaseSyncGit(projectRoot, ['rev-parse', 'HEAD'], { timeout: 10_000 });
  return { ok: true, behindBefore, aheadBefore, head, refusedFiles: [] };
}

export function versionRecordIsUnreferenced(db, { project, version, tag, commit }) {
  if (!db?.prepare || !project || !version || !tag || !commit) return false;
  try {
    const build = db.prepare(`SELECT 1 FROM builds
      WHERE project = ? AND (version_commit = ? OR version = ?) LIMIT 1`).get(project, commit, version);
    if (build) return false;
    const intent = db.prepare('SELECT 1 FROM release_intents WHERE project = ? AND tag = ? LIMIT 1').get(project, tag);
    return !intent;
  } catch {
    // A missing or unreadable record of build ownership is not permission to
    // reclaim a version pointer.
    return false;
  }
}

export async function releaseReadiness({ projectRoot, projectConfig = {}, releaseConfig, project, version, db = null }) {
  try { db ||= getDb(); } catch { /* History is optional, as at click time. */ }
  const blockers = [];
  const warnings = [];
  const normalizedVersion = String(version || '').trim();
  if (!SEMVER_PATTERN.test(normalizedVersion)) {
    return { ready: false, blockers: [{ code: 'invalid_version', message: 'Version must be a valid X.Y.Z semver value.' }] };
  }
  const analysis = await analyzeReleaseSourceMaster(projectRoot, projectConfig);
  const { result, remote, branch } = analysis;
  // Behind origin is not a blocker: Build fast-forwards this checkout and pins
  // the origin tip. Unpushed commits and edits to the files the version commit
  // writes block; any other edited file is only named in a warning.
  if (!result.ok && result.code !== 'release_checkout_dirty') {
    let message = result.error;
    if (result.code === 'release_source_ahead') {
      message = `The local ${branch} branch has ${result.aheadBefore} commit${result.aheadBefore === 1 ? '' : 's'} not on ${remote}/${branch}. Publish or reconcile those commits before building.`;
    }
    blockers.push({ code: result.code, message });
  }
  const edits = await releaseCheckoutEdits(projectRoot);
  if (edits.blocking.length) blockers.push({ code: 'release_checkout_dirty', message: `Edits in ${edits.blocking.join(', ')} would change the release version commit. Save (commit) or discard them before building.`, files: edits.blocking });
  if (edits.other.length) warnings.push({ code: 'release_checkout_edits', files: edits.other, message: `Unsaved edits in ${edits.other.join(', ')} do not change what gets built.` });
  const refs = await inspectReleaseVersionRefs(projectRoot, remote);
  const published = Object.keys(releaseConfig?.targets || {}).some(target => publishedBuildForVersion(project, target, projectRoot, normalizedVersion, db));
  const reservation = await inspectRequestedReleaseVersion(projectRoot, normalizedVersion, {
    sourceCommit: analysis.remoteTip || result.head,
    remote,
    canReclaimVersion: record => versionRecordIsUnreferenced(db, { project, ...record }),
  });
  // A pushed tag alone is not a publication: Dispatch pushes the tag when the
  // first target starts. When this source still matches the recorded version
  // (the same commit, or only Orbit completion-log commits since), a failed
  // target can be rebuilt on the same version instead of forcing a new patch
  // version for every platform. A build actually published still blocks.
  const inFlightRebuild = !published && reservation.matches && refs.published(normalizedVersion);
  if (inFlightRebuild) {
    warnings.push({ code: 'version_rebuild', message: `Version ${normalizedVersion} is tagged but not published; this rebuilds it from the same recorded commit.` });
  }
  const versionBlocked = (refs.published(normalizedVersion) && !inFlightRebuild) || published
    ? { code: 'version_already_published', message: `Version ${normalizedVersion} is already published.` }
    : reservation.existingCommit && !reservation.matches && !reservation.reclaimable
      ? { code: 'version_record_failed', message: `Version ${normalizedVersion} is already recorded from a different source revision.` }
      : null;
  if (versionBlocked) {
    const used = refs.versions;
    try {
      for (const row of db.prepare("SELECT DISTINCT version FROM builds WHERE project = ? AND publish_state = 'published'").all(project)) used.add(row.version);
    } catch { /* Same optional history behavior as the click-time published check. */ }
    const [major, minor, patch] = normalizedVersion.split('.').map(BigInt);
    let nextPatch = patch + 1n;
    while (used.has(`${major}.${minor}.${nextPatch}`)) nextPatch += 1n;
    const nextVersion = `${major}.${minor}.${nextPatch}`;
    blockers.push({ ...versionBlocked, message: `${versionBlocked.message} Use ${nextVersion}, the next free patch version.`, action: { type: 'set_version', label: `Use ${nextVersion}`, version: nextVersion } });
  }
  const node = await dispatchNodeReadiness({ projectRoot, projectConfig, analyze: async () => analysis });
  blockers.push(...node.blockers);
  return { ready: blockers.length === 0, blockers, warnings: [...warnings, ...node.warnings], tests: node.tests, source: node.source };
}

function ensureRequestedVersionRecorded({ project, projectRoot, projectConfig, releaseConfig, version, onVersionEvent = null }) {
  const normalizedVersion = String(version || '').trim();
  if (!SEMVER_PATTERN.test(normalizedVersion)) throw new Error('Version must be a valid X.Y.Z semver value.');
  const key = `${projectRoot}\0${normalizedVersion}`;
  const existing = requestedVersionRecords.get(key);
  if (existing) return existing;
  const pending = syncReleaseSourceMaster(projectRoot, projectConfig).catch(() => null).then(() => publishRequestedReleaseTag(projectRoot, projectConfig, releaseConfig, normalizedVersion, {
    displayName: releaseConfig?.displayName || 'Project',
    setVersion: setReleaseVersion,
    canReclaimVersion: (record) => versionRecordIsUnreferenced(getDb(), { project, ...record }),
    onVersionEvent,
  })).then((recorded) => {
    const cleanup = setTimeout(() => {
      if (requestedVersionRecords.get(key) === pending) requestedVersionRecords.delete(key);
    }, 120_000);
    cleanup.unref?.();
    return recorded;
  }).catch((error) => {
    if (requestedVersionRecords.get(key) === pending) requestedVersionRecords.delete(key);
    throw error;
  });
  requestedVersionRecords.set(key, pending);
  return pending;
}

function _remoteBuildSortTimestamp(row) {
  const raw = String(row?.finished_at || row?.started_at || '').replace(' ', 'T');
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

// Sorts newest-first (mirrors the dashboard's own _pbSortBuildRows) so the
// cap below sheds the oldest rows rather than an arbitrary slice of
// whatever order the remote node happened to send.
function capRemoteBuilds(builds, maxShown = REMOTE_BUILDS_MAX_SHOWN) {
  const all = Array.isArray(builds) ? builds : [];
  if (all.length <= maxShown) return { shown: all, truncated: null };
  const sorted = all.slice().sort((a, b) => {
    const bv = _remoteBuildSortTimestamp(b);
    const av = _remoteBuildSortTimestamp(a);
    if (bv !== av) return bv - av;
    return String(b?.id || '').localeCompare(String(a?.id || ''), 'en', { numeric: true });
  });
  const shown = sorted.slice(0, maxShown);
  return { shown, truncated: { shown: shown.length, total: all.length } };
}

// Refuse only operator-perceivable impact. deriveServerHealthStatus (#6983)
// reserves 'critical' for multi-second stall bursts, stalled polling, missed
// probes, or a hung queue runner; 'degraded' covers single 2s blocks and
// memory warnings that are normal under live agents. This gate predates that
// split (#6981) and refused 'degraded' while letting 'critical' through, so
// one 2.7s block cancelled Dispatch 2.163.64 (2026-10-06) with health back to
// ok seconds later.
export function releaseDispatchHealthFailure(health) {
  const critical = health?.pressureStatus === 'critical' || health?.status === 'critical';
  const startupStalled = health?.status === 'startup-stalled';
  if (!critical && !startupStalled) return null;
  const reason = Array.isArray(health.degradedReasons)
    ? health.degradedReasons.filter(Boolean).join(', ')
    : String(health?.reason || health?.responsiveness?.reason || `health endpoint reported ${health.status}`);
  const state = startupStalled ? 'stalled during startup' : 'critically unresponsive';
  return `Orbit is ${state} on this node; restart before dispatching${reason ? `. ${reason}` : ''}`;
}

function commandPreflightFailure(role, state) {
  const typedError = state.disabledReason || (state.approvalRequired ? 'command_approval_required' : 'command_validation_failed');
  if (typedError === 'command_approval_required') {
    return `${role} requires explicit shell approval or migration to a structured command in Build settings.`;
  }
  if (typedError === 'command_platform_incompatible') {
    return `${role} is bound to a different build node or platform.`;
  }
  if (state.migrationStatus === 'edit_required') {
    return `${role} could not be migrated to a safe executable command. Update it in Build settings.`;
  }
  return `${role} is invalid and cannot run safely (${typedError}).`;
}

function projectRootFromConfig(config, project) {
  const entry = config?.projects?.[project];
  return typeof entry?.path === 'string' && entry.path.trim() ? entry.path.trim() : null;
}

function iosReleaseSettings(projectConfig, projectRoot) {
  return {
    appleAppId: String(projectConfig?.mobile?.ios?.apple_app_id || projectConfig?.apple_app_id || '').trim(),
    bundleIdentifier: configuredIosBundleIdentifier(projectConfig) || '',
  };
}

function persistIosReleaseSettings({ patchProjectConfig, config, project, appleAppId }) {
  const update = current => {
    const mobile = current?.mobile && typeof current.mobile === 'object' && !Array.isArray(current.mobile)
      ? current.mobile
      : {};
    const ios = mobile.ios && typeof mobile.ios === 'object' && !Array.isArray(mobile.ios) ? mobile.ios : {};
    const nextIos = { ...ios };
    if (appleAppId) nextIos.apple_app_id = appleAppId;
    else delete nextIos.apple_app_id;
    return { apple_app_id: undefined, mobile: { ...mobile, ios: nextIos } };
  };
  if (typeof patchProjectConfig === 'function') return patchProjectConfig(project, update);
  const current = config?.projects?.[project];
  if (current) Object.assign(current, update(current));
  return current || null;
}

/** Highest of two X.Y.Z strings, numerically per component. */
export function higherSemver(a, b) {
  if (!SEMVER_PATTERN.test(String(a || ''))) return SEMVER_PATTERN.test(String(b || '')) ? b : null;
  if (!SEMVER_PATTERN.test(String(b || ''))) return a;
  const left = String(a).split('.').map(Number);
  const right = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i] ? a : b;
  }
  return a;
}

/**
 * What Dispatch should call the current version.
 *
 * package.json is NOT it. The release version is only ever bumped inside the
 * detached build worktree, so the checked-in file stays at whatever it was when
 * releases started - it read 2.163.29 while 2.163.34 was shipped. Dispatch then
 * offered 2.163.30 as the next version, which the operator had to correct by
 * hand every time, and which would have collided with an already-recorded
 * release ref.
 *
 * The build rows are the honest record of what has been claimed, so the highest
 * version among them wins, with package.json as the floor for a project that has
 * never built.
 */
export function currentReleaseVersion({ projectRoot, project, db }) {
  let best = null;
  try { best = packageVersion(projectRoot); } catch { best = null; }
  try {
    for (const row of db.prepare('SELECT DISTINCT version FROM builds WHERE project = ? AND version IS NOT NULL').all(String(project))) {
      best = higherSemver(best, String(row.version || '').replace(/^v/i, '').trim());
    }
  } catch {}
  if (best) return best;
  return packageVersion(projectRoot);
}

function packageVersion(projectRoot) {
  const pkgPath = join(projectRoot, 'package.json');
  if (!existsSync(pkgPath)) throw new Error('package.json was not found for this project.');
  const raw = readFileSync(pkgPath, 'utf8');
  const version = raw.match(/"version"\s*:\s*"([^"]+)"/)?.[1]?.trim();
  if (!version) throw new Error('package.json has no version field.');
  return version;
}

function versionLogSink() {
  return { write() {} };
}

async function runVersionRecord(projectRoot, releaseConfig, {
  suffixArgs = [],
  requestKey,
  timeoutMs,
} = {}) {
  const commandRecord = releaseConfig?.commandRecords?.version;
  if (!commandRecord || commandRecord.migration?.state === 'disabled') return null;
  if (suffixArgs.length && commandRecord.spec?.mode !== 'exec') {
    // Two different failures used to share one message. Say which one actually happened:
    // an approved shell command has a spec that simply cannot take appended argv, whereas a
    // record with no spec was never migrated to a runnable command in the first place.
    throw new Error(commandRecord.spec
      ? 'An explicitly approved shell version command cannot be changed by appending setter arguments.'
      : `The version command "${commandRecord.migration?.legacy?.original || ''}" is not runnable yet (${commandRecord.migration?.reasonCodes?.[0] || commandRecord.migration?.state || 'unmigrated'}). Fix it in Build settings before setting a version.`);
  }
  const effectiveRecord = suffixArgs.length
    ? {
        ...commandRecord,
        spec: {
          ...commandRecord.spec,
          args: [...commandRecord.spec.args, ...suffixArgs],
          label: `${commandRecord.spec.label || 'Release version'} setter`,
        },
      }
    : commandRecord;
  const authority = releaseCommandAuthority(projectRoot);
  const result = await runReleaseCommand(effectiveRecord, {
    authority,
    timeoutMs,
    logStream: versionLogSink(),
    label: suffixArgs.length ? 'versionSet' : 'version',
    project: projectRoot,
    requestKey,
  });
  if (result.error || result.exitCode !== 0) {
    throw new Error(String(result.stderr || result.error || 'Version command failed.').trim());
  }
  return result;
}

export async function getReleaseVersion(projectRoot, releaseConfig = {}) {
  // Build Targets refresh is planning, not execution. A configured version
  // command may be an arbitrary script with write side effects, so it is never
  // run from this read endpoint. The build worktree runs it after Dispatch.
  void releaseConfig;
  return packageVersion(projectRoot);
}

export function setPackageVersion(projectRoot, version) {
  const next = String(version || '').trim();
  if (!SEMVER_PATTERN.test(next)) throw new Error('Version must be a valid X.Y.Z semver value.');
  const pkgPath = join(projectRoot, 'package.json');
  assertBuildSourceWriteAllowed(pkgPath, { writer: 'release-version:set-package' });
  if (!existsSync(pkgPath)) throw new Error('package.json was not found for this project.');
  const raw = readFileSync(pkgPath, 'utf8');
  if (!/"version"\s*:\s*"[^"]+"/.test(raw)) throw new Error('package.json has no version field.');
  writeFileSync(pkgPath, raw.replace(/("version"\s*:\s*")[^"]+(")/, `$1${next}$2`), 'utf8');
  return next;
}

export async function setReleaseVersion(projectRoot, releaseConfig = {}, version) {
  const next = String(version || '').trim();
  if (!SEMVER_PATTERN.test(next)) throw new Error('Version must be a valid X.Y.Z semver value.');
  assertBuildSourceWriteAllowed(projectRoot, { writer: 'release-version:command' });
  const commandRecord = releaseConfig?.commandRecords?.version;
  if (commandRecord && commandRecord.migration?.state !== 'disabled') {
    await runVersionRecord(projectRoot, releaseConfig, {
      suffixArgs: ['set', next],
      requestKey: `release-version:set:${releaseCommandAuthority(projectRoot).nodeId}:${randomUUID()}`,
      timeoutMs: 30_000,
    });
  } else {
    setPackageVersion(projectRoot, next);
  }
  const actual = await getReleaseVersion(projectRoot, releaseConfig);
  if (actual !== next) throw new Error(`Version setter reported ${actual}, not ${next}.`);
  return actual;
}

/**
 * The version this project would build right now, or null when it cannot be read without
 * running the (async) version command. Scoped per TARGET on purpose: a multi-platform
 * release legitimately builds the same version for win and mac, so only a rebuild of the
 * exact target that is already live is a clash.
 */
function publishedBuildForVersion(slug, target, projectRoot, requestedVersion = null, db = null) {
  let version = requestedVersion;
  try { version ||= packageVersion(projectRoot); } catch { return null; }
  if (!version) return null;
  try {
    return (db || getDb()).prepare(`SELECT id, version, target, publish_url FROM builds
      WHERE project = ? AND version = ? AND target = ? AND publish_state = 'published'
      ORDER BY id DESC LIMIT 1`).get(String(slug), String(version), String(target)) || null;
  } catch {
    // No queue DB (or an older schema) must never block a build — fail open.
    return null;
  }
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function serializeBuild(row) {
  row = projectDispatchBuild(row, row && getLiveBuildStatus(row.self_build_id || row.id));
  if (!row) return null;
  const artifactManifest = parseJsonArray(row.artifact_manifest);
  const signingOutcomes = parseJsonArray(row.signing_outcomes);
  let typedResult = null;
  try { typedResult = row.typed_result ? JSON.parse(row.typed_result) : null; } catch {}
  let releaseNotes = '';
  if (row.release_notes_path && existsSync(row.release_notes_path)) {
    try { releaseNotes = readFileSync(row.release_notes_path, 'utf8'); } catch {}
  }
  const serialized = {
    ...row,
    status_message: row.status === 'preparing' ? 'Preparing a copy of your current project.' : (row.status_message || null),
    snapshot_digest: row.snapshot_digest || row.source_commit || null,
    artifact_manifest: artifactManifest,
    signing_outcomes: signingOutcomes,
    typed_result: typedResult,
    release_notes: releaseNotes,
    live: row.live,
  };
  if (['failed', 'timeout', 'error'].includes(row.status)) {
    let tail = '';
    let fd;
    try {
      fd = openSync(row.log_path, 'r');
      const size = fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, BUILD_LOG_MAX_TAIL_BYTES));
      readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
      tail = buffer.toString('utf8');
    } catch { /* Retained row diagnostics remain useful when a log was pruned. */ }
    finally { if (fd !== undefined) closeSync(fd); }
    serialized.failure_reason = redactRemoteBuildText(releaseBuildFailure(tail || row.error || row.verify_output || row.terminal_failure_reason));
  }
  return applyReleaseGroupReadModel(serialized);
}

function applyReleaseGroupReadModel(row) {
  if (!row) return row;
  const buildIds = [row.build_id, row.self_build_id, row.selfBuildId, row.id, row.buildId]
    .map(value => String(value || '').trim()).filter(Boolean);
  const buildId = buildIds[0] || '';
  let intent = null;
  let groupId = String(row.release_group_id || row.releaseGroupId || row.group_id || '').trim();
  try {
    for (const candidate of buildIds) {
      intent = getDb().prepare('SELECT id, group_id, state, target FROM release_intents WHERE build_id = ? ORDER BY updated_at DESC LIMIT 1').get(candidate) || null;
      if (intent) break;
    }
  } catch { /* an older database may not have release intents yet */ }
  groupId ||= String(intent?.group_id || '').trim();
  if (!groupId) return intent ? { ...row, release_intent_id: intent.id } : row;

  let group = null;
  try { group = getReleaseGroup(getDb(), groupId); } catch { /* remote execution nodes only persist the intent */ }
  const target = String(row.target || intent?.target || '').trim();
  const member = group?.members?.find(candidate => (
    (buildId && String(candidate.build_id || '') === buildId)
    || (target && candidate.target === target)
  )) || null;
  return {
    ...row,
    artifact_status: row.artifact_status || row.status || null,
    release_intent_id: intent?.id || row.release_intent_id || null,
    release_group_id: groupId,
    release_group_state: group?.state || row.release_group_state || null,
    release_group_member_state: member?.state || intent?.state || row.release_group_member_state || null,
    release_group_failure_code: group?.failure_code || row.release_group_failure_code || null,
    release_group_failure_reason: group?.failure_reason || member?.failure_reason || row.release_group_failure_reason || null,
  };
}

export function validateReleaseBuildRequest({
  config,
  project,
  target,
  platform,
  timeoutMs,
  uploadIntent,
} = {}) {
  const slug = String(project || '').trim();
  const projectRoot = projectRootFromConfig(config, slug);
  if (!projectRoot) return { ok: false, code: 404, error: 'Project not found.' };

  const release = readReleaseConfig(projectRoot, {
    projectSlug: slug,
    projectMeta: config?.projects?.[slug] || null,
  });
  if (!release.enabled) {
    return {
      ok: false,
      code: 400,
      error: RELEASE_CONFIG_ERROR,
      details: release.details || [],
    };
  }

  const requestedTarget = typeof target === 'string' ? target.trim() : '';
  const requestedPlatform = typeof platform === 'string' ? platform.trim() : '';
  let normalizedTarget = requestedTarget;
  if (!normalizedTarget && requestedPlatform) {
    const candidates = Object.entries(release.config.targets || {})
      .filter(([id, spec]) => id === requestedPlatform || spec?.platform === requestedPlatform);
    if (candidates.length === 1) normalizedTarget = candidates[0][0];
  }
  if (!normalizedTarget || !release.config.targets?.[normalizedTarget]) {
    return { ok: false, code: 400, error: RELEASE_CONFIG_ERROR };
  }
  const targetConfig = release.config.targets[normalizedTarget];
  const authority = releaseCommandAuthority(projectRoot);
  const requiredRecords = [
    ['targetBuild', targetConfig.kind === 'ipa' ? null : targetConfig.commandRecords?.build],
    ['targetVerify', targetConfig.commandRecords?.verify],
    ['rootVerify', release.config.commandRecords?.verify],
    ['version', release.config.commandRecords?.version],
    ['releaseNotes', release.config.commandRecords?.releaseNotes],
  ];
  for (const [role, commandRecord] of requiredRecords) {
    if (!commandRecord || commandRecord.migration?.state === 'disabled') {
      if (role !== 'targetBuild' || targetConfig.kind === 'ipa') continue;
      return { ok: false, code: 400, error: RELEASE_CONFIG_ERROR, details: [`${role}: required_command_missing`] };
    }
    const state = releaseCommandState(commandRecord, authority);
    if (!state.executable) {
      const typedError = state.disabledReason || (state.approvalRequired ? 'command_approval_required' : 'command_validation_failed');
      return {
        ok: false,
        code: state.disabledReason === 'command_platform_incompatible' ? 409 : 400,
        error: commandPreflightFailure(role, state),
        details: [`${role}: ${typedError}`],
        typedError,
      };
    }
  }
  const targetPlatform = targetConfig.platform;
  const incompatible = (targetPlatform === 'win' && authority.platform !== 'windows')
    || ((targetPlatform === 'mac' || targetPlatform === 'ios') && authority.platform !== 'darwin')
    || (targetPlatform === 'linux' && authority.platform !== 'linux');
  if (incompatible) {
    return {
      ok: false,
      code: 409,
      error: RELEASE_CONFIG_ERROR,
      details: ['targetBuild: command_platform_incompatible'],
      typedError: 'command_platform_incompatible',
    };
  }
  const normalizedUploadIntent = targetConfig.kind === 'ipa'
    ? (uploadIntent === 'testflight' || uploadIntent === 'build_only' ? uploadIntent : (uploadIntent == null || uploadIntent === '' ? 'build_only' : null))
    : (targetConfig.kind === 'aab' && targetConfig.autoUpload === true
      ? (uploadIntent === 'upload' ? 'upload' : 'build_only')
      : null);
  if (targetConfig.kind === 'ipa' && !normalizedUploadIntent) {
    return { ok: false, code: 400, error: "uploadIntent must be 'testflight' or 'build_only' for an iOS build." };
  }
  if (slug === 'orbit') {
    const host = validateSelfBuildHostTarget({
      target: normalizedTarget,
      targetConfig: release.config.targets[normalizedTarget],
    });
    if (!host.ok) return { ok: false, code: 400, error: host.error };
  } else if (hasActiveBuild(slug, normalizedTarget)) {
    return { ok: false, code: 409, error: 'Build already running for this target.' };
  }

  // A version number that is already live must not be rebuilt: the artifacts would be
  // published over an existing release, so anyone who already installed that version keeps
  // a binary that no longer matches what the version claims. Catch it before the build
  // rather than at the publish step, where the operator has already waited for it.
  const publishedClash = publishedBuildForVersion(slug, normalizedTarget, projectRoot);
  if (publishedClash) {
    return {
      ok: false,
      code: 409,
      error: `Version ${publishedClash.version} is already published for ${normalizedTarget}`
        + `${publishedClash.publish_url ? ` (${publishedClash.publish_url})` : ''}.`
        + ' Bump the version before building — rebuilding it would overwrite a live release.',
      typedError: 'version_already_published',
    };
  }

  const normalizedTimeoutMs = Number.isFinite(Number(timeoutMs))
    ? Math.max(100, Math.min(Number(timeoutMs), 24 * 60 * 60 * 1000))
    : undefined;

  return {
    ok: true,
    project: slug,
    projectRoot,
    target: normalizedTarget,
    releaseConfig: release.config,
    timeoutMs: normalizedTimeoutMs,
    uploadIntent: normalizedUploadIntent,
  };
}

function remoteBuildKey(nodeId, buildId) {
  return `${String(nodeId || '').trim()}:${String(buildId || '').trim()}`;
}

function buildRemoteStatus(nodeId, buildId, patch = {}) {
  return {
    id: buildId,
    status: 'running',
    source: 'remote',
    sourceNodeId: nodeId,
    node: patch.node || patch.sourceNodeLabel || nodeId,
    ...patch,
  };
}

const REMOTE_TERMINAL_STATUS_OUTCOMES = Object.freeze({
  succeeded: { buildStatus: 'succeeded', intentState: 'succeeded' },
  failed: { buildStatus: 'failed', intentState: 'failed' },
  cancelled: { buildStatus: 'cancelled', intentState: 'cancelled' },
  unresolved: { buildStatus: 'unresolved', intentState: 'unresolved' },
  'upload-refused': { buildStatus: 'upload-refused', intentState: 'failed' },
  'awaiting-notes': { buildStatus: 'awaiting-notes', intentState: 'failed' },
  'failed-verify': { buildStatus: 'failed-verify', intentState: 'failed' },
});

export function resolveRemoteTerminalCompletion(complete = {}) {
  const reportedStatus = typeof complete?.status === 'string'
    ? complete.status.trim().toLowerCase()
    : '';
  const recognized = REMOTE_TERMINAL_STATUS_OUTCOMES[reportedStatus];
  if (recognized) {
    return {
      ...recognized,
      errorText: recognized.intentState === 'succeeded'
        ? null
        : (complete?.upload_message || complete?.terminal_failure_reason || complete?.verify_output || complete?.error || 'The target build failed.'),
    };
  }
  const description = reportedStatus ? `unrecognized terminal status "${reportedStatus}"` : 'missing terminal status';
  return {
    buildStatus: 'unknown-terminal',
    intentState: 'failed',
    errorText: `Remote build completion protocol error: ${description}.`,
  };
}

function clipRemoteTail(text) {
  const value = String(text || '');
  if (Buffer.byteLength(value, 'utf8') <= BUILD_LOG_MAX_TAIL_BYTES) return value;
  const buf = Buffer.from(value, 'utf8');
  return buf.subarray(Math.max(0, buf.length - BUILD_LOG_MAX_TAIL_BYTES)).toString('utf8');
}

function scheduleRemoteBuildCleanup(record) {
  if (!record || record.cleanupTimer) return;
  record.cleanupTimer = setTimeout(() => {
    try { record.subscription?.unsubscribe?.(); } catch {}
    for (const identity of remoteRecordBuildIds(record)) remoteBuildTails.delete(remoteBuildKey(record.nodeId, identity));
  }, REMOTE_BUILD_TERMINAL_GRACE_MS);
  if (typeof record.cleanupTimer.unref === 'function') record.cleanupTimer.unref();
}

function remoteRecordBuildIds(record) {
  return Array.from(record?.buildIds || []).map(value => String(value || '').trim()).filter(Boolean);
}

function addRemoteBuildIdentity(record, buildId) {
  const identity = String(buildId || '').trim();
  if (!record || !identity) return;
  record.buildIds ||= new Set();
  record.buildIds.add(identity);
  remoteBuildTails.set(remoteBuildKey(record.nodeId, identity), record);
}

function clearRemoteBuildSettlement(record) {
  if (!record) return;
  if (record.silenceTimer) clearTimeout(record.silenceTimer);
  if (record.settlementTimer) clearTimeout(record.settlementTimer);
  record.silenceTimer = null;
  record.settlementTimer = null;
}

function remoteIntentTerminalCompletion(record) {
  if (!record?.intentId) return null;
  let intent = null;
  try { intent = getReleaseIntent(getDb(), record.intentId); } catch { return null; }
  const state = String(intent?.state || '').toLowerCase();
  if (!['succeeded', 'failed', 'cancelled', 'offline', 'unresolved', 'group_failed'].includes(state)) return null;
  return {
    status: state === 'group_failed' ? 'failed' : state,
    error: intent?.error_text || null,
    intent,
  };
}

function remoteHistoryTerminalRow(record, builds) {
  const identities = new Set(remoteRecordBuildIds(record));
  return (Array.isArray(builds) ? builds : []).find(row => {
    const rowIds = [row?.id, row?.buildId, row?.self_build_id, row?.selfBuildId]
      .map(value => String(value || '').trim()).filter(Boolean);
    return rowIds.some(value => identities.has(value))
      && ['succeeded', 'failed', 'failed-verify', 'awaiting-notes', 'cancelled', 'upload-refused'].includes(String(row?.status || '').toLowerCase());
  }) || null;
}

function remoteHistoryRunningRow(record, builds) {
  const identities = new Set(remoteRecordBuildIds(record));
  return (Array.isArray(builds) ? builds : []).find(row => {
    const rowIds = [row?.id, row?.buildId, row?.self_build_id, row?.selfBuildId]
      .map(value => String(value || '').trim()).filter(Boolean);
    const status = String(row?.status || '').toLowerCase();
    return rowIds.some(value => identities.has(value))
      && (['running', 'preparing'].includes(status) || row?.live?.running === true);
  }) || null;
}

function resumeRemoteBuildRecord(record, row) {
  if (!record || !row) return false;
  if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
  record.cleanupTimer = null;
  record.terminal = false;
  record.status = buildRemoteStatus(record.nodeId, record.buildId, {
    ...record.status,
    ...row,
    id: row?.id || row?.buildId || record.buildId,
    status: 'running',
    source: 'remote',
    sourceNodeId: record.nodeId,
    replayUnavailable: true,
    error: null,
    live: { running: true },
  });
  if (record.intentId) {
    const intent = getReleaseIntent(getDb(), record.intentId);
    if (String(intent?.state || '').toLowerCase() === 'unresolved') {
      updateReleaseIntent(getDb(), record.intentId, {
        state: 'running',
        buildId: row?.self_build_id || row?.selfBuildId || row?.id || record.buildId,
        logTail: record.tail,
        errorText: null,
      });
    }
  }
  return true;
}

function reconcileRemoteBuildHistoryRecord(record, builds, { source = 'history' } = {}) {
  if (!record) return null;
  const terminal = remoteHistoryTerminalRow(record, builds);
  if (terminal) {
    finalizeRemoteBuildRecord(record, terminal, { source });
    return 'terminal';
  }
  const running = remoteHistoryRunningRow(record, builds);
  if (running) {
    resumeRemoteBuildRecord(record, running);
    return 'running';
  }
  return null;
}

function finalizeRemoteBuildRecord(record, complete, { source = 'stream' } = {}) {
  // Unresolved is a transport verdict, not evidence that the build completed.
  // A later authoritative completion must still replace it.
  if (!record || (record.terminal && record.status?.status !== 'unresolved')) return;
  if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
  record.cleanupTimer = null;
  const completion = resolveRemoteTerminalCompletion(complete);
  record.terminal = true;
  clearRemoteBuildSettlement(record);
  for (const identity of [complete?.id, complete?.buildId, complete?.self_build_id, complete?.selfBuildId]) addRemoteBuildIdentity(record, identity);
  record.status = buildRemoteStatus(record.nodeId, record.buildId, {
    ...complete,
    id: complete?.id || complete?.buildId || record.buildId,
    status: completion.buildStatus,
    source: 'remote',
    sourceNodeId: record.nodeId,
    node: complete?.node || complete?.sourceNodeLabel || record.nodeId,
    settlementSource: source,
    live: { running: false },
  });
  console.info(`[remote-build] terminal-resolved node=${record.nodeId} build=${record.buildId} source=${source} status=${completion.buildStatus}`);
  if (record.releaseGroupId && record.settleReleaseGroup) {
    void Promise.resolve(record.settleReleaseGroup({
      groupId: record.releaseGroupId,
      target: record.releaseGroupTarget,
      row: { ...complete, status: completion.buildStatus, ...(completion.errorText ? { error: completion.errorText } : {}) },
      intentId: record.intentId,
      logTail: record.tail,
    })).catch(() => {});
  } else if (record.intentId) {
    updateReleaseIntent(getDb(), record.intentId, {
      buildId: complete?.self_build_id || complete?.id || complete?.buildId || record.buildId,
      state: completion.intentState,
      logTail: record.tail,
      errorText: completion.errorText,
    });
  }
  if (record.action) releaseMobileAction(record.nodeId, record.project, record.action);
  scheduleRemoteBuildCleanup(record);
}

function markRemoteBuildUnresolved(record, error) {
  if (!record || record.terminal) return;
  record.terminal = true;
  clearRemoteBuildSettlement(record);
  const detail = error?.message || String(error || 'The remote node did not provide a terminal build status.');
  record.status = buildRemoteStatus(record.nodeId, record.buildId, {
    ...record.status,
    status: 'unresolved',
    error: `Could not resolve the final build status after ${REMOTE_BUILD_HISTORY_RETRY_DELAYS_MS.length} history checks. ${detail}`,
    replayUnavailable: true,
    live: { running: false },
  });
  console.warn(`[remote-build] terminal-unresolved node=${record.nodeId} build=${record.buildId} attempts=${REMOTE_BUILD_HISTORY_RETRY_DELAYS_MS.length}`);
  if (record.intentId) updateReleaseIntent(getDb(), record.intentId, {
    state: 'unresolved', logTail: record.tail, errorText: record.status.error,
  });
  if (record.action) releaseMobileAction(record.nodeId, record.project, record.action);
  scheduleRemoteBuildCleanup(record);
}

function scheduleRemoteBuildSettlement(record, reason) {
  if (!record || record.terminal || record.settlementTimer) return;
  const attempt = Number(record.settlementAttempts || 0);
  if (attempt >= REMOTE_BUILD_HISTORY_RETRY_DELAYS_MS.length) {
    markRemoteBuildUnresolved(record, reason);
    return;
  }
  const delay = REMOTE_BUILD_HISTORY_RETRY_DELAYS_MS[attempt];
  record.settlementTimer = setTimeout(async () => {
    record.settlementTimer = null;
    record.settlementAttempts = attempt + 1;
    try {
      const result = await fetchRemoteHistory(record.nodeId, record.project);
      const historyState = reconcileRemoteBuildHistoryRecord(record, result?.builds, { source: 'history' });
      if (historyState === 'terminal') return;
      if (historyState === 'running') {
        // A matching running row proves the build is still live. Continue only
        // the existing bounded retries; once they are exhausted, wait for
        // another history response or log activity instead of declaring it lost.
        if (record.settlementAttempts < REMOTE_BUILD_HISTORY_RETRY_DELAYS_MS.length) {
          scheduleRemoteBuildSettlement(record, new Error('The remote build is still running.'));
        }
        return;
      }
      // A reachable history with no matching row is not proof that the build
      // remains running; only that absence can exhaust into unresolved.
      const intentTerminal = remoteIntentTerminalCompletion(record);
      if (intentTerminal) {
        finalizeRemoteBuildRecord(record, intentTerminal, { source: 'intent' });
        return;
      }
      scheduleRemoteBuildSettlement(record, new Error('The connected node did not yet report this build in terminal history.'));
    } catch (error) {
      const intentTerminal = remoteIntentTerminalCompletion(record);
      if (intentTerminal) {
        finalizeRemoteBuildRecord(record, intentTerminal, { source: 'intent' });
        return;
      }
      scheduleRemoteBuildSettlement(record, error);
    }
  }, delay);
  record.settlementTimer.unref?.();
}

function armRemoteBuildSilenceSettlement(record) {
  if (!record || record.terminal) return;
  if (record.silenceTimer) clearTimeout(record.silenceTimer);
  record.silenceTimer = setTimeout(() => {
    record.silenceTimer = null;
    record.status = buildRemoteStatus(record.nodeId, record.buildId, {
      ...record.status,
      status: 'settling',
      replayUnavailable: true,
      live: { running: false },
    });
    scheduleRemoteBuildSettlement(record, new Error('The remote build stream was silent.'));
  }, REMOTE_BUILD_STREAM_SILENCE_MS);
  record.silenceTimer.unref?.();
}

function ensureRemoteBuildTail(nodeId, buildId, seed = {}) {
  const targetNodeId = String(nodeId || '').trim();
  const targetBuildId = String(buildId || '').trim();
  if (!targetNodeId || !targetBuildId) return null;
  const key = remoteBuildKey(targetNodeId, targetBuildId);
  let record = remoteBuildTails.get(key);
  if (!record) {
    record = {
      nodeId: targetNodeId,
      buildId: targetBuildId,
      tail: '',
      status: buildRemoteStatus(targetNodeId, targetBuildId, seed),
      terminal: false,
      subscription: null,
      cleanupTimer: null,
      silenceTimer: null,
      settlementTimer: null,
      settlementAttempts: 0,
      buildIds: new Set(),
      project: seed.project || null,
      action: seed.action || null,
      intentId: seed.intentId || null,
      releaseGroupId: seed.releaseGroupId || null,
      releaseGroupTarget: seed.releaseGroupTarget || seed.target || null,
      settleReleaseGroup: typeof seed.settleReleaseGroup === 'function' ? seed.settleReleaseGroup : null,
    };
    remoteBuildTails.set(key, record);
  } else {
    if (!record.terminal) record.status = buildRemoteStatus(targetNodeId, targetBuildId, { ...record.status, ...seed });
    record.project = seed.project || record.project;
    record.action = seed.action || record.action;
    record.intentId = seed.intentId || record.intentId;
    record.releaseGroupId = seed.releaseGroupId || record.releaseGroupId;
    record.releaseGroupTarget = seed.releaseGroupTarget || seed.target || record.releaseGroupTarget;
    record.settleReleaseGroup = typeof seed.settleReleaseGroup === 'function' ? seed.settleReleaseGroup : record.settleReleaseGroup;
  }
  addRemoteBuildIdentity(record, targetBuildId);
  for (const alias of seed.identityAliases || []) addRemoteBuildIdentity(record, alias);
  if (!record.subscription) {
    record.subscription = subscribeBuild(targetNodeId, targetBuildId, {
      onChunk(chunk) {
        const text = String(chunk?.data || '');
        if (text) record.tail = clipRemoteTail(record.tail + text);
        // Replayed/trailing output cannot resurrect a settled build or intent.
        if (record.terminal) return;
        if (text) record.settlementAttempts = 0;
        record.status = buildRemoteStatus(targetNodeId, targetBuildId, {
          ...record.status,
          status: 'running',
          live: { running: true },
        });
        armRemoteBuildSilenceSettlement(record);
        if (record.intentId) updateReleaseIntent(getDb(), record.intentId, record.releaseGroupId
          ? { logTail: record.tail }
          : { state: 'running', logTail: record.tail });
      },
      onComplete(complete) {
        finalizeRemoteBuildRecord(record, complete, { source: 'stream' });
      },
      onError(err) {
        if (record.terminal) return;
        // A replay miss is not evidence that the remote process is still live.
        // This bounded resolver replaces the former permanent running state.
        record.status = buildRemoteStatus(targetNodeId, targetBuildId, {
          ...record.status,
          status: 'settling',
          replayUnavailable: true,
          error: err?.message || String(err || 'Remote build status is unavailable.'),
          live: { running: false },
        });
        scheduleRemoteBuildSettlement(record, err);
      },
    });
    armRemoteBuildSilenceSettlement(record);
  }
  return record;
}

function remoteTailLines(text, lines) {
  const count = Math.max(1, Math.min(Number(lines) || 200, 1000));
  return String(text || '').split(/\r?\n/).slice(-count).join('\n');
}

function remoteHistoryIntentMatches(intent, row, nodeId, project) {
  const identities = [row?.id, row?.buildId, row?.self_build_id, row?.selfBuildId]
    .map(value => String(value || '').trim()).filter(Boolean);
  return !!intent && intent.project === project && intent.target === row.target
    && String(intent.assigned_node_id) === String(nodeId)
    && identities.includes(String(intent.build_id))
    // A pre-packaging failure has no version yet. Exact node/build identity is
    // sufficient; never fall back to matching just the release tag or target.
    && (!row.version || String(intent.tag).replace(/^v/, '') === String(row.version));
}

function reconcileRemoteHistoryIntent(intent, row, nodeId, project) {
  if (!remoteHistoryIntentMatches(intent, row, nodeId, project)) return false;
  const state = localIntentTerminalState(row);
  const running = ['running', 'preparing'].includes(String(row?.status || '').toLowerCase()) || row?.live?.running === true;
  if (!state && running && String(intent.state || '').toLowerCase() === 'unresolved') {
    updateReleaseIntent(getDb(), intent.id, {
      buildId: row.self_build_id || row.selfBuildId || row.id || row.buildId,
      state: 'running',
      errorText: null,
    });
    return true;
  }
  if (!state) return false;
  updateReleaseIntent(getDb(), intent.id, {
    buildId: row.self_build_id || row.selfBuildId || row.id || row.buildId,
    state,
    errorText: state === 'succeeded' ? null : (row.upload_message || row.verify_output || null),
  });
  return true;
}

export function localIntentTerminalState(row) {
  const status = String(row?.status || '').toLowerCase();
  if (status === 'succeeded') return 'succeeded';
  if (status === 'cancelled') return 'cancelled';
  return ['failed', 'failed-verify', 'timeout', 'awaiting-notes', 'upload-refused', 'cancellation-unconfirmed', 'interrupted'].includes(status) ? 'failed' : null;
}

// One-off repair for the pre-#7560 path: self-build rows had completed while
// their matching locally owned intents remained pending/running. This runs on
// the intent read path, replaces no timer, and is idempotent once settled.
export function repairLocalTerminalReleaseIntents(db, project, localId) {
  let repaired = 0;
  const localIds = new Set(['local', ...[localId].flat().map(value => String(value || '').trim().toLowerCase())]);
  for (const intent of listReleaseIntents(db, { project, limit: 500 })) {
    const assigned = String(intent?.assigned_node_id || '').trim().toLowerCase();
    if (!intent?.build_id || !localIds.has(assigned)) continue;
    let row = null;
    try { row = getBuild(intent.build_id, { db }); } catch { row = null; }
    if (!row) {
      const recordedId = recordedReleaseIntentBuildId(db, intent);
      if (recordedId) row = getBuild(recordedId, { db });
    }
    const terminalState = localIntentTerminalState(row);
    if (!terminalState) continue;
    if (intent.build_id === String(row.self_build_id || row.id) && intent.state === terminalState) continue;
    updateReleaseIntent(db, intent.id, {
      buildId: row.self_build_id || row.id,
      state: terminalState,
      errorText: terminalState === 'succeeded' ? null : (row?.upload_message || row?.terminal_failure_reason || row?.verify_output || 'The target build did not complete.'),
    });
    repaired += 1;
  }
  return repaired;
}

function releaseVaultEntries() {
  return listSecrets()
    .map(entry => ({
      service: typeof entry?.service === 'string' ? entry.service.trim() : '',
      label: typeof entry?.label === 'string' ? entry.label.trim() : '',
      project_id: entry?.project_id || null,
      disabled: entry?.disabled === true,
    }))
    .filter(entry => entry.service)
    .sort((a, b) => (a.label || a.service).localeCompare(b.label || b.service));
}

function releaseVaultServiceNames(entries) {
  return Array.from(new Set((entries || [])
    .filter(entry => !entry.disabled && entry.service)
    .map(entry => entry.service)));
}

function localReleasePlatforms() {
  if (process.platform === 'win32') return new Set(['win', 'android']);
  if (process.platform === 'darwin') return new Set(['mac', 'ios', 'android']);
  if (process.platform === 'linux') return new Set(['linux', 'android']);
  return new Set(['android']);
}

function remoteSigningPlatforms() {
  const localPlatforms = localReleasePlatforms();
  const nodes = getRemoteBuildNodes().filter(node => node.online);
  const nodeFor = (platform) => {
    const expectedNodePlatform = platform === 'mac' || platform === 'ios'
      ? 'darwin'
      : (platform === 'win' ? 'win32' : platform);
    const matches = nodes.filter(node => node.platform === expectedNodePlatform);
    if (matches.length === 1) return matches[0].nodeLabel || matches[0].nodeId;
    if (matches.length > 1) return 'a compatible remote build node';
    return 'a remote build node';
  };
  return ['win', 'mac', 'ios', 'linux']
    .filter(platform => !localPlatforms.has(platform))
    .reduce((platforms, platform) => ({ ...platforms, [platform]: nodeFor(platform) }), {});
}

export function mountReleaseRoutes({
  app,
  config,
  requireLocalhost,
  getConfig = null,
  getLocalNodeName = null,
  getHealthSnapshot = null,
  log = null,
  readBuildHistory = readMobileBuildHistory,
  patchProjectConfig = null,
  prePullProjects = new Set(),
} = {}) {
  if (!app) throw new Error('mountReleaseRoutes requires app');
  if (!(prePullProjects instanceof Set)) throw new Error('mountReleaseRoutes requires prePullProjects to be a Set');
  const guard = requireLocalhost || ((_req, _res, next) => next());
  const registerEligibleBuildSources = (cfg) => {
    for (const [project, entry] of Object.entries(cfg?.projects || {})) {
      const projectRoot = projectRootFromConfig(cfg, project);
      if (!projectRoot) continue;
      try {
        const release = readReleaseConfig(projectRoot, { projectSlug: project, projectMeta: entry || null });
        if (release.enabled) registerBuildSourceCheckout(projectRoot, { source: `release-config:${project}` });
      } catch {
        /* An invalid release config is not eligible and remains blocked elsewhere. */
      }
    }
    return cfg;
  };
  const currentConfig = () => registerEligibleBuildSources(
    typeof getConfig === 'function' ? getConfig() : config,
  );
  currentConfig();

  const localNodeId = () => String(typeof getLocalNodeName === 'function' ? getLocalNodeName() : 'local').trim() || 'local';
  function dispatchHealthFailure() {
    const health = typeof getHealthSnapshot === 'function' ? getHealthSnapshot() : { status: 'ok' };
    return releaseDispatchHealthFailure(health);
  }
  function logDispatchVersionFailure(project, version, error) {
    const code = error?.code || 'release_version_failed';
    const paths = Array.isArray(error?.paths) ? error.paths.filter(Boolean) : [];
    log?.(`[dispatch-version] project=${project} version=${version || 'unknown'} local_head=${error?.localHead || 'unknown'} remote_tip=${error?.remoteTip || 'unknown'} code=${code} paths=${paths.length ? paths.join(',') : 'none'} reason=${String(error?.reason || error?.message || error).replace(/[\r\n]+/g, ' ')}`);
  }
  function logDispatchVersionEvent(project, version, event) {
    log?.(`[dispatch-version] project=${project} version=${version || 'unknown'} local_head=unknown remote_tip=unknown code=${event?.code || 'release_version_event'} paths=none reason=${String(event?.reason || 'Version provenance changed.').replace(/[\r\n]+/g, ' ')}`);
  }
  // A low-frequency local sweep catches builds published by earlier sessions.
  // It is unref'd so routing never keeps Orbit alive just for housekeeping.
  const retentionTimer = setInterval(() => {
    try {
      const cfg = currentConfig();
      for (const [project, entry] of Object.entries(cfg?.projects || {})) {
        const projectRoot = projectRootFromConfig(cfg, project);
        if (!projectRoot) continue;
        const release = readReleaseConfig(projectRoot, { projectSlug: project, projectMeta: entry });
        if (release.enabled) pruneArtifacts({ db: getDb(), project, projectRoot, config: release.config });
      }
    } catch (error) { log?.(`[artifact-retention] periodic sweep skipped: ${error?.message || error}`); }
  }, 6 * 60 * 60 * 1000);
  retentionTimer.unref?.();

  app.get('/release/config/:project', guard, (req, res) => {
    const cfg = currentConfig();
    const projectRoot = projectRootFromConfig(cfg, req.params.project);
    if (!projectRoot) return res.status(404).json({ enabled: false, error: 'Project not found.' });
    const vaultEntries = releaseVaultEntries();
    const release = readReleaseConfig(projectRoot, {
      projectSlug: req.params.project,
      projectMeta: cfg?.projects?.[req.params.project] || null,
    });
    if (!release.enabled) return res.json({ ...release, vaultEntries });
    res.json({
      enabled: true,
      config: {
        ...release.config,
        iosRelease: iosReleaseSettings(cfg?.projects?.[req.params.project] || {}, projectRoot),
      },
      vaultEntries,
    });
  });

  app.post('/release/config/:project', guard, express.json({ limit: '80kb' }), (req, res) => {
    const cfg = currentConfig();
    const projectRoot = projectRootFromConfig(cfg, req.params.project);
    if (!projectRoot) return res.status(404).json({ ok: false, error: 'Project not found.' });
    const vaultEntries = releaseVaultEntries();
    try {
      const input = req.body?.config || req.body;
      const appleAppId = String(input?.iosRelease?.appleAppId || '').trim();
      if (appleAppId && !/^\d+$/.test(appleAppId)) {
        return res.status(400).json({ ok: false, error: 'App Store app ID must be a numeric App Store Connect ID.' });
      }
      const releaseInput = { ...(input || {}) };
      delete releaseInput.iosRelease;
      const saved = writeEditableReleaseConfig(projectRoot, releaseInput, {
        projectSlug: req.params.project,
        projectMeta: cfg?.projects?.[req.params.project] || null,
        vaultServices: releaseVaultServiceNames(vaultEntries),
        remotePlatforms: remoteSigningPlatforms(),
      });
      const updatedProject = persistIosReleaseSettings({
        patchProjectConfig,
        config: cfg,
        project: req.params.project,
        appleAppId,
      }) || cfg?.projects?.[req.params.project] || {};
      res.json({
        ok: true,
        enabled: true,
        config: {
          ...saved.config,
          iosRelease: iosReleaseSettings(updatedProject, projectRoot),
        },
        vaultEntries,
        warnings: saved.warnings || [],
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err?.message || 'Release config validation failed.',
        details: Array.isArray(err?.details) ? err.details : [],
      });
    }
  });

  function releaseVersionContext(project) {
    const cfg = currentConfig();
    const projectRoot = projectRootFromConfig(cfg, project);
    if (!projectRoot) return { error: 'Project not found.', code: 404 };
    const release = readReleaseConfig(projectRoot, {
      projectSlug: project,
      projectMeta: cfg?.projects?.[project] || null,
    });
    if (!release.enabled) return { error: RELEASE_CONFIG_ERROR, code: 400, details: release.details || [] };
    return { projectRoot, projectConfig: cfg?.projects?.[project] || {}, releaseConfig: release.config };
  }

  function releaseGroupParticipants(ctx, rawParticipants) {
    const raw = Array.isArray(rawParticipants) ? rawParticipants : [];
    if (!raw.length || raw.length > 8) throw new Error('A release group requires between one and eight participating targets.');
    const expectedTargets = Object.entries(ctx.releaseConfig?.targets || {})
      .filter(([, targetConfig]) => targetConfig?.storeBound === true && ['apk', 'aab', 'ipa'].includes(String(targetConfig.kind || '').toLowerCase()))
      .map(([target]) => target)
      .sort();
    const submittedTargets = raw.map(entry => String(entry?.target || '').trim()).filter(Boolean).sort();
    const missing = expectedTargets.filter(target => !submittedTargets.includes(target));
    if (missing.length || submittedTargets.length !== expectedTargets.length || new Set(submittedTargets).size !== submittedTargets.length) {
      throw new Error(missing.length
        ? `Release group is missing participating target(s): ${missing.join(', ')}.`
        : 'Release group must contain each store-classified mobile target exactly once.');
    }
    return raw.map((entry) => {
      const target = String(entry?.target || '').trim();
      const targetConfig = ctx.releaseConfig.targets[target];
      const nodeId = String(entry?.nodeId || '').trim();
      if (!targetConfig || !nodeId) throw new Error(`Release group target ${target || '[missing]'} has no valid target configuration or assigned node.`);
      return {
        target,
        platform: String(entry?.platform || targetConfig.platform || target).trim(),
        nodeId,
        nodeLabel: String(entry?.nodeLabel || nodeId).trim() || nodeId,
      };
    });
  }

  async function discardReleaseGroupPending(group) {
    if (!group?.pending_ref || !group?.remote) return { removed: true };
    try {
      return await discardStagedReleaseVersion(releaseVersionContext(group.project).projectRoot, {
        pendingRef: group.pending_ref,
        remote: group.remote,
        versionCommit: group.version_commit,
      });
    } catch (error) {
      log?.(`[release-group] pending ref cleanup failed group=${group.id}: ${error?.message || error}`);
      return { removed: false, error: error?.message || String(error) };
    }
  }

  async function publishReleaseGroupIfReady(groupId) {
    const claim = claimReleaseGroupPublication(getDb(), groupId);
    if (!claim.claimed) return claim.group;
    const group = claim.group;
    const ctx = releaseVersionContext(group.project);
    if (ctx.error) {
      return failReleaseGroup(getDb(), group.id, {
        state: 'failed_publication', code: 'project_unavailable', reason: ctx.error,
      });
    }
    try {
      await promoteStagedReleaseVersion(ctx.projectRoot, {
        version: group.version,
        tag: group.tag,
        pendingRef: group.pending_ref,
        versionCommit: group.version_commit,
        sourceCommit: group.source_commit,
        remote: group.remote,
        defaultBranch: group.default_branch,
      });
      const published = completeReleaseGroupPublication(getDb(), group.id);
      log?.(`[release-group] published group=${group.id} tag=${group.tag} members=${published.members.length}`);
      return published;
    } catch (error) {
      const failed = failReleaseGroup(getDb(), group.id, {
        state: 'failed_publication',
        code: error?.code || 'release_push_failed',
        reason: `Release publication failed: ${error?.message || error}`,
      });
      await discardReleaseGroupPending(failed);
      return getReleaseGroup(getDb(), group.id);
    }
  }

  async function settleReleaseGroupMember({ groupId, target, row, intentId = null, logTail = null }) {
    const artifact = releaseGroupArtifactEvidence(row);
    const outcome = recordReleaseGroupMemberOutcome(getDb(), groupId, target, {
      succeeded: artifact.verified,
      artifactEvidence: artifact.evidence,
      reason: artifact.reason,
    });
    if (intentId && logTail !== null) updateReleaseIntent(getDb(), intentId, { logTail });
    if (String(outcome.group?.state || '').startsWith('failed_')) {
      await discardReleaseGroupPending(outcome.group);
      return getReleaseGroup(getDb(), groupId);
    }
    return outcome.readyToPublish ? publishReleaseGroupIfReady(groupId) : outcome.group;
  }

  try {
    const recoveredPublications = recoverInterruptedReleaseGroupPublications(getDb());
    const publicationRecoveryTimer = setTimeout(() => {
      const ready = listReleaseGroups(getDb(), { states: ['accepted'], limit: 100 })
        .filter(group => group.members.length > 0 && group.members.every(member => member.state === 'artifact_verified'));
      for (const group of ready) void publishReleaseGroupIfReady(group.id);
      if (recoveredPublications.recovered) log?.(`[release-group] recovered ${recoveredPublications.recovered} interrupted publication state(s)`);
    }, 0);
    publicationRecoveryTimer.unref?.();
  } catch (error) {
    // Some read-only route-contract consumers mount this router without a queue.
    // Production initializes the queue before mounting, so durable recovery still runs there.
    log?.(`[release-group] startup recovery unavailable: ${error?.message || error}`);
  }

  app.post('/release/release-group/:project', guard, express.json({ limit: '30kb' }), async (req, res) => {
    const ctx = releaseVersionContext(req.params.project);
    if (ctx.error) return res.status(ctx.code).json({ ok: false, error: ctx.error, details: ctx.details || [] });
    try {
      const healthError = dispatchHealthFailure();
      if (healthError) return res.status(503).json({ ok: false, code: 'dispatch_node_degraded', error: healthError });
      const version = String(req.body?.version || '').trim();
      if (!SEMVER_PATTERN.test(version)) throw new Error('Version must be a valid X.Y.Z semver value.');
      const participants = releaseGroupParticipants(ctx, req.body?.participants);
      let resolved = createOrResolveReleaseGroup(getDb(), {
        project: req.params.project,
        version,
        participants,
      });
      if (resolved.group.state === 'published') {
        return res.status(409).json({ ok: false, code: 'release_already_published', group: resolved.group, error: `${resolved.group.tag} is already published.` });
      }
      if (String(resolved.group.state).startsWith('failed_')) {
        await discardReleaseGroupPending(resolved.group);
        resolved = { created: false, ...resetReleaseGroupForRetry(getDb(), resolved.group.id, { participants }) };
      }
      if (resolved.group.state !== 'intent') {
        return res.json({ ok: true, reused: true, group: resolved.group });
      }
      let staged = null;
      try {
        // Build fast-forwards this checkout (sync-master path); a refusal is judged by the record step, which pins the origin tip.
        await syncReleaseSourceMaster(ctx.projectRoot, ctx.projectConfig).catch(() => null);
        staged = await stageRequestedReleaseVersion(ctx.projectRoot, ctx.projectConfig, ctx.releaseConfig, version, {
          releaseGroupId: resolved.group.id,
          displayName: ctx.releaseConfig?.displayName || 'Project',
          setVersion: setReleaseVersion,
        });
      } catch (error) {
        logDispatchVersionFailure(req.params.project, version, error);
        const pendingRef = `refs/orbit/release-pending/${resolved.group.id}`;
        try {
          await discardStagedReleaseVersion(ctx.projectRoot, {
            pendingRef,
            remote: String(ctx.projectConfig?.gitPublish?.remote || ctx.projectConfig?.git?.remote || 'origin').trim() || 'origin',
          });
        } catch {}
        failReleaseGroup(getDb(), resolved.group.id, {
          state: 'failed_staging', code: error?.code || 'provenance_stage_failed', reason: error?.message || String(error),
        });
        throw error;
      }
      const group = recordReleaseGroupProvenance(getDb(), resolved.group.id, {
        pendingRef: staged.pendingRef,
        versionCommit: staged.commit,
        sourceCommit: staged.sourceCommit,
        remote: staged.remote,
        defaultBranch: staged.defaultBranch,
      });
      res.json({ ok: true, reused: resolved.created === false, group });
    } catch (error) {
      res.status(409).json({ ok: false, code: error?.code || 'release_group_stage_failed', error: error?.message || 'Release group could not be staged.' });
    }
  });

  app.get('/release/release-group/:groupId', guard, (req, res) => {
    const group = getReleaseGroup(getDb(), req.params.groupId);
    if (!group) return res.status(404).json({ ok: false, error: 'Release group was not found.' });
    res.json({ ok: true, group });
  });

  app.post('/release/release-group/:groupId/accept', guard, express.json({ limit: '5kb' }), async (req, res) => {
    const result = acceptReleaseGroup(getDb(), req.params.groupId);
    if (!result.accepted) {
      await discardReleaseGroupPending(result.group);
      return res.status(409).json({ ok: false, code: 'atomic_acceptance_failed', error: result.group.failure_reason, group: getReleaseGroup(getDb(), req.params.groupId) });
    }
    const group = await publishReleaseGroupIfReady(req.params.groupId);
    res.json({ ok: true, reused: result.reused, group });
  });

  app.post('/release/release-group/:groupId/fail', guard, express.json({ limit: '10kb' }), async (req, res) => {
    const group = failReleaseGroup(getDb(), req.params.groupId, {
      state: 'failed_acceptance',
      code: String(req.body?.code || 'build_start_failed').trim(),
      reason: String(req.body?.reason || 'Release-group acceptance failed because at least one target did not start.').trim(),
    });
    await discardReleaseGroupPending(group);
    res.status(409).json({ ok: false, group: getReleaseGroup(getDb(), group.id), error: group.failure_reason });
  });

  app.get('/release/readiness/:project', guard, async (req, res) => {
    const ctx = releaseVersionContext(req.params.project);
    res.set('Cache-Control', 'no-store');
    if (ctx.error) return res.status(ctx.code).json({ ready: false, blockers: [{ code: 'release_config_invalid', message: ctx.error }] });
    try {
      const readiness = await runWithGitLane('interactive', () => releaseReadiness({
        ...ctx, project: req.params.project, version: req.query.version,
      }));
      // Only the targets currently routed by Dispatch participate. No roster
      // polling or tests are started by this inspection.
      const roster = getRemoteBuildNodes();
      const remotePlatforms = [...new Set(Object.values(ctx.releaseConfig?.targets || {}).map(target => target.platform)
        .filter(platform => !localReleasePlatforms().has(platform)))];
      const requestedNodes = req.query.nodes !== undefined ? String(req.query.nodes).split(',').filter(Boolean)
        : [...new Set(remotePlatforms.map(platform => {
          const os = ['mac', 'ios'].includes(platform) ? 'darwin' : platform === 'win' ? 'win32' : platform;
          return (roster.find(node => node.platform === os && node.online) || roster.find(node => node.platform === os))?.nodeId;
        }).filter(Boolean))];
      const nodes = requestedNodes.map(nodeId => roster.find(node => node.nodeId === nodeId) || { nodeId, nodeLabel: nodeId });
      const remote = await remoteDispatchReadiness(nodes, req.params.project, requestRemoteReleasePreflight);
      return res.json({ ...readiness, remote, ready: readiness.blockers.length === 0 });
    } catch (error) {
      return res.json({ ready: false, blockers: [{ code: 'readiness_failed', message: `Readiness could not be checked: ${error?.message || error}. Check the source repository and try again.`, action: { type: 'retry', label: 'Check again' } }] });
    }
  });

  app.post('/release/tests/:project', guard, express.json({ limit: '5kb' }), async (req, res) => {
    const ctx = releaseVersionContext(req.params.project);
    if (ctx.error) return res.status(ctx.code).json({ ok: false, error: ctx.error });
    const nodeId = String(req.body?.nodeId || 'local');
    // #8455: the explicit run updates the same release-health line as the
    // nightly check (Orbit's own project), including when it cannot run.
    const publish = async (result, error = null) => {
      if (req.params.project !== 'orbit') {
        return { health: releaseHealth(error ? { state: 'unmeasured', error: String(error), completedAt: new Date().toISOString() }
          : { ...result, completedAt: new Date().toISOString() }) };
      }
      try {
        const { status, health } = await recordManualReleaseCheck(result, { error, node: nodeId });
        app._broadcastDeployEvent?.({ type: 'nightly-release-check:updated', project: 'orbit', line: health.text, health, latest: status.latest });
        return { health };
      } catch (recordError) {
        return { health: releaseHealth({ state: 'unmeasured', error: `result could not be saved: ${recordError.message}`, completedAt: new Date().toISOString() }) };
      }
    };
    try {
      if (nodeId === 'local') {
        const result = await runDispatchReleaseTests({ ...ctx, project: req.params.project });
        return res.json({ ok: true, result, ...await publish(result) });
      }
      const accepted = await requestRemoteReleasePreflight(nodeId, req.params.project, { operation: 'release-tests' });
      if (!accepted.ok || !accepted.buildId) throw new Error(accepted.error || 'This build node cannot run release tests; update it and retry.');
      const result = await new Promise((resolve, reject) => {
        let subscription;
        let finished = false;
        const finish = value => { finished = true; subscription?.unsubscribe(); resolve(value); };
        subscription = subscribeBuild(nodeId, accepted.buildId, { onComplete: finish, onError: error => { subscription?.unsubscribe(); reject(error); } });
        // A very fast completion can be replayed synchronously by subscribeBuild.
        if (finished) subscription.unsubscribe();
      });
      if (result.error) throw new Error(result.error);
      const measured = result.releaseTestResult || result;
      return res.json({ ok: true, result, ...(measured.verdict ? await publish(measured) : {}) });
    } catch (error) {
      const message = redactRemoteBuildText(error.message);
      return res.status(502).json({ ok: false, error: message, ...await publish(null, message) });
    }
  });

  app.get('/release/version/:project', guard, async (req, res) => {
    const ctx = releaseVersionContext(req.params.project);
    if (ctx.error) return res.status(ctx.code).json({ ok: false, error: ctx.error, details: ctx.details || [] });
    try {
      res.json({
        ok: true,
        version: currentReleaseVersion({ projectRoot: ctx.projectRoot, project: req.params.project, db: getDb() }),
        packageVersion: await getReleaseVersion(ctx.projectRoot, ctx.releaseConfig),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || 'Current version could not be read.' });
    }
  });

  app.post('/release/version/:project', guard, express.json({ limit: '10kb' }), async (req, res) => {
    const ctx = releaseVersionContext(req.params.project);
    if (ctx.error) return res.status(ctx.code).json({ ok: false, error: ctx.error, details: ctx.details || [] });
    let version = '';
    try {
      const healthError = dispatchHealthFailure();
      if (healthError) return res.status(503).json({ ok: false, code: 'dispatch_node_degraded', error: healthError });
      version = String(req.body?.version || '').trim();
      if (!SEMVER_PATTERN.test(version)) throw new Error('Version must be a valid X.Y.Z semver value.');
      // #7089 — this is the call the "Build all" button awaits first, and it
      // was measured at 286s on a cold pool because a background sweep had
      // filled the two-worker Git queue ahead of it. Declaring the interactive
      // lane lets it jump the housekeeping backlog; it still waits only for
      // whichever job each worker is already running.
      const recorded = await runWithGitLane('interactive', () => ensureRequestedVersionRecorded({
        project: req.params.project,
        projectRoot: ctx.projectRoot,
        projectConfig: ctx.projectConfig,
        releaseConfig: ctx.releaseConfig,
        version,
        onVersionEvent: event => logDispatchVersionEvent(req.params.project, version, event),
      }));
      res.json({
        ok: true,
        version,
        recorded: true,
        versionCommit: recorded.commit,
        tag: recorded.tag,
        message: recorded.message,
      });
    } catch (err) {
      const code = err?.code || 'release_version_failed';
      logDispatchVersionFailure(req.params.project, version, err);
      res.status(code === 'source_not_current' || code === 'release_push_rejected' ? 409 : 400).json({
        ok: false,
        code,
        error: err?.message || 'Version could not be set.',
        localHead: err?.localHead || null,
        remoteTip: err?.remoteTip || null,
        ahead: Number.isInteger(err?.ahead) ? err.ahead : null,
        behind: Number.isInteger(err?.behind) ? err.behind : null,
        diagnostic: err?.reason || null,
      });
    }
  });

  // Explicit operator action only. Build all and the version route retain the
  // provenance refusal that prevents stale source state from being repaired
  // implicitly.
  app.post('/release/sync-master/:project', guard, express.json({ limit: '1kb' }), async (req, res) => {
    const ctx = releaseVersionContext(req.params.project);
    if (ctx.error) return res.status(ctx.code).json({ ok: false, error: ctx.error, details: ctx.details || [] });
    const slug = String(req.params.project || '').trim();
    if (prePullProjects.has(slug)) {
      return res.status(409).json({
        ok: false,
        code: 'project_sync_in_progress',
        error: 'Orbit is already syncing this project, try again in a moment',
        behindBefore: null,
        aheadBefore: null,
        head: null,
        refusedFiles: [],
      });
    }
    prePullProjects.add(slug);
    try {
      const result = await runWithGitLane('interactive', () => syncReleaseSourceMaster(ctx.projectRoot, ctx.projectConfig));
      return res.status(result.ok ? 200 : 409).json(result);
    } catch (error) {
      log?.(`[dispatch-sync-master] project=${slug} code=${error?.code || 'sync_failed'} reason=${String(error?.message || error).replace(/[\r\n]+/g, ' ')}`);
      return res.status(400).json({
        ok: false,
        code: 'sync_failed',
        error: error?.message || 'Master could not be synchronized.',
        behindBefore: null,
        aheadBefore: null,
        head: null,
        refusedFiles: [],
      });
    } finally {
      prePullProjects.delete(slug);
    }
  });

  app.post('/release/release-group-preflight/:project', guard, express.json({ limit: '30kb' }), async (req, res) => {
    const ctx = releaseVersionContext(req.params.project);
    if (ctx.error) return res.status(ctx.code).json({ ok: false, error: ctx.error, details: ctx.details || [] });
    const groupId = String(req.body?.groupId || '').trim();
    const durableGroup = groupId ? getReleaseGroup(getDb(), groupId) : null;
    if (groupId && (!durableGroup || durableGroup.project !== req.params.project || durableGroup.state !== 'staged')) {
      return res.status(409).json({ ok: false, error: 'The staged release group was not found or is no longer awaiting preflight.' });
    }
    const intendedVersion = String(durableGroup?.version || req.body?.version || '').trim();
    const versionCommit = String(durableGroup?.version_commit || req.body?.versionCommit || '').trim().toLowerCase();
    const releaseTag = String(durableGroup?.tag || req.body?.tag || '').trim();
    const pendingRef = String(durableGroup?.pending_ref || req.body?.pendingRef || '').trim() || null;
    const rawParticipants = durableGroup
      ? durableGroup.members.map(member => ({
          target: member.target,
          platform: member.platform,
          nodeId: member.assigned_node_id,
          nodeLabel: member.assigned_node_label || member.assigned_node_id,
        }))
      : (Array.isArray(req.body?.participants) ? req.body.participants : []);
    if (!SEMVER_PATTERN.test(intendedVersion) || !/^[0-9a-f]{40}$/.test(versionCommit) || !/^v\d+\.\d+\.\d+$/.test(releaseTag)) {
      return res.status(400).json({ ok: false, error: 'Release group preflight requires the intended version and its recorded commit/tag.' });
    }
    if (!rawParticipants.length || rawParticipants.length > 8) {
      return res.status(400).json({ ok: false, error: 'Release group preflight requires between one and eight participating targets.' });
    }
    const expectedTargets = Object.entries(ctx.releaseConfig?.targets || {})
      .filter(([, targetConfig]) => targetConfig?.storeBound === true && ['apk', 'aab', 'ipa'].includes(String(targetConfig.kind || '').toLowerCase()))
      .map(([target]) => target);
    const submittedTargets = rawParticipants.map(entry => String(entry?.target || '').trim()).filter(Boolean);
    const missingTargets = expectedTargets.filter(target => !submittedTargets.includes(target));
    if (missingTargets.length || new Set(submittedTargets).size !== submittedTargets.length) {
      return res.status(400).json({
        ok: false,
        error: missingTargets.length
          ? `Release group preflight is missing participating target(s): ${missingTargets.join(', ')}.`
          : 'Release group preflight contains a duplicate participating target.',
      });
    }
    const participants = [];
    for (const entry of rawParticipants) {
      const target = String(entry?.target || '').trim();
      const targetConfig = ctx.releaseConfig?.targets?.[target];
      if (!targetConfig || targetConfig.storeBound !== true || !['apk', 'aab', 'ipa'].includes(String(targetConfig.kind || '').toLowerCase())) {
        return res.status(400).json({ ok: false, error: `Release group target ${target || '[missing]'} is not a store-classified native mobile target.` });
      }
      const nodeId = String(entry?.nodeId || '').trim();
      if (!nodeId) return res.status(400).json({ ok: false, error: `Release group target ${target} has no assigned node.` });
      participants.push({
        target,
        targetConfig,
        nodeId,
        nodeLabel: String(entry?.nodeLabel || nodeId).trim() || nodeId,
        // Locality is server-derived. A caller cannot label a remote node local
        // and turn the required relay inspection into another local read.
        isLocal: nodeId === 'local',
      });
    }
    const healthError = dispatchHealthFailure();
    if (healthError) return res.status(503).json({ ok: false, code: 'dispatch_node_degraded', error: healthError });
    const result = await runReleaseGroupPreflight({
      participants,
      intendedVersion,
      inspectLocal: participant => buildReleaseNodePreflight({
        project: req.params.project,
        projectRoot: ctx.projectRoot,
        target: participant.target,
        targetConfig: participant.targetConfig,
        releaseConfig: ctx.releaseConfig,
        intendedVersion,
        versionCommit,
        releaseTag,
        pendingRef,
        nodeId: participant.nodeId,
        nodeLabel: participant.nodeLabel,
        db: getDb(),
        verifyVersionCommit: values => pendingRef
          ? verifyStagedReleaseVersionCommit(ctx.projectRoot, { ...values, fetch: false })
          : verifyReleaseVersionCommitReachable(ctx.projectRoot, { ...values, fetch: false }),
      }),
      inspectRemote: participant => requestRemoteReleasePreflight(participant.nodeId, req.params.project, {
        target: participant.target,
        intendedVersion,
        versionCommit,
        releaseTag,
        pendingRef,
      }),
    });
    if (!result.ok && durableGroup) {
      const failed = failReleaseGroup(getDb(), durableGroup.id, {
        state: 'failed_acceptance', code: 'release_group_preflight_failed', reason: result.error || 'Release-group preflight failed.',
      });
      await discardReleaseGroupPending(failed);
    }
    res.status(result.ok ? 200 : 409).json(result);
  });

  app.get('/release/intents/:project', guard, (req, res) => {
    const tag = String(req.query?.tag || '').trim() || null;
    const db = getDb();
    const localId = localNodeId().toLowerCase();
    const repaired = repairLocalTerminalReleaseIntents(db, req.params.project, localId);
    if (repaired) log?.(`[release-intent] repaired-local-terminal project=${req.params.project} count=${repaired}`);
    // A self-build dispatched on this machine is recorded under this node's own
    // name (e.g. "ChrisPC"), never the literal string "local". The dashboard's
    // node roster only ever calls this machine "local", so without an explicit
    // marker it reads its own build as a foreign node's and refuses to stream
    // the log. Carrying the legacy build id for those rows also lets the panel
    // fold the intent and the local history row into one pane.
    const intents = listReleaseIntents(db, { project: req.params.project, tag })
      .map(intent => applyReleaseGroupReadModel(intent))
      .map(intent => {
        const assigned = String(intent?.assigned_node_id || '').trim().toLowerCase();
        const assignedIsLocal = !assigned || assigned === 'local' || assigned === localId;
        let legacyBuildId = null;
        if (assignedIsLocal && intent?.build_id) {
          try {
            legacyBuildId = db.prepare('SELECT CAST(legacy_build_id AS TEXT) AS legacy_build_id FROM self_builds WHERE build_id = ?')
              .get(String(intent.build_id))?.legacy_build_id ?? null;
          } catch { legacyBuildId = null; }
        }
        return { ...intent, assigned_is_local: assignedIsLocal, legacy_build_id: legacyBuildId };
      });
    res.json({ ok: true, intents });
  });

  app.get('/release/detect/:project', guard, (req, res) => {
    const cfg = currentConfig();
    const projectRoot = projectRootFromConfig(cfg, req.params.project);
    if (!projectRoot) return res.status(404).json({ error: 'Project not found.' });
    try {
      res.json(detectReleaseTargets(projectRoot, {
        projectSlug: req.params.project,
        projectMeta: cfg?.projects?.[req.params.project] || null,
      }));
    } catch (err) {
      res.status(400).json({ error: err?.message || 'Release target detection failed.' });
    }
  });

  app.post('/release/setup/:project', guard, express.json({ limit: '40kb' }), (req, res) => {
    const cfg = currentConfig();
    const projectRoot = projectRootFromConfig(cfg, req.params.project);
    if (!projectRoot) return res.status(404).json({ error: 'Project not found.' });
    try {
      writeReleaseConfig(projectRoot, req.body?.targets, {
        projectSlug: req.params.project,
        projectMeta: cfg?.projects?.[req.params.project] || null,
      });
      const release = readReleaseConfig(projectRoot, {
        projectSlug: req.params.project,
        projectMeta: cfg?.projects?.[req.params.project] || null,
      });
      if (!release.enabled) return res.status(400).json(release);
      res.json({ enabled: true, config: release.config });
    } catch (err) {
      res.status(400).json({ error: err?.message || 'Release setup failed.' });
    }
  });

  app.post('/release/build/:project', guard, express.json({ limit: '20kb' }), async (req, res) => {
    const cfg = currentConfig();
    const validation = validateReleaseBuildRequest({
      config: cfg,
      project: req.params.project,
      target: req.body?.target,
      platform: req.body?.platform,
      timeoutMs: req.body?.timeoutMs,
      uploadIntent: req.body?.uploadIntent,
    });
    if (!validation.ok) {
      let recorded = null;
      const requestedProject = String(req.params.project || '').trim();
      if (projectRootFromConfig(cfg, requestedProject)) {
        recorded = recordReleaseBuildFailure({
          project: requestedProject,
          target: req.body?.target || req.body?.platform,
          platform: req.body?.platform || 'unknown',
          error: validation.error,
          code: validation.typedError || 'build_preflight_failed',
          statusCode: validation.code || 400,
          db: getDb(),
          node: typeof getLocalNodeName === 'function' ? getLocalNodeName() : 'local',
        });
      }
      return res.status(validation.code || 400).json({
        ok: false,
        error: validation.error,
        ...(recorded ? { buildId: recorded.buildId, logPath: recorded.logPath } : {}),
        details: validation.details || [],
        ...(validation.typedError ? { typedError: validation.typedError } : {}),
      });
    }
    if (privateBuildRequested(req.body)) {
      try { assertPrivateBuildRequest(req.body, validation.releaseConfig.targets[validation.target]); }
      catch (error) { return res.status(400).json({ ok: false, error: error.message }); }
    }
    const releaseGroupId = String(req.body?.releaseGroupId || '').trim();
    const releaseGroup = releaseGroupId ? getReleaseGroup(getDb(), releaseGroupId) : null;
    const releaseGroupMember = releaseGroup ? getReleaseGroupMember(getDb(), releaseGroup.id, validation.target) : null;
    const assignedToThisNode = !releaseGroupMember
      || ['local', localNodeId()].includes(String(releaseGroupMember.assigned_node_id || '').trim());
    if (releaseGroupId && (!releaseGroup || !releaseGroupMember || !assignedToThisNode || releaseGroup.project !== validation.project
        || !['staged', 'accepted'].includes(releaseGroup.state))) {
      return res.status(409).json({ ok: false, code: 'release_group_unavailable', error: 'The release group is missing, terminal, assigned elsewhere, or does not contain this target.' });
    }
    if (releaseGroupMember?.build_id && ['running', 'artifact_verified'].includes(releaseGroupMember.state)) {
      return res.json({
        ok: true,
        reused: true,
        buildId: releaseGroupMember.build_id,
        status: releaseGroupMember.state,
        intentId: releaseGroupMember.intent_id,
        tag: releaseGroup.tag,
        releaseGroupId: releaseGroup.id,
      });
    }
    let versionRecord = null;
    try {
      if (releaseGroup) {
        versionRecord = {
          commit: releaseGroup.version_commit,
          sourceCommit: releaseGroup.source_commit,
          tag: releaseGroup.tag,
          pendingRef: releaseGroup.pending_ref,
          version: releaseGroup.version,
        };
      } else if (!privateBuildRequested(req.body) && req.body?.version !== null && req.body?.version !== undefined) {
        versionRecord = await ensureRequestedVersionRecorded({
          project: validation.project,
          projectRoot: validation.projectRoot,
          projectConfig: cfg?.projects?.[validation.project] || {},
          releaseConfig: validation.releaseConfig,
          version: req.body.version,
          onVersionEvent: event => logDispatchVersionEvent(validation.project, req.body.version, event),
        });
      }
    } catch (error) {
      logDispatchVersionFailure(validation.project, req.body?.version, error);
      return res.status(409).json({
        ok: false,
        code: error?.code || 'version_record_failed',
        diagnostic: error?.message || 'The requested release version could not be recorded.',
        error: error?.message || 'The requested release version could not be recorded.',
      });
    }
    const intent = versionRecord ? createReleaseIntent(getDb(), {
      project: validation.project,
      tag: versionRecord.tag,
      target: validation.target,
      platform: req.body?.platform || validation.releaseConfig.targets?.[validation.target]?.platform || validation.target,
      assignedNodeId: localNodeId(),
      sourceNodeId: localNodeId(),
      groupId: releaseGroup?.id || null,
    }) : null;
    const claim = intent ? claimReleaseIntent(getDb(), { id: intent.id, nodeId: localNodeId() }) : null;
    if (intent && !claim?.ok) return res.status(409).json({ ok: false, code: 'intent_claimed', error: 'This release target is already owned by another build worker.' });
    if (intent) updateReleaseIntent(getDb(), intent.id, { state: 'preparing' }, { leaseToken: claim.leaseToken });
    const result = startReleaseBuild({
      project: validation.project,
      projectRoot: validation.projectRoot,
      projectConfig: cfg?.projects?.[validation.project] || null,
      target: validation.target,
      uploadIntent: validation.uploadIntent,
      config: privateBuildRequested(req.body) ? privateBuildConfig(validation.releaseConfig) : validation.releaseConfig,
      db: getDb(),
      node: typeof getLocalNodeName === 'function' ? getLocalNodeName() : 'local',
      timeoutMs: validation.timeoutMs,
      log,
      requestedVersion: versionRecord ? undefined : req.body?.version,
      versionRecordCommit: versionRecord?.commit || null,
      requestedBuildNumber: req.body?.buildNumber,
      prepareVersion: (workspacePath, releaseConfig, requestedVersion) => setReleaseVersion(workspacePath, releaseConfig, requestedVersion),
      prepareWorktree: (worktreePath, releaseConfig, requestedVersion) => setReleaseVersion(worktreePath, releaseConfig, requestedVersion),
      // Legacy ungrouped Dispatch remains sourceRef: versionRecord ? `refs/tags/${versionRecord.tag}` : 'HEAD';
      // release groups substitute the staged ref until publication succeeds.
      sourceRef: releaseGroup ? releaseGroup.pending_ref : (versionRecord ? `refs/tags/${versionRecord.tag}` : 'HEAD'),
      isolatedSelfBuild: !!versionRecord,
      snapshotBuild: !versionRecord,
    });
    if (!result.ok) {
      if (intent) updateReleaseIntent(getDb(), intent.id, { state: 'failed', errorText: result.error || 'Build failed to start.' }, { leaseToken: claim.leaseToken });
      if (releaseGroup) {
        const failed = failReleaseGroup(getDb(), releaseGroup.id, {
          state: 'failed_acceptance', code: 'member_start_failed', reason: `${validation.target} failed to start: ${result.error || 'Build failed to start.'}`,
        });
        await discardReleaseGroupPending(failed);
      }
      return res.status(result.statusCode || 500).json({
        ok: false,
        error: result.error || 'Build failed to start.',
        ...(result.code ? { code: result.code } : {}),
        // Orbit-authored preflight text, redacted. Dispatch shows this so a
        // dependency or source-identity refusal names the real failed stage
        // instead of collapsing into a generic start failure.
        diagnostic: redactRemoteBuildText(result.error || ''),
      });
    }
    if (releaseGroup) markReleaseGroupMemberStarted(getDb(), releaseGroup.id, validation.target, { intentId: intent?.id, buildId: result.buildId });
    if (intent) {
      updateReleaseIntent(getDb(), intent.id, { state: 'running', buildId: result.buildId }, { leaseToken: claim.leaseToken });
      void Promise.resolve(result.promise).then(async () => {
        const row = getBuild(result.buildId, { db: getDb() });
        const logTail = row?.log_path ? await tailBuildLog(row.log_path, { lines: 300 }) : '';
        const terminalState = localIntentTerminalState(row) || 'failed';
        const succeeded = terminalState === 'succeeded';
        if (releaseGroup) {
          await settleReleaseGroupMember({ groupId: releaseGroup.id, target: validation.target, row, intentId: intent.id, logTail });
        } else {
          updateReleaseIntent(getDb(), intent.id, {
            state: terminalState,
            logTail,
            errorText: succeeded ? null : (row?.upload_message || row?.terminal_failure_reason || row?.verify_output || 'The target build failed.'),
          }, { leaseToken: claim.leaseToken });
        }
      }).catch((error) => {
        if (releaseGroup) {
          void settleReleaseGroupMember({
            groupId: releaseGroup.id,
            target: validation.target,
            row: { status: 'failed', error: error?.message || 'The target build failed.' },
            intentId: intent.id,
          });
        } else {
          updateReleaseIntent(getDb(), intent.id, {
            state: 'failed',
            errorText: error?.message || 'The target build failed.',
          }, { leaseToken: claim.leaseToken });
        }
      });
    }
    res.json({
      ok: true,
      buildId: result.buildId,
      legacyBuildId: result.legacyBuildId ?? null,
      logPath: result.logPath,
      status: result.status || 'running',
      intentId: intent?.id || null,
      tag: versionRecord?.tag || null,
      releaseGroupId: releaseGroup?.id || null,
      statusMessage: result.statusMessage || null,
      snapshotDigest: result.snapshotDigest || null,
      // Pre-launch identity: the exact version this build will carry and the
      // revision that records it, shown before any artifact exists.
      version: versionRecord?.version || req.body?.version || null,
      versionCommit: versionRecord?.commit || null,
      sourceCommit: versionRecord?.sourceCommit || result.sourceCommit || null,
    });
  });

  app.post('/release/build/:buildId/cancel', guard, async (req, res) => {
    try {
      const result = await cancelReleaseBuild(req.params.buildId, { db: getDb(), log });
      const payload = result.ok
        ? {
            ok: true,
            status: result.status,
            code: result.code,
            message: result.message,
            alreadyCancelling: result.alreadyCancelling === true,
            alreadyCancelled: result.alreadyCancelled === true,
          }
        : {
            ok: false,
            status: result.status,
            code: result.code,
            error: result.error || result.message || 'Build cancellation failed.',
          };
      res.status(result.statusCode || (result.ok ? 200 : 500)).json(payload);
    } catch (err) {
      log?.(`[dispatch-cancel] route failed for build ${req.params.buildId}: ${err?.message || err}`);
      res.status(500).json({ ok: false, code: 'cancel-failed', error: 'Build cancellation failed unexpectedly.' });
    }
  });

  app.post('/release/remote-build/:nodeId/:project', guard, express.json({ limit: '20kb' }), async (req, res) => {
    let intent = null;
    let releaseGroup = null;
    let releaseGroupMember = null;
    try {
      const versionContext = releaseVersionContext(req.params.project);
      if (versionContext.error) {
        return res.status(versionContext.code).json({ ok: false, error: versionContext.error, details: versionContext.details || [] });
      }
      let privateSource = null;
      if (privateBuildRequested(req.body)) {
        assertPrivateBuildRequest(req.body, versionContext.releaseConfig.targets?.[req.body?.target] || {});
        privateSource = await preparePrivateBuildSource(versionContext.projectRoot);
      }
      const releaseGroupId = String(req.body?.releaseGroupId || '').trim();
      releaseGroup = releaseGroupId ? getReleaseGroup(getDb(), releaseGroupId) : null;
      releaseGroupMember = releaseGroup ? getReleaseGroupMember(getDb(), releaseGroup.id, req.body?.target || req.body?.platform) : null;
      if (releaseGroupId && (!releaseGroup || !releaseGroupMember || releaseGroup.project !== req.params.project
          || releaseGroupMember.assigned_node_id !== req.params.nodeId || !['staged', 'accepted'].includes(releaseGroup.state))) {
        return res.status(409).json({ ok: false, code: 'release_group_unavailable', error: 'The release group is missing, terminal, assigned elsewhere, or does not contain this target.' });
      }
      if (releaseGroupMember?.build_id && ['running', 'artifact_verified'].includes(releaseGroupMember.state)) {
        return res.json({
          ok: true,
          reused: true,
          buildId: releaseGroupMember.build_id,
          targetNodeId: req.params.nodeId,
          status: releaseGroupMember.state,
          intentId: releaseGroupMember.intent_id,
          tag: releaseGroup.tag,
          releaseGroupId: releaseGroup.id,
        });
      }
      let versionRecord = null;
      try {
        versionRecord = releaseGroup
          ? {
              commit: releaseGroup.version_commit,
              sourceCommit: releaseGroup.source_commit,
              tag: releaseGroup.tag,
              pendingRef: releaseGroup.pending_ref,
              version: releaseGroup.version,
            }
          : (req.body?.version !== null && req.body?.version !== undefined
          ? await ensureRequestedVersionRecorded({
              project: req.params.project,
              projectRoot: versionContext.projectRoot,
              projectConfig: versionContext.projectConfig,
              releaseConfig: versionContext.releaseConfig,
              version: req.body.version,
              onVersionEvent: event => logDispatchVersionEvent(req.params.project, req.body.version, event),
            })
          : null);
      } catch (error) {
        logDispatchVersionFailure(req.params.project, req.body?.version, error);
        return res.status(409).json({
          ok: false,
          code: error?.code || 'version_record_failed',
          diagnostic: error?.message || 'The requested release version could not be recorded.',
          error: error?.message || 'The requested release version could not be recorded.',
        });
      }
      if (!privateSource && !versionRecord?.tag) return res.status(400).json({ ok: false, code: 'release_tag_required', error: 'Remote release builds require a published vX.Y.Z tag.' });
      intent = createReleaseIntent(getDb(), {
        project: req.params.project,
        tag: privateSource ? `snapshot:${privateSource.digest}` : versionRecord.tag,
        target: req.body?.target || req.body?.platform,
        platform: req.body?.platform || 'unknown',
        assignedNodeId: req.params.nodeId,
        sourceNodeId: localNodeId(),
        groupId: releaseGroup?.id || null,
      });
      const build = await requestRemoteBuild(req.params.nodeId, req.params.project, req.body?.target, {
        privateSource,
        platform: req.body?.platform,
        version: req.body?.version,
        buildNumber: req.body?.buildNumber,
        uploadIntent: req.body?.uploadIntent,
        tag: versionRecord?.tag || null,
        pendingRef: releaseGroup?.pending_ref || null,
        versionCommit: releaseGroup?.version_commit || null,
        releaseGroupId: releaseGroup?.id || null,
        releaseIntent: intent,
        idempotencyKey: req.body?.idempotencyKey || null,
      });
      if (releaseGroup) markReleaseGroupMemberStarted(getDb(), releaseGroup.id, releaseGroupMember.target, { intentId: intent.id, buildId: build.buildId });
      ensureRemoteBuildTail(req.params.nodeId, build.buildId, {
        project: req.params.project,
        platform: req.body?.platform,
        target: req.body?.target || req.body?.platform,
        intentId: intent.id,
        releaseGroupId: releaseGroup?.id || null,
        releaseGroupTarget: releaseGroupMember?.target || null,
        settleReleaseGroup: settleReleaseGroupMember,
      });
      updateReleaseIntent(getDb(), intent.id, { state: build.status === 'running' ? 'running' : 'preparing', buildId: build.buildId });
      res.json({
        ok: true,
        buildId: build.buildId,
        targetNodeId: req.params.nodeId,
        sourceCommit: privateSource?.sourceCommit || versionRecord.commit,
        tag: versionRecord?.tag || null,
        intentId: intent.id,
        releaseGroupId: releaseGroup?.id || null,
        status: build.status || 'preparing',
        statusMessage: build.statusMessage || 'Preparing an isolated build worktree at the verified revision.',
      });
    } catch (err) {
      const code = String(err?.code || 'remote_start_failed');
      if (intent) updateReleaseIntent(getDb(), intent.id, {
        state: code === 'node_offline' || code === 'missing_node' ? 'offline' : 'failed',
        errorText: err?.userMessage || err?.message || 'The selected build machine could not start this build.',
      });
      if (releaseGroup) {
        const failed = failReleaseGroup(getDb(), releaseGroup.id, {
          state: 'failed_acceptance', code: 'member_start_failed', reason: `${releaseGroupMember?.target || req.body?.target || 'Remote target'} failed to start: ${err?.userMessage || err?.message || 'Remote build start failed.'}`,
        });
        await discardReleaseGroupPending(failed);
      }
      // The relay may return host paths or credentials in its raw failure. Keep a
      // redacted diagnostic in the authorized server log; the dashboard receives
      // only the classified, user-safe message from remote-build-client.
      log?.(`[remote-build] start rejected node=${req.params.nodeId} project=${req.params.project} target=${req.body?.target || req.body?.platform || 'unknown'} code=${code} diagnostic=${err?.diagnostic || 'none'}`);
      res.status(REMOTE_BUILD_STATUS_BY_CODE[code] || Number(err?.statusCode) || 502).json({
        ok: false,
        code,
        error: redactReleaseIntentText(err?.userMessage || err?.message || 'The selected build machine could not start this build.'),
        intentId: intent?.id || null,
      });
    }
  });

  // Mobile Builds is intentionally a narrow wrapper over the generic relay
  // build RPC.  It accepts neither a command nor an arbitrary release target.
  app.get('/release/mobile-capability/:nodeId/:project', guard, async (req, res) => {
    try {
      const capability = await fetchRemoteBuildCapability(req.params.nodeId, req.params.project);
      res.json({ ok: true, capability });
    } catch (err) {
      res.status(502).json({ ok: false, error: err?.message || 'Build capability could not be loaded.' });
    }
  });

  app.get('/release/mobile-macs/:project', guard, (_req, res) => {
    const macs = getRemoteBuildNodes().filter(node => node.online && node.platform === 'darwin');
    res.json({ ok: true, macs });
  });

  app.post('/release/mobile-build/:nodeId/:project', guard, express.json({ limit: '10kb' }), async (req, res) => {
    const action = req.body?.action;
    if (action !== 'ios-build' && action !== 'ios-ship') return res.status(400).json({ ok: false, error: 'Invalid iOS build action.' });
    let intent = null;
    try {
      const capability = await fetchRemoteBuildCapability(req.params.nodeId, req.params.project);
      const actionAvailable = action === 'ios-ship' ? capability.iosShipConfigured : capability.iosBuildConfigured;
      if (!capability.online || !capability.projectAvailable || capability.iosProjectAvailable === false || capability.toolchainReady === false || actionAvailable === false) {
        return res.status(409).json({ ok: false, error: capability.reason || 'The selected Mac is not ready for this iOS build.' });
      }
      const versionContext = releaseVersionContext(req.params.project);
      if (versionContext.error) return res.status(versionContext.code).json({ ok: false, error: versionContext.error });
      const requestedVersion = String(req.body?.version || await getReleaseVersion(versionContext.projectRoot, versionContext.releaseConfig)).trim();
      let versionRecord;
      try {
        versionRecord = await ensureRequestedVersionRecorded({
          project: req.params.project,
          projectRoot: versionContext.projectRoot,
          projectConfig: versionContext.projectConfig,
          releaseConfig: versionContext.releaseConfig,
          version: requestedVersion,
          onVersionEvent: event => logDispatchVersionEvent(req.params.project, requestedVersion, event),
        });
      } catch (error) {
        logDispatchVersionFailure(req.params.project, requestedVersion, error);
        throw error;
      }
      intent = createReleaseIntent(getDb(), {
        project: req.params.project,
        tag: versionRecord.tag,
        target: action === 'ios-ship' ? 'ios-release' : 'ios-debug',
        platform: 'ios',
        assignedNodeId: req.params.nodeId,
        sourceNodeId: localNodeId(),
      });
      const build = await requestRemoteBuild(req.params.nodeId, req.params.project, null, {
        platform: 'ios',
        action,
        version: requestedVersion,
        buildNumber: req.body?.buildNumber,
        tag: versionRecord.tag,
        releaseIntent: intent,
      });
      const targetNodeId = build.nodeId || req.params.nodeId;
      ensureRemoteBuildTail(targetNodeId, build.buildId, {
        project: req.params.project, platform: 'ios', action,
        target: action === 'ios-ship' ? 'ios-release' : 'ios-debug',
        intentId: intent.id,
      });
      updateReleaseIntent(getDb(), intent.id, { state: build.status === 'running' ? 'running' : 'preparing', buildId: build.buildId });
      res.json({
        ok: true,
        buildId: build.buildId,
        targetNodeId,
        action,
        reused: build.reused === true,
        sourceCommit: versionRecord.commit,
        tag: versionRecord.tag,
        intentId: intent.id,
        status: build.status || 'preparing',
        statusMessage: build.statusMessage || 'Preparing an isolated build worktree at the verified revision.',
      });
    } catch (err) {
      const code = String(err?.code || 'remote_start_failed');
      if (intent) updateReleaseIntent(getDb(), intent.id, { state: code === 'node_offline' ? 'offline' : 'failed', errorText: err?.userMessage || err?.message });
      res.status(REMOTE_BUILD_STATUS_BY_CODE[code] || Number(err?.statusCode) || 502).json({
        ok: false,
        code,
        error: err?.userMessage || err?.message || 'Build failed to start.',
      });
    }
  });

  app.get('/release/remote-builds/:nodeId/:project', guard, async (req, res) => {
    try {
      const result = await fetchRemoteHistory(req.params.nodeId, req.params.project);
      const targetNodeId = result.node?.nodeId || req.params.nodeId;
      const { shown, truncated } = capRemoteBuilds(result.builds);
      const builds = shown.map(row => applyReleaseGroupReadModel(row));
      const releaseIntents = listReleaseIntents(getDb(), { project: req.params.project, limit: 500 });
      for (const row of builds) {
        const buildId = row?.id || row?.buildId;
        const linkedIntent = row?.release_intent_id ? getReleaseIntent(getDb(), row.release_intent_id) : null;
        const intent = linkedIntent && remoteHistoryIntentMatches(linkedIntent, row, targetNodeId, req.params.project)
          ? linkedIntent
          : releaseIntents.find(candidate => remoteHistoryIntentMatches(candidate, row, targetNodeId, req.params.project)) || null;
        if (intent) reconcileRemoteHistoryIntent(intent, row, targetNodeId, req.params.project);
        if (localIntentTerminalState(row)) {
          for (const identity of [row?.id, row?.buildId, row?.self_build_id, row?.selfBuildId]) {
            const record = remoteBuildTails.get(remoteBuildKey(targetNodeId, identity));
            if (record) reconcileRemoteBuildHistoryRecord(record, [row], { source: 'history' });
          }
        }
        const running = row?.status === 'running' || row?.status === 'preparing' || row?.live?.running === true;
        if (running && buildId) {
          const record = ensureRemoteBuildTail(targetNodeId, buildId, {
            project: req.params.project,
            platform: row?.platform || 'ios',
            target: row?.target || null,
            intentId: row?.release_intent_id || null,
            identityAliases: [row?.self_build_id, row?.selfBuildId],
          });
          if (record && (!record.terminal || record.status?.status === 'unresolved')) {
            reconcileRemoteBuildHistoryRecord(record, [row], { source: 'history' });
          }
        }
      }
      res.json({
        ok: true,
        targetNodeId,
        node: result.node || null,
        builds,
        ...(truncated ? { truncated } : {}),
      });
    } catch (err) {
      res.status(502).json({ ok: false, error: err?.message || 'Build history could not be loaded.' });
    }
  });

  app.get('/release/remote-build/:nodeId/:buildId/tail', guard, (req, res) => {
    const record = ensureRemoteBuildTail(req.params.nodeId, req.params.buildId);
    res.type('text/plain').send(remoteTailLines(record?.tail || '', req.query.lines));
  });

  app.get('/release/remote-build/:nodeId/:buildId', guard, (req, res) => {
    const record = ensureRemoteBuildTail(req.params.nodeId, req.params.buildId);
    if (!record?.status) return res.status(404).json({ ok: false, error: 'Build not found.' });
    res.json({ ok: true, build: applyReleaseGroupReadModel(record.status) });
  });

  app.post('/release/remote-build/:nodeId/:buildId/cancel', guard, express.json({ limit: '10kb' }), async (req, res) => {
    try {
      const result = await requestRemoteBuildCancellation(req.params.nodeId, req.params.buildId, {
        idempotencyKey: req.body?.idempotencyKey || null,
      });
      res.json({ ok: true, status: result.status || 'cancelled', code: result.code || 'cancelled', message: result.message || null, typedResult: result.typedResult || null });
    } catch (error) {
      res.status(Number(error?.statusCode) || 502).json({
        ok: false,
        status: error?.cancellationStatus || null,
        code: error?.cancellationCode || 'remote-cancel-failed',
        error: error?.message || 'Remote build cancellation failed.',
      });
    }
  });

  app.get('/release/builds/:project', guard, async (req, res) => {
    const project = String(req.params.project || '').trim();
    const projectRoot = projectRootFromConfig(currentConfig(), project);
    const rows = listBuilds(project, { limit: req.query.limit, db: getDb() });
    // Perf recovery lane F: applyRecordedProvenance can shell out to git (rev-parse/log/show)
    // when a build has no cached provenance record. It runs off the event loop now (see
    // release-provenance.js), so run every row concurrently instead of serially blocking.
    const builds = await Promise.all(rows.map(row => applyRecordedProvenance(serializeBuild(row), projectRoot)));
    res.json({ ok: true, builds });
  });

  function retentionContext(project) {
    const cfg = currentConfig();
    const projectRoot = projectRootFromConfig(cfg, project);
    if (!projectRoot) return { error: 'Project not found.', statusCode: 404 };
    const release = readReleaseConfig(projectRoot, { projectSlug: project, projectMeta: cfg?.projects?.[project] || null });
    return release.enabled ? { projectRoot, releaseConfig: release.config } : { error: RELEASE_CONFIG_ERROR, statusCode: 400 };
  }

  app.get('/release/artifacts/:project/reclaimable', guard, (req, res) => {
    const project = String(req.params.project || '').trim(); const ctx = retentionContext(project);
    if (ctx.error) return res.status(ctx.statusCode).json({ ok: false, error: ctx.error });
    const preview = retentionPreview({ db: getDb(), project, config: ctx.releaseConfig });
    res.json({ ok: true, bytes: preview.artifacts.reduce((sum, item) => sum + Number(item?.size || 0), 0), builds: preview.prune.map(row => row.id), keep: preview.keep });
  });

  app.post('/release/artifacts/:project/prune', guard, (req, res) => {
    const project = String(req.params.project || '').trim(); const ctx = retentionContext(project);
    if (ctx.error) return res.status(ctx.statusCode).json({ ok: false, error: ctx.error });
    res.json({ ok: true, ...pruneArtifacts({ db: getDb(), project, projectRoot: ctx.projectRoot, config: ctx.releaseConfig }) });
  });

  app.post('/release/artifacts/:project/:buildId/prune', guard, (req, res) => {
    const project = String(req.params.project || '').trim(); const ctx = retentionContext(project);
    if (ctx.error) return res.status(ctx.statusCode).json({ ok: false, error: ctx.error });
    res.json({ ok: true, ...pruneArtifacts({ db: getDb(), project, projectRoot: ctx.projectRoot, config: ctx.releaseConfig, buildId: req.params.buildId }) });
  });

  app.get('/release/builds/:project/history', guard, async (req, res) => {
    const cfg = currentConfig();
    const project = String(req.params.project || '').trim();
    if (!projectRootFromConfig(cfg, project)) return res.status(404).json({ error: 'Project not found.' });
    res.json(await readBuildHistory(project, { limit: req.query.limit }));
  });

  app.get('/release/build/:buildId', guard, async (req, res) => {
    const row = getBuild(req.params.buildId, { db: getDb() });
    if (!row) return res.status(404).json({ ok: false, error: 'Build not found.' });
    const projectRoot = projectRootFromConfig(currentConfig(), row.project);
    res.json({ ok: true, build: await applyRecordedProvenance(serializeBuild(row), projectRoot) });
  });

  app.get('/release/build/:buildId/log', guard, async (req, res) => {
    const row = getBuild(req.params.buildId, { db: getDb() });
    if (!row) return res.status(404).type('text/plain').send('Build not found.');
    const tail = await tailBuildLog(row.log_path, { lines: req.query.lines });
    res.type('text/plain').send(tail);
  });

  app.post('/release/build/:buildId/upload', guard, async (req, res) => {
    const row = getBuild(req.params.buildId, { db: getDb() });
    if (!row) return res.status(404).json({ ok: false, error: 'Build not found.' });
    const cfg = currentConfig();
    const projectRoot = projectRootFromConfig(cfg, row.project);
    if (!projectRoot) return res.status(404).json({ ok: false, error: 'Project not found.' });
    const release = readReleaseConfig(projectRoot, { projectSlug: row.project, projectMeta: cfg.projects?.[row.project] });
    const result = await resumeMobileReleaseUpload({ buildId: row.id, db: getDb(), projectRoot,
      projectConfig: cfg.projects?.[row.project], config: release.config, log });
    res.status(result.ok ? 200 : 409).json(result);
  });

  function publishContext(buildId) {
    const row = getBuild(buildId, { db: getDb() });
    if (!row) return { row: null };
    const cfg = currentConfig();
    const projectRoot = projectRootFromConfig(cfg, row.project);
    if (!projectRoot) return { row, error: 'Project not found.', statusCode: 404 };
    const release = readReleaseConfig(projectRoot, {
      projectSlug: row.project,
      projectMeta: cfg?.projects?.[row.project] || null,
    });
    if (!release.enabled) return { row, error: RELEASE_CONFIG_ERROR, details: release.details || [], statusCode: 400 };
    return {
      row,
      projectRoot,
      releaseConfig: release.config,
      localNode: typeof getLocalNodeName === 'function' ? getLocalNodeName() : 'local',
    };
  }

  app.get('/release/publish/:buildId/preflight', guard, async (req, res) => {
    const ctx = publishContext(req.params.buildId);
    if (!ctx.row) return res.status(404).json({ ok: false, error: 'Build not found.', checks: [] });
    if (ctx.error) return res.status(ctx.statusCode || 400).json({ ok: false, error: ctx.error, details: ctx.details || [], checks: [] });
    const result = await buildPublishPreflight({
      buildId: req.params.buildId,
      config: ctx.releaseConfig,
      projectRoot: ctx.projectRoot,
      localNode: ctx.localNode,
      db: getDb(),
    });
    res.json({
      ok: result.ok,
      error: result.error,
      checks: result.checks,
    });
  });

  // Bring a remote-origin build's files here and verify them. This is the only
  // way a remote build becomes publishable from this node; it does not, and must
  // not, change who built it.
  app.post('/release/publish/:buildId/fetch-artifacts', guard, async (req, res) => {
    const ctx = publishContext(req.params.buildId);
    if (!ctx.row) return res.status(404).json({ ok: false, error: 'Build not found.' });
    if (ctx.error) return res.status(ctx.statusCode || 400).json({ ok: false, error: ctx.error, details: ctx.details || [] });
    const result = await fetchBuildArtifactsForPublish({
      buildId: req.params.buildId,
      projectRoot: ctx.projectRoot,
      localNode: ctx.localNode,
      db: getDb(),
      log,
    });
    res.status(result.statusCode || (result.ok ? 200 : 409)).json({
      ok: result.ok,
      code: result.code,
      message: result.message || null,
      error: result.ok ? null : (result.error || result.message || null),
      buildNode: result.buildNode || null,
    });
  });

  app.post('/release/publish/:buildId', guard, async (req, res) => {
    const ctx = publishContext(req.params.buildId);
    if (!ctx.row) return res.status(404).json({ ok: false, error: 'Build not found.' });
    if (ctx.error) return res.status(ctx.statusCode || 400).json({ ok: false, error: ctx.error, details: ctx.details || [] });
    const started = await startPublishDraft({
      buildId: req.params.buildId,
      config: ctx.releaseConfig,
      projectRoot: ctx.projectRoot,
      localNode: ctx.localNode,
      db: getDb(),
      log,
    });
    if (!started.ok) {
      return res.status(started.statusCode || 409).json({ ok: false, error: started.error, checks: started.checks || [] });
    }
    const result = await started.promise;
    if (!result.ok) return res.status(500).json({ ok: false, error: result.error || 'Publish failed.', checks: started.checks || [] });
    res.json({ ok: true, publish_state: result.publish_state, publish_url: result.publish_url });
  });

  app.post('/release/golive/:buildId', guard, async (req, res) => {
    const ctx = publishContext(req.params.buildId);
    if (!ctx.row) return res.status(404).json({ ok: false, error: 'Build not found.' });
    if (ctx.error) return res.status(ctx.statusCode || 400).json({ ok: false, error: ctx.error, details: ctx.details || [] });
    const result = await goLivePublish({
      buildId: req.params.buildId,
      config: ctx.releaseConfig,
      projectRoot: ctx.projectRoot,
      localNode: ctx.localNode,
      db: getDb(),
      log,
    });
    if (!result.ok) return res.status(result.statusCode || 500).json({ ok: false, error: result.error || 'Could not publish this release.' });
    res.json(result);
  });

  app.get('/release/publish/:buildId/log', guard, async (req, res) => {
    const row = getBuild(req.params.buildId, { db: getDb() });
    if (!row) return res.status(404).type('text/plain').send('Build not found.');
    const tail = await tailPublishLog(getPublishLogPath(req.params.buildId, { db: getDb() }), { lines: req.query.lines });
    res.type('text/plain').send(tail);
  });

  function resolveDispatchNode(requestedNodeId, { requireDarwin = false } = {}) {
    const nodes = getRemoteBuildNodes();
    const query = String(requestedNodeId || '').trim();
    if (query) {
      const lower = query.toLowerCase();
      const match =
        nodes.find(n => String(n?.nodeId || '').toLowerCase() === lower)
        || nodes.find(n => String(n?.nodeId || '').toLowerCase().startsWith(lower))
        || nodes.find(n => String(n?.label || n?.nodeLabel || '').toLowerCase() === lower);
      if (!match) {
        return {
          error: {
            ok: false,
            code: 'unknown_node',
            error: `Remote build node "${query}" was not found. Call orbit_dispatch_nodes to see available nodes.`,
          },
        };
      }
      if (requireDarwin && match.platform !== 'darwin') {
        return {
          error: {
            ok: false,
            code: 'mac_required',
            error: `Node "${match.label || match.nodeId}" is ${match.platform || 'non-macOS'}; iOS builds require an online macOS node.`,
          },
        };
      }
      return { node: match };
    }

    const candidates = nodes.filter(n => n.online && (!requireDarwin || n.platform === 'darwin'));
    if (candidates.length === 1) return { node: candidates[0] };
    if (candidates.length === 0) {
      return {
        error: {
          ok: false,
          code: requireDarwin ? 'no_mac_online' : 'no_remote_node_online',
          error: requireDarwin
            ? 'No online Mac build node is connected to Orbit Dispatch.'
            : 'No online remote build node is connected to Orbit Dispatch.',
        },
      };
    }
    return {
      error: {
        ok: false,
        code: 'ambiguous_node',
        error: `Multiple online ${requireDarwin ? 'Mac ' : ''}nodes are connected (${candidates.map(n => n.label || n.nodeId).join(', ')}). Pass node_id explicitly.`,
      },
    };
  }

  return {
    async listNodes({ project = null } = {}) {
      const nodes = getRemoteBuildNodes();
      const macs = nodes.filter(n => n.online && n.platform === 'darwin');
      const capabilities = {};
      if (project) {
        await Promise.all(macs.map(async (mac) => {
          try {
            capabilities[mac.nodeId] = await fetchRemoteBuildCapability(mac.nodeId, project);
          } catch (err) {
            capabilities[mac.nodeId] = { online: mac.online, error: err?.message || 'Capability check failed.' };
          }
        }));
      }
      return {
        nodes,
        onlineMacCount: macs.length,
        ...(project ? { project, capabilities } : {}),
      };
    },

    async startMobileBuild({ project, nodeId = null, action, version = null, buildNumber = null } = {}) {
      if (action !== 'ios-build' && action !== 'ios-ship') {
        return { ok: false, code: 'invalid_action', error: 'Invalid iOS build action.' };
      }
      const resolved = resolveDispatchNode(nodeId, { requireDarwin: true });
      if (resolved.error) return resolved.error;
      const targetNode = resolved.node;
      let intent = null;
      try {
        const capability = await fetchRemoteBuildCapability(targetNode.nodeId, project);
        const actionAvailable = action === 'ios-ship' ? capability.iosShipConfigured : capability.iosBuildConfigured;
        if (!capability.online || !capability.projectAvailable || capability.iosProjectAvailable === false || capability.toolchainReady === false || actionAvailable === false) {
          return { ok: false, code: 'node_not_ready', error: capability.reason || 'The selected Mac is not ready for this iOS build.', capability };
        }
        const versionContext = releaseVersionContext(project);
        if (versionContext.error) return { ok: false, code: 'version_context_error', error: versionContext.error };
        const requestedVersion = String(version || await getReleaseVersion(versionContext.projectRoot, versionContext.releaseConfig)).trim();
        let versionRecord;
        try {
          versionRecord = await ensureRequestedVersionRecorded({
            project,
            projectRoot: versionContext.projectRoot,
            projectConfig: versionContext.projectConfig,
            releaseConfig: versionContext.releaseConfig,
            version: requestedVersion,
            onVersionEvent: event => logDispatchVersionEvent(project, requestedVersion, event),
          });
        } catch (error) {
          logDispatchVersionFailure(project, requestedVersion, error);
          throw error;
        }
        intent = createReleaseIntent(getDb(), {
          project,
          tag: versionRecord.tag,
          target: action === 'ios-ship' ? 'ios-release' : 'ios-debug',
          platform: 'ios',
          assignedNodeId: targetNode.nodeId,
          sourceNodeId: localNodeId(),
        });
        const build = await requestRemoteBuild(targetNode.nodeId, project, null, {
          platform: 'ios',
          action,
          version: requestedVersion,
          buildNumber: buildNumber ?? undefined,
          tag: versionRecord.tag,
          releaseIntent: intent,
        });
        const targetNodeId = build.nodeId || targetNode.nodeId;
        ensureRemoteBuildTail(targetNodeId, build.buildId, {
          project,
          platform: 'ios',
          action,
          target: action === 'ios-ship' ? 'ios-release' : 'ios-debug',
          intentId: intent.id,
        });
        updateReleaseIntent(getDb(), intent.id, { state: build.status === 'running' ? 'running' : 'preparing', buildId: build.buildId });
        return {
          ok: true,
          buildId: build.buildId,
          targetNodeId,
          nodeLabel: targetNode.label || targetNode.nodeLabel || targetNodeId,
          action,
          version: requestedVersion,
          reused: build.reused === true,
          sourceCommit: versionRecord.commit,
          tag: versionRecord.tag,
          intentId: intent.id,
          status: build.status || 'preparing',
          statusMessage: build.statusMessage || 'Preparing an isolated build worktree at the verified revision.',
        };
      } catch (err) {
        const code = String(err?.code || 'remote_start_failed');
        if (intent) updateReleaseIntent(getDb(), intent.id, { state: code === 'node_offline' ? 'offline' : 'failed', errorText: err?.userMessage || err?.message });
        return {
          ok: false,
          code,
          error: err?.userMessage || err?.message || 'Build failed to start.',
        };
      }
    },

    async startRemoteBuild({ project, nodeId, target, platform = null, version = null, buildNumber = null, uploadIntent = null, idempotencyKey = null } = {}) {
      const resolved = resolveDispatchNode(nodeId, { requireDarwin: false });
      if (resolved.error) return resolved.error;
      const targetNode = resolved.node;
      let intent = null;
      try {
        const versionContext = releaseVersionContext(project);
        if (versionContext.error) {
          return { ok: false, code: 'version_context_error', error: versionContext.error, details: versionContext.details || [] };
        }
        const requestedVersion = String(version || await getReleaseVersion(versionContext.projectRoot, versionContext.releaseConfig)).trim();
        let versionRecord;
        try {
          versionRecord = await ensureRequestedVersionRecorded({
            project,
            projectRoot: versionContext.projectRoot,
            projectConfig: versionContext.projectConfig,
            releaseConfig: versionContext.releaseConfig,
            version: requestedVersion,
            onVersionEvent: event => logDispatchVersionEvent(project, requestedVersion, event),
          });
        } catch (error) {
          logDispatchVersionFailure(project, requestedVersion, error);
          throw error;
        }
        if (!versionRecord?.tag) {
          return { ok: false, code: 'release_tag_required', error: 'Remote release builds require a published vX.Y.Z tag.' };
        }
        intent = createReleaseIntent(getDb(), {
          project,
          tag: versionRecord.tag,
          target: target || platform,
          platform: platform || 'unknown',
          assignedNodeId: targetNode.nodeId,
          sourceNodeId: localNodeId(),
        });
        const build = await requestRemoteBuild(targetNode.nodeId, project, target, {
          platform: platform || undefined,
          version: requestedVersion,
          buildNumber: buildNumber ?? undefined,
          uploadIntent: uploadIntent || undefined,
          tag: versionRecord.tag,
          releaseIntent: intent,
          idempotencyKey: idempotencyKey || null,
        });
        const targetNodeId = build.nodeId || targetNode.nodeId;
        ensureRemoteBuildTail(targetNodeId, build.buildId, {
          project,
          platform: platform || undefined,
          target: target || platform,
          intentId: intent.id,
        });
        updateReleaseIntent(getDb(), intent.id, { state: build.status === 'running' ? 'running' : 'preparing', buildId: build.buildId });
        return {
          ok: true,
          buildId: build.buildId,
          targetNodeId,
          nodeLabel: targetNode.label || targetNode.nodeLabel || targetNodeId,
          target,
          version: requestedVersion,
          reused: build.reused === true,
          sourceCommit: versionRecord.commit,
          tag: versionRecord.tag,
          intentId: intent.id,
          status: build.status || 'preparing',
        };
      } catch (err) {
        const code = String(err?.code || 'remote_start_failed');
        if (intent) updateReleaseIntent(getDb(), intent.id, { state: code === 'node_offline' ? 'offline' : 'failed', errorText: err?.userMessage || err?.message });
        return {
          ok: false,
          code,
          error: err?.userMessage || err?.message || 'Remote build failed to start.',
        };
      }
    },

    async getBuildStatus({ project = null, nodeId = null, buildId = null, tailLines = 60 } = {}) {
      const resolved = resolveDispatchNode(nodeId, { requireDarwin: !nodeId });
      if (resolved.error) return resolved.error;
      const targetNode = resolved.node;
      let builds = null;
      let targetNodeId = targetNode.nodeId;
      let nodeInfo = null;
      if (project) {
        const history = await fetchRemoteHistory(targetNode.nodeId, project);
        targetNodeId = history.node?.nodeId || targetNode.nodeId;
        nodeInfo = history.node || null;
        const { shown } = capRemoteBuilds(history.builds);
        builds = shown.map(row => applyReleaseGroupReadModel(row));
        for (const row of builds) {
          const rowBuildId = row?.id || row?.buildId;
          if (localIntentTerminalState(row)) {
            for (const identity of [row?.id, row?.buildId, row?.self_build_id, row?.selfBuildId]) {
              const rec = remoteBuildTails.get(remoteBuildKey(targetNodeId, identity));
              if (rec) reconcileRemoteBuildHistoryRecord(rec, [row], { source: 'history' });
            }
          } else if ((row?.status === 'running' || row?.status === 'preparing' || row?.live?.running === true) && rowBuildId) {
            const rec = ensureRemoteBuildTail(targetNodeId, rowBuildId, {
              project,
              platform: row?.platform || 'ios',
              target: row?.target || null,
              intentId: row?.release_intent_id || null,
              identityAliases: [row?.self_build_id, row?.selfBuildId],
            });
            if (rec && (!rec.terminal || rec.status?.status === 'unresolved')) {
              reconcileRemoteBuildHistoryRecord(rec, [row], { source: 'history' });
            }
          }
        }
      }

      if (buildId) {
        const record = ensureRemoteBuildTail(targetNodeId, buildId);
        const fromHistory = Array.isArray(builds)
          ? builds.find(row => String(row?.id || row?.buildId || '') === String(buildId)) || null
          : null;
        const build = fromHistory || (record?.status ? applyReleaseGroupReadModel(record.status) : null);
        if (!build) {
          return { ok: false, code: 'build_not_found', error: `Remote build "${buildId}" was not found on node ${targetNodeId}.` };
        }
        return {
          ok: true,
          targetNodeId,
          build,
          tail: tailLines > 0 ? remoteTailLines(record?.tail || '', tailLines) : '',
        };
      }

      return {
        ok: true,
        targetNodeId,
        node: nodeInfo,
        builds: builds || [],
      };
    },

    async cancelBuild({ nodeId = null, buildId, idempotencyKey = null } = {}) {
      const resolved = resolveDispatchNode(nodeId, { requireDarwin: !nodeId });
      if (resolved.error) return resolved.error;
      const targetNode = resolved.node;
      try {
        const cancelled = await requestRemoteBuildCancellation(targetNode.nodeId, buildId, {
          idempotencyKey: idempotencyKey || null,
        });
        return {
          ok: true,
          targetNodeId: targetNode.nodeId,
          buildId,
          status: cancelled.status || 'cancelled',
          code: cancelled.code || 'cancelled',
          message: cancelled.message || null,
          typedResult: cancelled.typedResult || null,
        };
      } catch (error) {
        return {
          ok: false,
          status: error?.cancellationStatus || null,
          code: error?.cancellationCode || 'remote-cancel-failed',
          error: error?.message || 'Remote build cancellation failed.',
        };
      }
    },
  };
}
