import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execGitInWorker } from '../git-executor.js';
import { isCompletionLogPath, isSessionHandoffPath } from '../git-exclude.js';
import { log } from '../logger.js';
import {
  cleanupReleaseWorktreeAsync,
  createReleaseWorktreeAsync,
  resolvePinnedCommitAsync,
} from './release-self-build.js';

const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const FULL_COMMIT_RE = /^[0-9a-f]{40}$/i;
const PENDING_REF_RE = /^refs\/orbit\/release-pending\/[A-Za-z0-9._-]{6,200}$/;
const versionCommitCache = new Map();
// A version with no recording commit can gain one later, so the negative answer
// expires. The expensive part it guards is a `git log --all -G` pickaxe scan.
const UNRECORDED_VERSION_TTL_MS = 5 * 60_000;
// Dispatch v2.163.61's pre-push call window was bounded at 172s (orbit.log.1 lines
// 51982-53728); projection commits arrived about every 42s (#8071 evidence).
// ceil(172 / 42) = 5 retries covers that window's competing projections.
// This replaces unconditional rejection of log-only drift, with no wait/timer.
const COMPLETION_LOG_PUSH_RETRIES = 5;

function gitEnv() {
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[name];
  }
  return env;
}

// Perf recovery lane F: this used to be a synchronous execFileSync, which
// blocked the whole server's event loop for the duration of every git call
// made through it — measured tonight as GET /release/builds/:project
// stalling 13.0s on `git rev-parse` alone. It now routes through the shared
// git-executor worker pool (src/git-executor.js), exactly like every other
// hot-path git call in this codebase. There is deliberately NO sync fallback.
async function git(projectRoot, args, options = {}) {
  const { trimOutput = true, ...gitOptions } = options;
  const { stdout } = await execGitInWorker(resolve(projectRoot), args, {
    label: 'release-provenance',
    timeout: 30_000,
    env: gitEnv(),
    ...gitOptions,
  });
  const output = String(stdout || '');
  return trimOutput ? output.trim() : output;
}

function checkoutDirtyPaths(statusOutput) {
  const fields = String(statusOutput || '').split('\0');
  const paths = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field) continue;
    const status = field.slice(0, 2);
    const path = field.slice(3).trim();
    if (path && !isCompletionLogPath(path) && !isSessionHandoffPath(path)) paths.push(path);
    if (status.includes('R') || status.includes('C')) index += 1;
  }
  return [...new Set(paths)];
}

// Only these files are written by the version commit, so only edits to them can
// change what a release builds. Any other edit is reported, never blocking.
const RELEASE_VERSION_FILES = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json'];

export async function releaseCheckoutEdits(checkout) {
  const dirty = checkoutDirtyPaths(await git(checkout, ['status', '--porcelain=v1', '--untracked-files=no', '-z'], { trimOutput: false }));
  return { blocking: dirty.filter(path => RELEASE_VERSION_FILES.includes(path)), other: dirty.filter(path => !RELEASE_VERSION_FILES.includes(path)) };
}

function releaseCheckoutDirtyError(branchRef, paths, operation) {
  const branch = branchRef.replace('refs/heads/', '');
  return Object.assign(
    new Error(`The ${branch} checkout has uncommitted changes in ${paths.join(', ')}; release ${operation} was not performed.`),
    { code: 'release_checkout_dirty', paths, branch, operation },
  );
}

function replacePackageVersion(raw, version) {
  if (!/"version"\s*:\s*"[^"]+"/.test(raw)) throw new Error('package.json has no version field.');
  return raw.replace(/("version"\s*:\s*")[^"]+(".*)/, `$1${version}$2`);
}

function replaceLockVersion(raw, version) {
  const lock = JSON.parse(raw);
  lock.version = version;
  if (lock.packages?.['']) lock.packages[''].version = version;
  const indentation = (raw.match(/^[ \t]+(?=")/m) || [])[0] || '  ';
  const lineEnding = raw.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = raw.endsWith('\n') ? lineEnding : '';
  return JSON.stringify(lock, null, indentation).replace(/\n/g, lineEnding) + trailingNewline;
}

function readVersion(raw) {
  try {
    const version = JSON.parse(raw)?.version;
    return typeof version === 'string' ? version.trim() : '';
  } catch {
    return '';
  }
}

export async function beginReleaseVersion(projectRoot) {
  const packagePath = join(projectRoot, 'package.json');
  const originalRaw = readFileSync(packagePath, 'utf8');
  const files = [{ relativePath: 'package.json', path: packagePath, originalRaw, preparedRaw: null }];
  for (const relativePath of ['package-lock.json', 'npm-shrinkwrap.json']) {
    const path = join(projectRoot, relativePath);
    if (existsSync(path)) files.push({ relativePath, path, originalRaw: readFileSync(path, 'utf8'), preparedRaw: null });
  }
  let sourceCommit = null;
  try { sourceCommit = await git(projectRoot, ['rev-parse', 'HEAD']); } catch {}
  return { packagePath, originalRaw, preparedRaw: null, files, sourceCommit };
}

export function finishReleaseVersionPreparation(preparation, expectedVersion) {
  const version = String(expectedVersion || '').trim();
  if (!SEMVER_PATTERN.test(version)) throw new Error('Version must be a valid X.Y.Z semver value.');
  for (const file of preparation.files) file.preparedRaw = readFileSync(file.path, 'utf8');
  preparation.preparedRaw = preparation.files[0].preparedRaw;
  const actual = readVersion(preparation.preparedRaw);
  if (actual !== version) throw new Error(`Version setter reported ${actual || 'no version'}, not ${version}.`);
  return preparation;
}

export function restoreFailedReleaseVersion(preparation) {
  if (!preparation?.files?.length || !preparation?.preparedRaw) return { restored: false, reason: 'version_was_not_prepared' };
  for (const file of preparation.files) {
    if (readFileSync(file.path, 'utf8') !== file.preparedRaw) {
      return { restored: false, reason: `${file.relativePath}_changed_after_version_preparation` };
    }
  }
  for (const file of preparation.files) writeFileSync(file.path, file.originalRaw, 'utf8');
  return { restored: true };
}

/**
 * Dispatch deliberately builds before it records the version. A failed build can therefore
 * restore the exact pre-build package.json and never create a commit claiming a release exists.
 * Once verification succeeds, this creates a version-only commit from HEAD with a temporary
 * index. Unrelated staged and working-tree changes are never added to the machine commit.
 */
export async function recordSuccessfulReleaseVersion(projectRoot, version, preparation, {
  displayName = 'Project',
  commitMessage = null,
  targetBranch = null,
  attachToBranch = true,
} = {}) {
  const normalizedVersion = String(version || '').trim();
  if (!SEMVER_PATTERN.test(normalizedVersion)) return { state: 'unrecorded', commit: null, message: 'The built version was not valid semver.' };
  if (!preparation?.sourceCommit) return { state: 'unrecorded', commit: null, message: 'Git HEAD could not be identified, so the version was not committed.' };

  const tempRoot = join(projectRoot, '.orbit', 'tmp');
  mkdirSync(tempRoot, { recursive: true });
  const tempDir = mkdtempSync(join(tempRoot, 'release-version-'));
  const tempIndex = join(tempDir, 'index');
  const tempPackage = join(tempDir, 'package.json');
  try {
    const currentHead = await git(projectRoot, ['rev-parse', 'HEAD']);
    if (currentHead !== preparation.sourceCommit) {
      return { state: 'unrecorded', commit: null, message: 'HEAD changed while the artifact was building, so Orbit did not attach the version to a different source commit.' };
    }
    let branchRef = targetBranch ? `refs/heads/${String(targetBranch).replace(/^refs\/heads\//, '')}` : null;
    if (!branchRef) {
      try { branchRef = await git(projectRoot, ['symbolic-ref', '-q', 'HEAD']); } catch {}
    }
    if (!branchRef?.startsWith('refs/heads/')) throw new Error('Detached HEAD requires an explicit target branch; no orphan version was recorded.');
    await git(projectRoot, ['check-ref-format', branchRef]);
    const branchParent = await git(projectRoot, ['rev-parse', '--verify', branchRef]);
    if (attachToBranch && branchParent !== currentHead) throw new Error('The target branch moved or does not match the recorded source parent.');
    const headPackage = await git(projectRoot, ['show', `${currentHead}:package.json`], { encoding: 'utf8' });
    if (readVersion(headPackage) === normalizedVersion) {
      return { state: 'recorded', commit: currentHead, message: `Version ${normalizedVersion} is already recorded by ${currentHead.slice(0, 12)}.` };
    }
    const changedFiles = preparation.files.filter(file => file.relativePath === 'package.json' || file.originalRaw !== file.preparedRaw);
    const fileRecords = [];
    for (const file of changedFiles) {
      const headBlob = await git(projectRoot, ['rev-parse', `HEAD:${file.relativePath}`]);
      let indexBlob = null;
      try { indexBlob = await git(projectRoot, ['rev-parse', `:${file.relativePath}`]); } catch {}
      if (indexBlob && indexBlob !== headBlob) {
        return { state: 'unrecorded', commit: null, message: `${file.relativePath} already had staged changes; Orbit preserved them and did not create a mixed release commit.` };
      }
      fileRecords.push({ ...file, headBlob, indexBlob });
    }
    const env = { ...gitEnv(), GIT_INDEX_FILE: tempIndex };
    await git(projectRoot, ['read-tree', currentHead], { env });
    for (const file of fileRecords) {
      const headRaw = file.relativePath === 'package.json'
        ? `${headPackage}\n`
        : `${await git(projectRoot, ['show', `${currentHead}:${file.relativePath}`], { encoding: 'utf8' })}\n`;
      const committedRaw = file.relativePath === 'package.json'
        ? replacePackageVersion(headRaw, normalizedVersion)
        : replaceLockVersion(headRaw, normalizedVersion);
      const tempFile = file.relativePath === 'package.json' ? tempPackage : join(tempDir, file.relativePath);
      writeFileSync(tempFile, committedRaw, 'utf8');
      file.blob = await git(projectRoot, ['hash-object', '-w', tempFile]);
      file.mode = (await git(projectRoot, ['ls-tree', currentHead, '--', file.relativePath])).split(/\s+/)[0] || '100644';
      await git(projectRoot, ['update-index', '--add', '--cacheinfo', `${file.mode},${file.blob},${file.relativePath}`], { env });
    }
    const tree = await git(projectRoot, ['write-tree'], { env });
    const message = commitMessage || `[${displayName}] Dispatch release ${normalizedVersion} [vercel skip]`;
    const commit = await git(projectRoot, ['commit-tree', tree, '-p', currentHead], { input: `${message}\n` });
    // Preserve even a failed attachment for diagnosis; never leave commit-tree
    // output dangling when a competing writer advances the branch.
    await git(projectRoot, ['update-ref', `refs/orbit/release-archive/${normalizedVersion}/${commit}`, commit, '0'.repeat(40)]);
    if (attachToBranch) await attachReleaseCommit(projectRoot, branchRef, commit, currentHead, { preparedCheckout: true });
    for (const file of fileRecords) {
      if (!file.indexBlob || file.indexBlob === file.headBlob) {
        await git(projectRoot, ['update-index', '--cacheinfo', `${file.mode},${file.blob},${file.relativePath}`]);
      }
    }
    return { state: 'recorded', commit, message: `Version ${normalizedVersion} is recorded by ${commit.slice(0, 12)}.` };
  } catch (error) {
    return {
      state: 'unrecorded',
      commit: null,
      code: error?.code || null,
      paths: Array.isArray(error?.paths) ? error.paths : [],
      message: `The artifact was built, but the version commit could not be made: ${error?.message || error}`,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// A branch checked out elsewhere must be advanced by Git's normal worktree
// machinery, otherwise update-ref would leave the operator's index stale.
async function attachReleaseCommit(projectRoot, branchRef, commit, parent, { preparedCheckout = false } = {}) {
  await git(projectRoot, ['merge-base', '--is-ancestor', parent, commit]);
  const listing = await git(projectRoot, ['worktree', 'list', '--porcelain']);
  const checkedOut = listing.split(/\r?\n\r?\n/).find(block => block.split(/\r?\n/).includes(`branch ${branchRef}`));
  const checkout = checkedOut?.split(/\r?\n/).find(line => line.startsWith('worktree '))?.slice(9);
  if (checkout && (!preparedCheckout || resolve(checkout) !== resolve(projectRoot))) {
    const incoming = new Set((await git(checkout, ['diff', '--name-only', '-z', `${parent}..${commit}`], { trimOutput: false })).split(' ').filter(Boolean));
    const dirtyPaths = checkoutDirtyPaths(await git(checkout, ['status', '--porcelain=v1', '--untracked-files=no', '-z'], { trimOutput: false })).filter(path => incoming.has(path));
    if (dirtyPaths.length) {
      throw releaseCheckoutDirtyError(branchRef, dirtyPaths, 'attachment');
    }
    if (await git(checkout, ['rev-parse', 'HEAD']) !== parent) throw new Error('The target branch changed before attachment.');
    await git(checkout, ['merge', '--ff-only', '--no-edit', commit]);
  } else {
    await git(projectRoot, ['update-ref', branchRef, commit, parent]);
  }
  await git(projectRoot, ['merge-base', '--is-ancestor', commit, branchRef]);
}

/** Refresh only from proven upstream ancestry; this never publishes a build's
 * detached HEAD or changes the authorization gate's source of authority. */
export async function refreshProtectedReleaseBranch(projectRoot, { branch, remote = 'origin', sourceCommit } = {}) {
  const branchRef = `refs/heads/${String(branch || '').replace(/^refs\/heads\//, '')}`;
  await git(projectRoot, ['check-ref-format', branchRef]);
  try {
    await git(projectRoot, ['merge-base', '--is-ancestor', sourceCommit, branchRef]);
    return;
  } catch {}
  const fetchedRef = `refs/orbit/release-fetch/${randomUUID()}`;
  try {
    await git(projectRoot, ['fetch', '--no-tags', remote, `${branchRef}:${fetchedRef}`]);
    const fetched = await git(projectRoot, ['rev-parse', fetchedRef]);
    await git(projectRoot, ['merge-base', '--is-ancestor', sourceCommit, fetched]);
    const parent = await git(projectRoot, ['rev-parse', branchRef]);
    await attachReleaseCommit(projectRoot, branchRef, fetched, parent);
  } finally {
    await git(projectRoot, ['update-ref', '-d', fetchedRef]);
  }
}

// Shared with readiness: inspect reservations without attaching or recording a version.
export async function inspectRequestedReleaseVersion(projectRoot, version, {
  sourceCommit, remote = null, canReclaimVersion = null,
} = {}) {
  const normalizedVersion = String(version || '').trim();
  if (!SEMVER_PATTERN.test(normalizedVersion)) throw new Error('Version must be a valid X.Y.Z semver value.');
  const versionRef = `refs/orbit/release-versions/v${normalizedVersion}`;
  let existingCommit = null;
  try {
    existingCommit = await git(projectRoot, ['rev-parse', '--verify', `${versionRef}^{commit}`]);
  } catch {}
  if (existingCommit) {
    const existingVersion = readVersion(await git(projectRoot, ['show', `${existingCommit}:package.json`], { encoding: 'utf8' }));
    let existingParent = null;
    try { existingParent = await git(projectRoot, ['rev-parse', `${existingCommit}^`]); } catch {}
    if (existingVersion === normalizedVersion && (existingCommit === sourceCommit || existingParent === sourceCommit)) {
      return { versionRef, existingCommit, matches: true, reclaimable: false };
    }
    // Orbit's own completion-log commits ("[orbit skip] external completions")
    // land on the release branch every few minutes, even with the queue paused.
    // They change no built file, so a version whose commit is followed only by
    // them is still this build's provenance. Refusing it forced a fresh version
    // for every platform whenever one platform needed a rebuild (2.163.72-.76).
    if (existingVersion === normalizedVersion && sourceCommit && sourceCommit !== existingCommit
      && await completionLogOnlyAdvance(projectRoot, existingCommit, sourceCommit)) {
      return { versionRef, existingCommit, matches: true, reclaimable: false, logOnlyAdvance: true };
    }
    const tag = `v${normalizedVersion}`;
    const archiveRef = `refs/orbit/release-archive/${normalizedVersion}/${existingCommit}`;
    let reclaimable = false;
    if (remote && typeof canReclaimVersion === 'function' && await refCommit(projectRoot, archiveRef) === existingCommit) {
      try {
        const remoteRefs = await git(projectRoot, ['ls-remote', remote, versionRef, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { timeout: 30_000 });
        const remoteVersionCommit = remoteRefCommit(remoteRefs, versionRef);
        const remoteTag = remoteTagInfo(remoteRefs, tag);
        reclaimable = !remoteVersionCommit && !remoteTag.exists && await canReclaimVersion({
          version: normalizedVersion,
          tag,
          commit: existingCommit,
          versionRef,
          archiveRef,
        });
      } catch {
        // An uninspectable upstream is never evidence that private provenance
        // was unpublished, so preserve the reservation.
      }
    }
    return { versionRef, existingCommit, matches: false, reclaimable };
  }
  return { versionRef, existingCommit: null, matches: false, reclaimable: false };
}

/**
 * Record a requested immutable-build version before Dispatch fans out to build
 * nodes. The source node is the only authority allowed to create this version
 * commit; target nodes only receive and verify the resulting commit.
 *
 * Version commands run in a detached temporary worktree. The resulting commit
 * is attached to the source branch by fast-forward, then pinned by a private
 * version ref. Completion-log projection edits are carried in place while the
 * version-only fast-forward updates package files; other dirty files block.
 */
export async function recordRequestedReleaseVersion(projectRoot, releaseConfig, version, {
  setVersion,
  displayName = 'Project',
  targetBranch = null,
  sourceCommit: requestedSourceCommit = null,
  attachToBranch = true,
  remote = null,
  canReclaimVersion = null,
  onVersionEvent = null,
  cleanupWorktree = cleanupReleaseWorktreeAsync,
} = {}) {
  if (typeof setVersion !== 'function') throw new TypeError('setVersion is required');
  const normalizedVersion = String(version || '').trim();
  if (!SEMVER_PATTERN.test(normalizedVersion)) throw new Error('Version must be a valid X.Y.Z semver value.');
  const sourceCommit = await resolvePinnedCommitAsync(projectRoot, requestedSourceCommit || 'HEAD');
  if (!targetBranch) {
    try { targetBranch = (await git(projectRoot, ['symbolic-ref', '-q', 'HEAD'])).replace(/^refs\/heads\//, ''); } catch {}
  }
  if (!targetBranch) throw new Error('Detached source checkout requires an explicit release branch.');
  targetBranch = String(targetBranch).replace(/^refs\/heads\//, '');
  await git(projectRoot, ['check-ref-format', `refs/heads/${targetBranch}`]);
  const { versionRef, existingCommit, matches, reclaimable, logOnlyAdvance = false } = await inspectRequestedReleaseVersion(projectRoot, normalizedVersion, {
    sourceCommit, remote, canReclaimVersion,
  });
  let reclaimedVersionCommit = null;
  if (existingCommit) {
    if (matches) {
      // A log-only advance means the version commit is already in the branch's
      // history, so there is nothing to attach.
      if (attachToBranch && !logOnlyAdvance) await attachReleaseCommit(projectRoot, `refs/heads/${targetBranch}`, existingCommit, sourceCommit);
      return {
        state: 'recorded', commit: existingCommit, sourceCommit, version: normalizedVersion,
        message: `Version ${normalizedVersion} is already recorded by ${existingCommit.slice(0, 12)}.`,
      };
    }
    if (!reclaimable) {
      throw Object.assign(new Error(`Version ${normalizedVersion} already has different provenance; audited reclamation or a new version is required.`), { code: 'release_version_reserved' });
    }
    reclaimedVersionCommit = existingCommit;
    try {
      onVersionEvent?.({
        code: 'release_version_reclaimed',
        reason: `Unpublished local version provenance ${existingCommit.slice(0, 12)} was unreferenced by builds and release intents.`,
        commit: existingCommit,
      });
    } catch {}
  }

  const worktree = await createReleaseWorktreeAsync({
    projectRoot,
    buildId: `version-record-${process.pid}-${randomUUID()}`,
    pinnedCommit: sourceCommit,
  });
  try {
    const preparation = await beginReleaseVersion(worktree.worktreePath);
    await setVersion(worktree.worktreePath, releaseConfig, normalizedVersion);
    finishReleaseVersionPreparation(preparation, normalizedVersion);
    const recorded = await recordSuccessfulReleaseVersion(worktree.worktreePath, normalizedVersion, preparation, { displayName, targetBranch, attachToBranch });
    if (recorded.state !== 'recorded' || !FULL_COMMIT_RE.test(String(recorded.commit || ''))) {
      throw Object.assign(
        new Error(recorded.message || 'The requested release version was not recorded.'),
        { code: recorded.code || undefined, paths: Array.isArray(recorded.paths) ? recorded.paths : undefined },
      );
    }
    try {
      await git(projectRoot, ['update-ref', versionRef, recorded.commit, existingCommit || '0'.repeat(40)]);
    } catch (error) {
      let racedCommit = null;
      try { racedCommit = await git(projectRoot, ['rev-parse', '--verify', `${versionRef}^{commit}`]); } catch {}
      if (racedCommit !== recorded.commit) throw error;
    }
    return { ...recorded, sourceCommit, version: normalizedVersion, ref: versionRef, reclaimedVersionCommit };
  } finally {
    let cleanup;
    try {
      cleanup = await cleanupWorktree(worktree);
    } catch (error) {
      cleanup = { ok: false, error: error?.message || String(error) };
    }
    if (!cleanup?.ok) {
      try {
        onVersionEvent?.({
          code: 'release_version_cleanup_failed',
          reason: `The version record succeeded, but its isolated worktree remains for normal cleanup: ${cleanup?.error || 'unknown cleanup error'}`,
          commit: null,
        });
      } catch {}
    }
  }
}

function remoteRefCommit(output, ref) {
  const rows = String(output || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const row = rows.find(line => line.endsWith(ref));
  const value = String((row || '').split(/\s+/)[0] || '').trim();
  return FULL_COMMIT_RE.test(value) ? value.toLowerCase() : null;
}

function remoteTagInfo(output, tag) {
  const peeled = remoteRefCommit(output, `refs/tags/${tag}^{}`);
  const direct = remoteRefCommit(output, `refs/tags/${tag}`);
  return { exists: !!direct, annotated: !!peeled, commit: peeled || direct };
}

// Only reads public/private version names; readiness never creates a release ref.
export async function inspectReleaseVersionRefs(projectRoot, remote) {
  const upstream = await git(projectRoot, ['ls-remote', remote, 'refs/tags/v*', 'refs/orbit/release-versions/*']);
  const local = await git(projectRoot, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/tags', 'refs/orbit/release-versions/']);
  const versions = new Set([...`${upstream}\n${local}`.matchAll(/refs\/(?:tags\/|orbit\/release-versions\/)v(\d+\.\d+\.\d+)(?:\^\{\})?(?=\s|$)/g)].map(match => match[1]));
  return { versions, published: version => remoteTagInfo(upstream, `v${version}`).exists };
}

function remoteDefaultBranch(output) {
  const match = String(output || '').match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m);
  return match?.[1] || null;
}

async function resolveRemoteDefaultBranch(projectRoot, remote, configuredBranch = null) {
  const configured = String(configuredBranch || '').trim().replace(/^refs\/heads\//, '');
  if (configured) return configured;
  const output = await git(projectRoot, ['ls-remote', '--symref', remote, 'HEAD'], { timeout: 30_000 });
  const branch = remoteDefaultBranch(output);
  if (!branch) throw new Error(`Could not determine ${remote}'s default branch.`);
  return branch;
}

// Keep every Dispatch operation that reasons about release provenance on the
// same configured (or remote-default) source branch. The explicit Sync master
// action is allowed to fast-forward that checkout; the normal release paths
// below remain refusal-only through assertReleaseSourceCurrent().
export async function resolveReleaseSource(projectRoot, projectConfig = {}) {
  const remote = String(projectConfig?.gitPublish?.remote || projectConfig?.git?.remote || 'origin').trim() || 'origin';
  const branch = await resolveRemoteDefaultBranch(
    projectRoot,
    remote,
    projectConfig?.gitPublish?.branch || projectConfig?.git?.branch,
  );
  return { remote, branch };
}

function sourceNotCurrentError({ branch, remote, version, localHead, remoteTip, ahead, behind }) {
  const parts = [];
  if (behind) parts.push(`${behind} commit${behind === 1 ? '' : 's'} behind`);
  if (ahead) parts.push(`${ahead} commit${ahead === 1 ? '' : 's'} ahead`);
  const relation = parts.join(' and ') || 'different from';
  return Object.assign(
    new Error(`This machine's ${branch} is ${relation} ${remote}/${branch}. Sync ${branch}, then build again. Version ${version} was not used.`),
    { code: 'source_not_current', branch, remote, version, localHead, remoteTip, ahead, behind },
  );
}

/**
 * A release commit is only meaningful when it is based on the exact upstream
 * default-branch tip. Fetch into a disposable private ref rather than moving
 * the operator's branch: Dispatch must refuse an ahead or diverged checkout
 * (unpushed commits) instead of attempting to repair it. A behind-only checkout
 * is accepted: the version is recorded on the fetched tip, which is what gets
 * built, without repairing the checkout or overwriting pending projections.
 */
async function assertReleaseSourceCurrent(projectRoot, { remote, branch, version }) {
  const branchRef = `refs/heads/${branch}`;
  const fetchedRef = `refs/orbit/release-fetch/${randomUUID()}`;
  let localHead = null;
  let remoteTip = null;
  try {
    localHead = await git(projectRoot, ['rev-parse', 'HEAD']);
    await git(projectRoot, ['fetch', '--no-tags', remote, `${branchRef}:${fetchedRef}`], { timeout: 120_000 });
    remoteTip = await git(projectRoot, ['rev-parse', '--verify', fetchedRef]);
    if (localHead === remoteTip) return { localHead, remoteTip, ahead: 0, behind: 0 };
    const counts = await git(projectRoot, ['rev-list', '--left-right', '--count', `${localHead}...${remoteTip}`]);
    const [ahead = 0, behind = 0] = counts.split(/\s+/).map(value => Number(value) || 0);
    // Behind-only is current enough: the version is recorded on remoteTip, not on this checkout.
    if (ahead === 0) return { localHead, remoteTip, ahead, behind };
    throw sourceNotCurrentError({ branch, remote, version, localHead, remoteTip, ahead, behind });
  } finally {
    try { await git(projectRoot, ['update-ref', '-d', fetchedRef]); } catch {}
  }
}

// Inspect each commit, including every merge parent. A net diff could hide a
// code edit followed by a revert, or code brought in along a merged side branch.
async function completionLogOnlyAdvance(projectRoot, parent, tip) {
  if (parent === tip) return false;
  try { await git(projectRoot, ['merge-base', '--is-ancestor', parent, tip]); } catch { return false; }
  // One git call for the whole range: this also runs on the readiness route,
  // where a per-commit subprocess loop grows with every log commit. -m still
  // lists changes against every merge parent, so a side branch cannot hide code.
  const MAX_COMMITS = 500;
  const log = await git(projectRoot, ['log', '-m', '--no-renames', '--name-only', '--format=%x01%H', `--max-count=${MAX_COMMITS + 1}`, `${parent}..${tip}`], { trimOutput: false });
  const pathsByCommit = new Map();
  let current = null;
  for (const line of String(log).split(/\r?\n/)) {
    if (line.startsWith('\u0001')) {
      current = line.slice(1).trim();
      if (!pathsByCommit.has(current)) pathsByCommit.set(current, []);
    } else if (current && line.trim()) {
      pathsByCommit.get(current).push(line.trim());
    }
  }
  if (!pathsByCommit.size || pathsByCommit.size > MAX_COMMITS) return false;
  for (const paths of pathsByCommit.values()) {
    if (!paths.length || paths.some(path => !isCompletionLogPath(path))) return false;
  }
  return true;
}

async function assertReleaseCheckoutClean(projectRoot, branch) {
  const branchRef = `refs/heads/${branch}`;
  const listing = await git(projectRoot, ['worktree', 'list', '--porcelain']);
  const checkout = listing.split(/\r?\n\r?\n/)
    .find(block => block.split(/\r?\n/).includes(`branch ${branchRef}`))
    ?.split(/\r?\n/).find(line => line.startsWith('worktree '))?.slice(9);
  if (!checkout) return;
  const { blocking } = await releaseCheckoutEdits(checkout);
  if (blocking.length) throw releaseCheckoutDirtyError(branchRef, blocking, 'attachment');
}

// Reuse the exact version blobs; never rerun a version command or copy a net
// source tree onto newer code. Local provenance pointers move in one CAS
// transaction, and the remote branch/version/tag still publish atomically.
async function rebuildReleaseVersion(projectRoot, recorded, sourceCommit, tag, versionRef) {
  const parent = await git(projectRoot, ['rev-parse', `${recorded.commit}^`]);
  const paths = (await git(projectRoot, ['diff-tree', '--no-renames', '--no-commit-id', '--name-only', '-r', '-z', parent, recorded.commit], { trimOutput: false }))
    .split('\0').filter(Boolean);
  if (!paths.includes('package.json') || paths.some(path => !['package.json', 'package-lock.json', 'npm-shrinkwrap.json'].includes(path))) {
    throw new Error('The release record is not a version-only commit.');
  }
  const tempRoot = join(projectRoot, '.orbit', 'tmp');
  mkdirSync(tempRoot, { recursive: true });
  const tempDir = mkdtempSync(join(tempRoot, 'release-retry-'));
  try {
    const env = { ...gitEnv(), GIT_INDEX_FILE: join(tempDir, 'index') };
    await git(projectRoot, ['read-tree', sourceCommit], { env });
    for (const path of paths) {
      const entry = await git(projectRoot, ['ls-tree', recorded.commit, '--', path]);
      const [mode, , blob] = entry.split(/\s+/);
      if (!mode || !blob) throw new Error(`Missing release version blob for ${path}.`);
      await git(projectRoot, ['update-index', '--add', '--cacheinfo', `${mode},${blob},${path}`], { env });
    }
    const tree = await git(projectRoot, ['write-tree'], { env });
    const message = await git(projectRoot, ['show', '-s', '--format=%B', recorded.commit], { trimOutput: false });
    const commit = await git(projectRoot, ['commit-tree', tree, '-p', sourceCommit], { input: message });
    const tagObject = await refObject(projectRoot, `refs/tags/${tag}`);
    const tagBody = await git(projectRoot, ['cat-file', 'tag', tagObject], { trimOutput: false });
    if (!tagBody.startsWith(`object ${recorded.commit}\n`)) throw new Error('The release tag changed before retry.');
    const newTagObject = await git(projectRoot, ['mktag'], { input: tagBody.replace(/^object [0-9a-f]+/m, `object ${commit}`) });
    const archiveRef = `refs/orbit/release-archive/${recorded.version}/${commit}`;
    await git(projectRoot, ['update-ref', '--stdin'], { input: [
      'start',
      `update ${versionRef} ${commit} ${recorded.commit}`,
      `update refs/tags/${tag} ${newTagObject} ${tagObject}`,
      `create ${archiveRef} ${commit}`,
      'prepare', 'commit', '',
    ].join('\n') });
    return { recorded: { ...recorded, commit, sourceCommit, message: `Version ${recorded.version} is recorded by ${commit.slice(0, 12)}.` }, tagObject: newTagObject, archiveRef };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function refCommit(projectRoot, ref) {
  try { return await git(projectRoot, ['rev-parse', '--verify', `${ref}^{commit}`]); } catch { return null; }
}

async function refObject(projectRoot, ref) {
  try { return await git(projectRoot, ['rev-parse', '--verify', ref]); } catch { return null; }
}

async function rollbackPublishedVersionAttempt(projectRoot, {
  recorded,
  tag,
  versionRef,
  versionRefBefore,
  tagRefBefore,
  archiveRefBefore,
  tagRefCreated,
  retryArchiveRefs = [],
} = {}) {
  const failures = [];
  const cleanup = async (action) => {
    try { await action(); } catch (error) { failures.push(error?.message || String(error)); }
  };
  const recordedCommit = String(recorded?.commit || '').toLowerCase();
  const archiveRef = `refs/orbit/release-archive/${recorded?.version}/${recordedCommit}`;
  if (tagRefCreated && tagRefCreated !== tagRefBefore) {
    await cleanup(() => git(projectRoot, tagRefBefore
      ? ['update-ref', `refs/tags/${tag}`, tagRefBefore, tagRefCreated]
      : ['update-ref', '-d', `refs/tags/${tag}`, tagRefCreated]));
  }
  if (recordedCommit !== versionRefBefore && recordedCommit && await refCommit(projectRoot, versionRef) === recordedCommit) {
    await cleanup(() => git(projectRoot, versionRefBefore
      ? ['update-ref', versionRef, versionRefBefore, recordedCommit]
      : ['update-ref', '-d', versionRef, recordedCommit]));
  }
  if (!archiveRefBefore && !retryArchiveRefs.some(entry => entry.ref === archiveRef)
      && recordedCommit && await refCommit(projectRoot, archiveRef) === recordedCommit) {
    await cleanup(() => git(projectRoot, ['update-ref', '-d', archiveRef, recordedCommit]));
  }
  for (const { ref, commit } of retryArchiveRefs) {
    await cleanup(() => git(projectRoot, ['update-ref', '-d', ref, commit]));
  }
  // Publication records detached provenance. The operator's branch/index never
  // moved before the push, so rejection needs no checkout rollback machinery.
  return { ok: failures.length === 0, failures };
}

/**
 * Stage immutable release provenance without creating a public tag. The exact
 * pending ref is pushed so remote build nodes can fetch the commit before the
 * group is accepted; it is removed on acceptance failure or final promotion.
 */
export async function stageRequestedReleaseVersion(projectRoot, projectConfig, releaseConfig, version, {
  releaseGroupId,
  displayName = releaseConfig?.displayName || 'Project',
  setVersion,
} = {}) {
  const groupId = String(releaseGroupId || '').trim();
  if (!/^[A-Za-z0-9._-]{6,200}$/.test(groupId)) throw new Error('A valid release-group id is required to stage provenance.');
  const normalizedVersion = String(version || '').trim();
  const tag = `v${normalizedVersion}`;
  const pendingRef = `refs/orbit/release-pending/${groupId}`;
  const { remote, branch: defaultBranch } = await resolveReleaseSource(projectRoot, projectConfig);
  const source = await assertReleaseSourceCurrent(projectRoot, { remote, branch: defaultBranch, version: normalizedVersion });
  await assertReleaseCheckoutClean(projectRoot, defaultBranch);
  const recorded = await recordRequestedReleaseVersion(projectRoot, releaseConfig, version, {
    displayName, setVersion, targetBranch: defaultBranch, sourceCommit: source.remoteTip,
    attachToBranch: source.localHead === source.remoteTip,
  });
  const before = await git(projectRoot, ['ls-remote', remote, pendingRef, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { timeout: 30_000 });
  const existingTag = remoteTagInfo(before, tag);
  if (existingTag.exists) {
    if (existingTag.commit === recorded.commit.toLowerCase() && existingTag.annotated) {
      throw Object.assign(new Error(`${tag} is already published; this release group must not rebuild it.`), { code: 'release_already_published' });
    }
    throw Object.assign(new Error(`${tag} already exists with different provenance; bump the version.`), { code: 'release_tag_collision' });
  }
  const remotePendingCommit = remoteRefCommit(before, pendingRef);
  await git(projectRoot, ['update-ref', pendingRef, recorded.commit]);
  await git(projectRoot, [
    'push', `--force-with-lease=${pendingRef}:${remotePendingCommit || ''}`, remote,
    `${recorded.commit}:${pendingRef}`,
  ], { timeout: 600_000 });
  const after = await git(projectRoot, ['ls-remote', remote, pendingRef, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { timeout: 30_000 });
  if (remoteRefCommit(after, pendingRef) !== recorded.commit.toLowerCase()) {
    throw new Error(`The staged provenance ref ${pendingRef} was not accepted by ${remote}.`);
  }
  if (remoteTagInfo(after, tag).exists) throw new Error(`The public tag ${tag} appeared while provenance was being staged.`);
  return {
    ...recorded,
    tag,
    pendingRef,
    remote,
    defaultBranch,
    published: false,
  };
}

export async function discardStagedReleaseVersion(projectRoot, {
  pendingRef, remote = 'origin', versionCommit = null,
} = {}) {
  const ref = String(pendingRef || '').trim();
  if (!PENDING_REF_RE.test(ref)) throw new Error('The staged release ref is invalid.');
  let remoteCommit = null;
  try {
    remoteCommit = remoteRefCommit(await git(projectRoot, ['ls-remote', remote, ref], { timeout: 30_000 }), ref);
    if (remoteCommit) {
      const expected = String(versionCommit || remoteCommit).trim().toLowerCase();
      await git(projectRoot, ['push', `--force-with-lease=${ref}:${expected}`, remote, `:${ref}`], { timeout: 120_000 });
    }
  } finally {
    try { await git(projectRoot, ['update-ref', '-d', ref]); } catch {}
  }
  const remaining = remoteRefCommit(await git(projectRoot, ['ls-remote', remote, ref], { timeout: 30_000 }), ref);
  if (remaining) throw new Error(`The staged release ref ${ref} could not be removed from ${remote}.`);
  return { removed: true, pendingRef: ref, remote };
}

/**
 * The publication milestone is all group members having verified artifacts.
 * Promotion is one atomic remote transaction: fast-forward the default branch,
 * create the annotated public tag, and remove the pending handoff ref.
 */
export async function promoteStagedReleaseVersion(projectRoot, {
  version,
  tag,
  pendingRef,
  versionCommit,
  sourceCommit,
  remote = 'origin',
  defaultBranch,
} = {}) {
  const normalizedVersion = String(version || '').trim();
  const normalizedTag = String(tag || '').trim();
  const ref = String(pendingRef || '').trim();
  const commit = String(versionCommit || '').trim().toLowerCase();
  const source = String(sourceCommit || '').trim().toLowerCase();
  const branch = String(defaultBranch || '').trim().replace(/^refs\/heads\//, '');
  if (!SEMVER_PATTERN.test(normalizedVersion) || normalizedTag !== `v${normalizedVersion}` || !PENDING_REF_RE.test(ref)
      || !FULL_COMMIT_RE.test(commit) || !FULL_COMMIT_RE.test(source) || !branch) {
    throw new Error('Staged release provenance is incomplete or invalid.');
  }
  const branchRef = `refs/heads/${branch}`;
  const inspect = async () => git(projectRoot, ['ls-remote', remote, branchRef, ref, `refs/tags/${normalizedTag}`, `refs/tags/${normalizedTag}^{}`], { timeout: 30_000 });
  const before = await inspect();
  const remoteBranchCommit = remoteRefCommit(before, branchRef);
  const remotePendingCommit = remoteRefCommit(before, ref);
  const existingTag = remoteTagInfo(before, normalizedTag);
  if (remoteBranchCommit === commit && existingTag.annotated && existingTag.commit === commit) {
    if (remotePendingCommit) await discardStagedReleaseVersion(projectRoot, { pendingRef: ref, remote, versionCommit: commit });
    return { published: true, idempotent: true, commit, tag: normalizedTag, remote, defaultBranch: branch };
  }
  if (remoteBranchCommit !== source) {
    throw Object.assign(new Error(`${remote}/${branch} moved from ${source.slice(0, 12)} to ${(remoteBranchCommit || 'missing').slice(0, 12)} while the group built.`), { code: 'default_branch_moved' });
  }
  if (remotePendingCommit !== commit) {
    throw Object.assign(new Error(`The pending release ref no longer resolves to ${commit.slice(0, 12)}.`), { code: 'pending_ref_moved' });
  }
  await git(projectRoot, ['merge-base', '--is-ancestor', source, commit]);
  if (existingTag.exists) {
    throw Object.assign(new Error(existingTag.commit === commit
      ? `${normalizedTag} exists but is not an annotated release tag.`
      : `${normalizedTag} already points at ${existingTag.commit}; bump the version.`), { code: 'release_tag_collision' });
  }

  let localTagCreated = false;
  try {
    let localTagCommit = null;
    let localTagType = null;
    try { localTagCommit = await git(projectRoot, ['rev-parse', '--verify', `refs/tags/${normalizedTag}^{commit}`]); } catch {}
    try { localTagType = await git(projectRoot, ['cat-file', '-t', `refs/tags/${normalizedTag}`]); } catch {}
    if (localTagCommit && (localTagCommit.toLowerCase() !== commit || localTagType !== 'tag')) {
      throw Object.assign(new Error(`Local ${normalizedTag} conflicts with the staged release.`), { code: 'release_tag_collision' });
    }
    if (!localTagCommit) {
      await git(projectRoot, ['tag', '--annotate', normalizedTag, commit, '--message', `Orbit release ${normalizedVersion}`]);
      localTagCreated = true;
    }
    await git(projectRoot, [
      'push', '--atomic',
      `--force-with-lease=${ref}:${commit}`,
      remote,
      `${commit}:${branchRef}`,
      `refs/tags/${normalizedTag}:refs/tags/${normalizedTag}`,
      `:${ref}`,
    ], { timeout: 600_000 });
    const after = await inspect();
    const publishedTag = remoteTagInfo(after, normalizedTag);
    if (remoteRefCommit(after, branchRef) !== commit || publishedTag.commit !== commit || !publishedTag.annotated || remoteRefCommit(after, ref)) {
      throw Object.assign(new Error(`Remote ${remote} did not confirm the default branch, annotated tag, and pending-ref removal.`), { code: 'publication_verification_failed' });
    }
    try { await git(projectRoot, ['update-ref', '-d', ref]); } catch {}
    return { published: true, idempotent: false, commit, tag: normalizedTag, remote, defaultBranch: branch };
  } catch (error) {
    if (localTagCreated) {
      try { await git(projectRoot, ['tag', '--delete', normalizedTag]); } catch {}
    }
    if (!error.code) error.code = 'release_push_failed';
    throw error;
  }
}

/**
 * Publish the version record through one annotated tag. The tag is the sole
 * cross-node source handoff; the private version ref only makes the version
 * commit discoverable and retryable on the canonical upstream.
 */
export async function publishRequestedReleaseTag(projectRoot, projectConfig, releaseConfig, version, options = {}) {
  const { remote, branch } = await resolveReleaseSource(projectRoot, projectConfig);
  const normalizedVersion = String(version || '').trim();
  const tag = `v${normalizedVersion}`;
  const versionRef = `refs/orbit/release-versions/${tag}`;
  const source = await assertReleaseSourceCurrent(projectRoot, { remote, branch, version: normalizedVersion });
  const branchHeadBefore = source.localHead;
  const versionRefBefore = await refCommit(projectRoot, versionRef);
  const tagRefBefore = await refObject(projectRoot, `refs/tags/${tag}`);
  let recorded = null;
  let archiveRefBefore = null;
  let tagRefCreated = null;
  let pushAttempted = false;
  let pushSucceeded = false;
  const retryArchiveRefs = [];
  let logOnlyRetries = 0;

  try {
    await assertReleaseCheckoutClean(projectRoot, branch);
    recorded = await recordRequestedReleaseVersion(projectRoot, releaseConfig, version, {
      ...options, remote, targetBranch: branch, sourceCommit: source.remoteTip, attachToBranch: false,
    });
    const archiveRef = `refs/orbit/release-archive/${recorded.version}/${recorded.commit}`;
    // A newly recorded commit always receives this archive ref with an
    // expected-zero update. An existing version-ref replay does not create one.
    archiveRefBefore = versionRefBefore ? await refCommit(projectRoot, archiveRef) : null;
    let before = '';
    try {
      before = await git(projectRoot, ['ls-remote', remote, versionRef, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { timeout: 30_000 });
    } catch (error) {
      throw new Error(`Could not inspect ${tag} on ${remote}: ${error?.message || error}`);
    }
    const existingRemoteTag = remoteTagInfo(before, tag);
    if (existingRemoteTag.commit && existingRemoteTag.commit !== recorded.commit.toLowerCase()) {
      throw new Error(`${tag} already points at ${existingRemoteTag.commit}; bump the version`);
    }
    if (existingRemoteTag.exists && !existingRemoteTag.annotated) {
      throw new Error(`${tag} already exists but is not an annotated release tag; bump the version`);
    }

    const localTagCommit = await refCommit(projectRoot, `refs/tags/${tag}`);
    let localTagType = null;
    try { localTagType = await git(projectRoot, ['cat-file', '-t', `refs/tags/${tag}`]); } catch {}
    if (localTagCommit && (localTagCommit.toLowerCase() !== recorded.commit.toLowerCase() || localTagType !== 'tag')) {
      throw new Error(`Local ${tag} has conflicting provenance; preserve it and use a new version.`);
    }
    if (!localTagCommit) {
      await git(projectRoot, ['tag', '--annotate', tag, recorded.commit, '--message', `Orbit release ${normalizedVersion}`]);
      tagRefCreated = await refObject(projectRoot, `refs/tags/${tag}`);
    }

    const remoteVersionCommit = remoteRefCommit(before, versionRef);
    for (;;) {
      const pushArgs = [
        'push', '--atomic', `--force-with-lease=${versionRef}:${remoteVersionCommit || ''}`, remote,
        `${recorded.commit}:refs/heads/${branch}`,
        `${recorded.commit}:${versionRef}`,
      ];
      if (!existingRemoteTag.exists) pushArgs.push(`refs/tags/${tag}:refs/tags/${tag}`);
      pushAttempted = true;
      try {
        await git(projectRoot, pushArgs, { timeout: 600_000 });
        pushSucceeded = true;
        break;
      } catch (pushError) {
        // A hook failure or non-log race retains the original rejection. Never
        // move public provenance that another publisher has already created.
        if (logOnlyRetries >= COMPLETION_LOG_PUSH_RETRIES || existingRemoteTag.exists) throw pushError;
        const fetchedRef = `refs/orbit/release-fetch/${randomUUID()}`;
        let newTip;
        try {
          await git(projectRoot, ['fetch', '--no-tags', remote, `refs/heads/${branch}:${fetchedRef}`], { timeout: 120_000 });
          newTip = await git(projectRoot, ['rev-parse', fetchedRef]);
          const now = await git(projectRoot, ['ls-remote', remote, versionRef, `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
          const nowTag = remoteTagInfo(now, tag);
          if (nowTag.annotated && nowTag.commit === recorded.commit
              && remoteRefCommit(now, versionRef) === recorded.commit
              && (newTip === recorded.commit || await completionLogOnlyAdvance(projectRoot, recorded.commit, newTip))) {
            pushSucceeded = true;
            break;
          }
          const parent = await git(projectRoot, ['rev-parse', `${recorded.commit}^`]);
          if (nowTag.exists || remoteRefCommit(now, versionRef) !== remoteVersionCommit
              || !await completionLogOnlyAdvance(projectRoot, parent, newTip)) throw pushError;
        } catch {
          throw pushError;
        } finally {
          try { await git(projectRoot, ['update-ref', '-d', fetchedRef]); } catch {}
        }
        const oldCommit = recorded.commit;
        const rebuilt = await rebuildReleaseVersion(projectRoot, recorded, newTip, tag, versionRef);
        if (!logOnlyRetries && !archiveRefBefore) retryArchiveRefs.push({ ref: archiveRef, commit: oldCommit });
        retryArchiveRefs.push({ ref: rebuilt.archiveRef, commit: rebuilt.recorded.commit });
        recorded = rebuilt.recorded;
        tagRefCreated = rebuilt.tagObject;
        logOnlyRetries += 1;
        log(`[dispatch-version] code=completion_log_retry branch=${branch} version=${normalizedVersion} attempt=${logOnlyRetries}/${COMPLETION_LOG_PUSH_RETRIES} old_commit=${oldCommit} upstream_tip=${newTip} rebuilt_commit=${recorded.commit}`);
      }
    }
    const after = await git(projectRoot, ['ls-remote', remote, `refs/heads/${branch}`, versionRef, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { timeout: 30_000 });
    const publishedTag = remoteTagInfo(after, tag);
    const publishedCommit = publishedTag.commit;
    if (publishedCommit !== recorded.commit.toLowerCase()) {
      if (publishedCommit) throw new Error(`${tag} already points at ${publishedCommit}; bump the version`);
      throw new Error(`The annotated tag ${tag} was not published to ${remote}.`);
    }
    if (!publishedTag.annotated) throw new Error(`The published tag ${tag} is not annotated.`);
    if (remoteRefCommit(after, versionRef) !== publishedCommit) throw new Error('The published version ref does not match the release tag.');
    const publishedBranch = remoteRefCommit(after, `refs/heads/${branch}`);
    if (publishedBranch !== publishedCommit) {
      // A subsequent projection may already follow the atomic publication.
      const fetchedRef = `refs/orbit/release-fetch/${randomUUID()}`;
      try {
        await git(projectRoot, ['fetch', '--no-tags', remote, `refs/heads/${branch}:${fetchedRef}`]);
        if (!await completionLogOnlyAdvance(projectRoot, recorded.commit, await git(projectRoot, ['rev-parse', fetchedRef]))) {
          throw new Error('The published branch could not confirm the release commit.');
        }
      } finally {
        try { await git(projectRoot, ['update-ref', '-d', fetchedRef]); } catch {}
      }
    }
    const notes = [];
    try {
      await attachReleaseCommit(projectRoot, `refs/heads/${branch}`, recorded.commit, branchHeadBefore);
    } catch (error) {
      notes.push(`Published ${tag}; the local ${branch} checkout was left in place: ${error?.message || error}`);
      log(`[dispatch-version] code=release_checkout_unchanged branch=${branch} version=${normalizedVersion} published_commit=${recorded.commit} reason=${String(error?.message || error).replace(/[\r\n]+/g, ' ')}`);
    }
    return { ...recorded, message: [recorded.message, ...notes].join(' '), tag, remote, publishedCommit, logOnlyRetries, notes };
  } catch (error) {
    if (!recorded) throw error;
    // The atomic push may have completed even if a following confirmation read
    // fails. In that case its remote artifacts are authoritative and must not
    // be represented as a rejected, locally rolled-back attempt.
    if (pushSucceeded) throw error;
    const rollback = await rollbackPublishedVersionAttempt(projectRoot, {
      recorded,
      tag,
      versionRef,
      versionRefBefore,
      tagRefBefore,
      archiveRefBefore,
      tagRefCreated,
      retryArchiveRefs,
    });
    const reason = String(error?.stderr || error?.message || error).trim();
    const rejected = Object.assign(new Error(pushAttempted
      ? `Git rejected the release version push. Sync ${branch}, then build again. Version ${normalizedVersion} was not used. ${reason}`
      : error?.message || 'The release version could not be published.'), {
      code: pushAttempted ? 'release_push_rejected' : (error?.code || 'release_version_publication_failed'),
      branch,
      remote,
      version: normalizedVersion,
      localHead: branchHeadBefore,
      remoteTip: source.remoteTip,
      reason,
      rollback,
    });
    throw rejected;
  }
}

/**
 * Verify the immutable version record that Dispatch already publishes before a
 * cross-node release. Fetching the annotated tag updates git refs only; it does
 * not check out or write any native project file.
 */
export async function verifyReleaseVersionCommitReachable(projectRoot, {
  tag,
  commit,
  version,
  remote = 'origin',
  fetch = true,
} = {}) {
  const normalizedTag = String(tag || '').trim();
  const normalizedCommit = String(commit || '').trim().toLowerCase();
  const normalizedVersion = String(version || '').trim();
  if (!/^v\d+\.\d+\.\d+$/.test(normalizedTag)) throw new Error('The annotated release tag is missing or invalid.');
  if (!FULL_COMMIT_RE.test(normalizedCommit)) throw new Error('The recorded version commit is missing or invalid.');
  if (!SEMVER_PATTERN.test(normalizedVersion)) throw new Error('The intended release version is missing or invalid.');
  if (fetch) await git(projectRoot, ['fetch', remote, 'tag', normalizedTag], { timeout: 120_000 });
  const type = await git(projectRoot, ['cat-file', '-t', `refs/tags/${normalizedTag}`]);
  if (type !== 'tag') throw new Error(`${normalizedTag} is not an annotated release tag.`);
  const reachableCommit = (await git(projectRoot, ['rev-parse', `${normalizedTag}^{commit}`])).toLowerCase();
  if (reachableCommit !== normalizedCommit) {
    throw new Error(`${normalizedTag} resolves to ${reachableCommit || 'no commit'}, not ${normalizedCommit}.`);
  }
  const recordedVersion = readVersion(await git(projectRoot, ['show', `${normalizedCommit}:package.json`], { encoding: 'utf8' }));
  if (recordedVersion !== normalizedVersion) {
    throw new Error(`Commit ${normalizedCommit.slice(0, 12)} records version ${recordedVersion || 'unknown'}, not ${normalizedVersion}.`);
  }
  return {
    ok: true,
    tag: normalizedTag,
    commit: normalizedCommit,
    version: normalizedVersion,
    reason: `Version ${normalizedVersion} is recorded by commit ${normalizedCommit.slice(0, 12)} and reachable on this node.`,
  };
}

export async function verifyStagedReleaseVersionCommit(projectRoot, {
  pendingRef,
  commit,
  version,
  remote = 'origin',
  fetch = true,
} = {}) {
  const ref = String(pendingRef || '').trim();
  const normalizedCommit = String(commit || '').trim().toLowerCase();
  const normalizedVersion = String(version || '').trim();
  if (!PENDING_REF_RE.test(ref)) throw new Error('The staged release ref is missing or invalid.');
  if (!FULL_COMMIT_RE.test(normalizedCommit)) throw new Error('The recorded version commit is missing or invalid.');
  if (!SEMVER_PATTERN.test(normalizedVersion)) throw new Error('The intended release version is missing or invalid.');
  if (fetch) await git(projectRoot, ['fetch', remote, `+${ref}:${ref}`], { timeout: 120_000 });
  const reachableCommit = (await git(projectRoot, ['rev-parse', `${ref}^{commit}`])).toLowerCase();
  if (reachableCommit !== normalizedCommit) {
    throw new Error(`${ref} resolves to ${reachableCommit || 'no commit'}, not ${normalizedCommit}.`);
  }
  const recordedVersion = readVersion(await git(projectRoot, ['show', `${normalizedCommit}:package.json`], { encoding: 'utf8' }));
  if (recordedVersion !== normalizedVersion) {
    throw new Error(`Commit ${normalizedCommit.slice(0, 12)} records version ${recordedVersion || 'unknown'}, not ${normalizedVersion}.`);
  }
  return {
    ok: true,
    pendingRef: ref,
    commit: normalizedCommit,
    version: normalizedVersion,
    reason: `Version ${normalizedVersion} is staged by commit ${normalizedCommit.slice(0, 12)} and reachable on this node.`,
  };
}

export function readReleaseProvenance(projectRoot) {
  const file = join(projectRoot, 'release-provenance.json');
  if (!existsSync(file)) return { versions: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed.versions === 'object' ? parsed : { versions: {} };
  } catch {
    return { versions: {} };
  }
}

export async function applyRecordedProvenance(row, projectRoot) {
  if (!row || row.version_record_state || !row.version || !projectRoot) return row;
  const version = String(row.version).replace(/^v/i, '');
  const record = readReleaseProvenance(projectRoot).versions?.[version];
  if (record) {
    return {
      ...row,
      source_commit: record.sourceCommit || null,
      version_commit: record.versionCommit || null,
      version_record_state: record.status || null,
      version_record_message: record.operatorMessage || record.decision || null,
    };
  }
  if (!['succeeded', 'failed-verify'].includes(String(row.status || '').toLowerCase())) return row;
  // #7089 — this cache used to be keyed on HEAD and therefore spent one
  // `rev-parse HEAD` per build row on every /release/builds poll, and threw the
  // whole cache away every time a commit landed. Neither is needed: "which
  // commit records version X" is searched over `--all`, not over HEAD, and once
  // such a commit exists it never stops existing. Positive answers are
  // therefore cached for the process lifetime and only the negative answer —
  // the one a later commit can change — carries a short expiry.
  const cacheKey = `${projectRoot}\0${version}`;
  const cached = versionCommitCache.get(cacheKey);
  let commit;
  if (cached && (cached.commit || cached.expiresAt > Date.now())) commit = cached.commit;
  if (commit === undefined) {
    commit = null;
    try {
      const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const candidates = (await git(projectRoot, ['log', '--all', '-G', `"version"[[:space:]]*:[[:space:]]*"${escaped}"`, '--format=%H', '--', 'package.json']))
        .split(/\r?\n/).filter(Boolean);
      for (const candidate of candidates) {
        try {
          if (readVersion(await git(projectRoot, ['show', `${candidate}:package.json`], { encoding: 'utf8' })) === version) {
            commit = candidate;
            break;
          }
        } catch {}
      }
    } catch {}
    versionCommitCache.set(cacheKey, {
      commit,
      expiresAt: Date.now() + UNRECORDED_VERSION_TTL_MS,
    });
  }
  if (commit) return { ...row, version_commit: commit, version_record_state: 'recorded' };
  return {
    ...row,
    version_record_state: 'unrecorded',
    version_record_message: `Version ${version} was built, but no commit records that version. The build was not blocked; record the release or mark the artifact unpublishable.`,
  };
}
