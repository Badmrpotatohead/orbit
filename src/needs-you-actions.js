import { runGitInWorker, runGitTaskInWorker } from './git-executor.js';
import { invalidateSalvageRefCache } from './run-branch-reconciler.js';
import { notifySalvageRefChanged } from './salvage-ref-events.js';
import { failureDetail, gitRaw, parkDirtyBehindCheckout } from './canonical-dirty-behind-park.js';
import { reconcileCanonicalWorkspace } from './canonical-worktree-sync.js';
import { resolveGitIndexLockPath } from './git-index-lock-health.js';
import {
  PARKED_WORK_STATES,
  buildParkRecord,
  isOrbitRegeneratedPath,
  missingLfsObjects,
  publishParkedWorkRecord,
  writeParkRecord,
} from './parked-work.js';

const HASH_RE = /^[a-f0-9]{40,64}$/i;

function text(result) {
  return String(result?.stdout || '').trim();
}

async function git(runGit, cwd, args, label, timeout = 30_000) {
  const result = await runGit(cwd, args, {
    timeout,
    label: `needs-you:${label}`,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' },
  });
  if (result?.status !== 0) {
    const error = new Error(`git ${args[0]} failed: ${failureDetail(result)}`);
    error.code = result?.error?.code || result?.status || 'GIT_FAILED';
    error.git = { args, status: result?.status, stderr: String(result?.stderr || '') };
    throw error;
  }
  return text(result);
}

function configuredBranch(project = {}) {
  return String(project?.settings?.worktree?.canonicalBranch
    || project?.worktree?.canonicalBranch
    || project?.canonicalBranch
    || project?.canonical_branch
    || project?.defaultBranch
    || project?.default_branch
    || '').trim().replace(/^refs\/heads\//, '');
}

function configuredWorkspaceBranch(project = {}) {
  return String(project?.settings?.worktree?.workspaceBranch || project?.worktree?.workspaceBranch || '')
    .trim().replace(/^refs\/heads\//, '');
}

async function resolveDefaultBranch(project, runGit) {
  const cwd = String(project?.path || '').trim();
  if (!cwd) throw new Error('The project has no configured checkout path.');
  const candidates = [configuredBranch(project)];
  const remoteHead = await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], {
    timeout: 10_000, label: 'needs-you:resolve-remote-head', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (remoteHead?.status === 0) candidates.push(text(remoteHead).replace(/^origin\//, ''));
  const current = await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    timeout: 10_000, label: 'needs-you:resolve-current-branch', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const workspaceBranch = configuredWorkspaceBranch(project);
  if (current?.status === 0 && text(current) !== workspaceBranch && !/^(?:run|salvage)\//.test(text(current))) candidates.push(text(current));
  candidates.push('main', 'master');
  for (const branch of [...new Set(candidates.filter(value => value && value !== workspaceBranch))]) {
    const exists = await runGit(cwd, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], {
      timeout: 10_000, label: 'needs-you:resolve-default-branch', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (exists?.status === 0 && HASH_RE.test(text(exists))) return { cwd, branch, ref: `refs/heads/${branch}` };
  }
  throw new Error('No local canonical/default branch could be resolved. Configure canonicalBranch explicitly.');
}

export async function pushProjectDefaultBranch({ projectSlug, project, expectedBranch = null, expectedUpstream = null, runGit = runGitInWorker } = {}) {
  const { cwd, branch, ref } = await resolveDefaultBranch(project, runGit);
  const tracking = await git(runGit, cwd, [
    'for-each-ref', '--format=%(upstream:remotename)%09%(upstream:remoteref)', ref,
  ], 'read-tracking');
  const [remote, remoteRef] = tracking.split('\t').map(value => String(value || '').trim());
  if (!remote || !/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(remoteRef || '')) {
    throw new Error(`${projectSlug || 'Project'} default branch ${branch} has no valid tracking remote branch.`);
  }
  const remoteBranch = remoteRef.slice('refs/heads/'.length);
  const upstream = `${remote}/${remoteBranch}`;
  if ((expectedBranch && branch !== expectedBranch) || (expectedUpstream && upstream !== expectedUpstream)) {
    const error = new Error(`Refusing to push: the alarm named ${expectedBranch || branch} -> ${expectedUpstream || upstream}, but the project's current default tracking branch is ${branch} -> ${upstream}. Refresh Needs You and confirm the current entity.`);
    error.code = 'STALE_INCIDENT';
    throw error;
  }
  const remoteTrackingRef = `refs/remotes/${remote}/${remoteBranch}`;
  await git(runGit, cwd, ['fetch', '--no-tags', remote, `+${remoteRef}:${remoteTrackingRef}`], 'fetch-tracking', 60_000);
  const ancestry = await runGit(cwd, ['merge-base', '--is-ancestor', remoteTrackingRef, ref], {
    timeout: 15_000, label: 'needs-you:verify-fast-forward', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (ancestry?.status !== 0) {
    const error = new Error(`Refusing to push ${branch}: ${remote}/${remoteBranch} is not an ancestor of the local default branch (non-fast-forward). Fetch and reconcile it first.`);
    error.code = 'NON_FAST_FORWARD';
    throw error;
  }
  const before = await git(runGit, cwd, ['rev-parse', ref], 'read-local-tip');
  await git(runGit, cwd, ['push', '--porcelain', remote, `${ref}:${remoteRef}`], 'push-default-branch', 60_000);
  return { ok: true, project: projectSlug || null, branch, ref, remote, remoteRef, pushedTip: before.toLowerCase(), forced: false };
}

export async function clearProjectStaleGitIndexLock({
  projectSlug,
  project,
  expectedLockPath = null,
  runGit = runGitInWorker,
  clearLock = (cwd, lockPath) => runGitTaskInWorker(
    cwd,
    'clear-stale-git-index-lock',
    { lockPath },
    { label: 'needs-you:clear-stale-index-lock', timeout: 15_000 },
  ),
} = {}) {
  const cwd = String(project?.path || '').trim();
  if (!cwd) throw new Error('The project has no configured checkout path.');
  const gitPath = await git(runGit, cwd, ['rev-parse', '--git-path', 'index.lock'], 'resolve-index-lock');
  const lockPath = resolveGitIndexLockPath(cwd, gitPath);
  if (!lockPath) throw new Error('Git did not return an index lock path.');
  if (expectedLockPath && resolveGitIndexLockPath(cwd, expectedLockPath) !== lockPath) {
    const error = new Error('The stale-lock alarm no longer names this checkout\'s current Git index lock. Refresh Needs You.');
    error.code = 'STALE_INCIDENT';
    throw error;
  }
  const result = await clearLock(cwd, lockPath);
  if (!result.ok) {
    const message = result.lock?.message || `Git index lock ${lockPath} could not be cleared (${result.reason}).`;
    const error = new Error(message);
    error.code = result.reason === 'live-owner' || result.reason === 'live-owner-on-recheck' ? 'GIT_LOCK_LIVE_OWNER' : 'GIT_LOCK_CLEAR_REFUSED';
    error.lock = result.lock;
    throw error;
  }
  return { ...result, project: projectSlug || null, lockPath };
}

export async function syncProjectCanonicalCheckout({ projectSlug, project, expectedBranch = null, expectedUpstream = null, runGit = runGitInWorker, parkDirtyBehind = false, now = new Date(), log } = {}) {
  const { cwd, branch, ref } = await resolveDefaultBranch(project, runGit);
  const tracking = await git(runGit, cwd, [
    'for-each-ref', '--format=%(upstream:remotename)%09%(upstream:remoteref)', ref,
  ], 'sync-read-tracking');
  const [remote, remoteRef] = tracking.split('\t').map(value => String(value || '').trim());
  if (!remote || !/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(remoteRef || '')) {
    throw new Error(`${projectSlug || 'Project'} canonical branch ${branch} has no valid tracking remote branch.`);
  }
  const remoteBranch = remoteRef.slice('refs/heads/'.length);
  const upstream = `${remote}/${remoteBranch}`;
  if ((expectedBranch && branch !== expectedBranch) || (expectedUpstream && upstream !== expectedUpstream)) {
    const error = new Error(`The checkout alarm named ${expectedBranch || branch} -> ${expectedUpstream || upstream}, but the current tracking branch is ${branch} -> ${upstream}. Refresh Needs You.`);
    error.code = 'STALE_INCIDENT';
    throw error;
  }
  const remoteTrackingRef = `refs/remotes/${remote}/${remoteBranch}`;
  await git(runGit, cwd, ['fetch', '--no-tags', remote, `+${remoteRef}:${remoteTrackingRef}`], 'sync-fetch-tracking', 60_000);
  const previousTip = (await git(runGit, cwd, ['rev-parse', `${ref}^{commit}`], 'sync-read-local-tip')).toLowerCase();
  const newTip = (await git(runGit, cwd, ['rev-parse', `${remoteTrackingRef}^{commit}`], 'sync-read-remote-tip')).toLowerCase();
  const result = await reconcileCanonicalWorkspace({
    projectRoot: cwd,
    project: projectSlug || null,
    projectConfig: project,
    canonicalRef: ref,
    previousTip,
    newTip,
    runGit,
    now,
    log,
  });
  if (result?.preservationReason === 'dirty-behind' && parkDirtyBehind === true) {
    const parked = await parkDirtyBehindCheckout({ projectSlug, cwd, runGit, now });
    const retried = await reconcileCanonicalWorkspace({
      projectRoot: cwd,
      project: projectSlug || null,
      projectConfig: project,
      canonicalRef: ref,
      previousTip,
      newTip,
      runGit,
    });
    if (retried?.error || retried?.preservationReason) {
      const error = new Error(parked.tag
        ? `Changes are safe on ${parked.tag}, but the checkout did not fast-forward: ${retried.error || retried.preservationReason}`
        : (retried.error || `Canonical checkout synchronization was refused (${retried.preservationReason}).`));
      error.code = 'CHECKOUT_SYNC_REFUSED';
      error.tag = parked.tag || null;
      error.sync = retried;
      throw error;
    }
    return {
      ...retried,
      ok: true,
      project: projectSlug || null,
      branch,
      ref,
      remote,
      remoteRef,
      upstream,
      tag: parked.tag,
      parkedPaths: parked.paths,
    };
  }
  if (result?.error || result?.preservationReason) {
    const error = new Error(result.error || `Canonical checkout synchronization was refused (${result.preservationReason}).`);
    error.code = result.preservationReason === 'dirty-behind' ? 'DIRTY_CHECKOUT' : 'CHECKOUT_SYNC_REFUSED';
    error.sync = result;
    throw error;
  }
  return { ...result, ok: true, project: projectSlug || null, branch, ref, remote, remoteRef, upstream };
}

function statusPaths(porcelain) {
  const paths = [];
  const tokens = String(porcelain || '').split('\0');
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    paths.push(token.slice(3).replace(/\\/g, '/'));
    if (xy[0] === 'R' || xy[0] === 'C') index += 1;
  }
  return [...new Set(paths.filter(Boolean))].sort();
}

function safeRefPart(value) {
  return String(value || 'project').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
}

async function parkOverlayPaths({ projectSlug, project, runGit, now, selectedPaths, reason = null, source = 'needs-you-park', incidentId = null }) {
  const cwd = String(project?.path || '').trim();
  const marker = `Orbit Needs You park: ${projectSlug || 'project'} ${now.toISOString()}`;
  const beforeStash = await runGit(cwd, ['rev-parse', '--verify', 'refs/stash^{commit}'], {
    timeout: 10_000, label: 'needs-you:park-before-stash', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const beforeStashTip = beforeStash?.status === 0 ? text(beforeStash).toLowerCase() : null;
  await git(runGit, cwd, ['stash', 'push', '--include-untracked', '-m', marker, '--', ...selectedPaths], 'park-stash', 60_000);
  const stashTip = (await git(runGit, cwd, ['rev-parse', '--verify', 'refs/stash^{commit}'], 'park-stash-tip')).toLowerCase();
  if (!HASH_RE.test(stashTip)) throw new Error('The parked stash did not resolve to a commit; it was preserved in refs/stash.');
  if (stashTip === beforeStashTip) throw new Error('The stash command did not create a new stash; the existing stash was left untouched.');
  const stashIdentity = await git(runGit, cwd, ['stash', 'list', '-1', '--format=%H%x09%gs'], 'park-stash-identity');
  const [listedTip, listedSubject] = stashIdentity.split('\t');
  if (String(listedTip || '').toLowerCase() !== stashTip || !String(listedSubject || '').includes(marker)) {
    throw new Error('The new stash could not be identified by exact hash and marker; refs/stash was preserved.');
  }
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const stem = `refs/salvage/needs-you-${safeRefPart(projectSlug)}-${stamp}`;
  let ref = stem;
  for (let suffix = 0; suffix < 100; suffix += 1) {
    ref = suffix ? `${stem}-${suffix}` : stem;
    const exists = await runGit(cwd, ['show-ref', '--verify', '--quiet', ref], {
      timeout: 10_000, label: 'needs-you:park-ref-collision', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (exists?.status !== 0) break;
    if (suffix === 99) throw new Error('Could not allocate a unique refs/salvage name; the stash was preserved.');
  }
  await git(runGit, cwd, ['update-ref', ref, stashTip], 'park-create-salvage');
  const parkedTip = (await git(runGit, cwd, ['rev-parse', '--verify', `${ref}^{commit}`], 'park-verify-salvage')).toLowerCase();
  if (parkedTip !== stashTip) throw new Error(`Salvage ref verification failed; ${ref} was not proven to contain the stash, so refs/stash was preserved.`);
  const parkedPaths = (await git(runGit, cwd, ['stash', 'show', '--name-only', '--include-untracked', ref], 'park-scope'))
    .split(/\r?\n/).map(value => value.trim().replace(/\\/g, '/')).filter(Boolean).sort();
  const missingPaths = selectedPaths.filter(path => !parkedPaths.includes(path));
  if (missingPaths.length) {
    throw new Error(`Salvage scope verification failed for ${missingPaths.join(', ')}; ${ref} and refs/stash were both preserved.`);
  }
  // #7848 — the durable park record is written while the stash is still on
  // the stack, before anything else can happen to the checkout. A park with no
  // record is how Lanternwake's map went missing for a day: the ref existed,
  // but nothing listed what it held or said it had to come back.
  let parkRecord = null;
  let parkRecordError = null;
  try {
    parkRecord = await buildParkRecord({ runGit, projectSlug, projectRoot: cwd, ref, tip: stashTip, reason, source, incidentId, now });
    parkRecord.lfsMissing = missingLfsObjects(cwd, parkRecord);
    writeParkRecord(cwd, parkRecord);
  } catch (error) {
    parkRecordError = error?.message || String(error);
  }
  const currentStashTip = (await git(runGit, cwd, ['rev-parse', '--verify', 'stash@{0}^{commit}'], 'park-before-drop')).toLowerCase();
  if (currentStashTip !== stashTip) throw new Error(`The stash stack changed while parking; ${ref} is safe and no stash was dropped.`);
  await git(runGit, cwd, ['stash', 'drop', 'stash@{0}'], 'park-drop-stash');
  const clean = await gitRaw(runGit, cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'], 'park-clean-status');
  const cleanPaths = statusPaths(clean);
  const remainingPaths = selectedPaths.filter(path => cleanPaths.includes(path));
  if (remainingPaths.length) throw new Error(`The salvage ref ${ref} was created, but ${remainingPaths.join(', ')} remained in the checkout.`);
  invalidateSalvageRefCache(cwd);
  notifySalvageRefChanged(cwd);
  // Raise "parked work waiting" now. If the record could not be written, the
  // alarm still names the ref and its paths; the parked-work backfill writes
  // the record later, and the retention guard protects the unrecorded ref.
  publishParkedWorkRecord(parkRecord || {
    project: projectSlug || null,
    ref,
    tip: stashTip,
    parkedAt: now.toISOString(),
    reason: reason ? `${reason}; park record not yet written: ${parkRecordError}` : `park record not yet written: ${parkRecordError}`,
    state: PARKED_WORK_STATES.PENDING,
    paths: parkedPaths.filter(path => !isOrbitRegeneratedPath(path)).map(path => ({ path, status: 'M', size: null, managed: false, resolution: null })),
  });
  return {
    ok: true,
    project: projectSlug || null,
    ref,
    tip: stashTip,
    paths: parkedPaths,
    fileCount: parkedPaths.length,
    parkRecord: parkRecord ? { state: parkRecord.state, pendingCount: parkRecord.paths.filter(entry => !entry.managed && !entry.resolution).length } : null,
    parkRecordError,
  };
}

export async function parkSelectedOverlay({ projectSlug, project, paths, runGit = runGitInWorker, now = new Date(), reason = 'selected paths parked so the checkout could move', source = 'needs-you-park-selected', incidentId = null } = {}) {
  const cwd = String(project?.path || '').trim();
  if (!cwd) throw new Error('The project has no configured checkout path.');
  const porcelain = await gitRaw(runGit, cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'], 'park-status');
  const beforePaths = statusPaths(porcelain);
  const selectedPaths = [...new Set(paths || [])].sort();
  if (!selectedPaths.length) throw new Error('No paths were selected for parking.');
  const missingPaths = selectedPaths.filter(path => !beforePaths.includes(path));
  if (missingPaths.length) throw new Error(`Cannot park paths absent from the checkout status: ${missingPaths.join(', ')}.`);
  return parkOverlayPaths({ projectSlug, project, runGit, now, selectedPaths, reason, source, incidentId });
}

export async function parkCanonicalOverlay({ projectSlug, project, runGit = runGitInWorker, now = new Date(), reason = 'Needs You park overlay', source = 'needs-you-park-overlay', incidentId = null } = {}) {
  const cwd = String(project?.path || '').trim();
  if (!cwd) throw new Error('The project has no configured checkout path.');
  const porcelain = await gitRaw(runGit, cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'], 'park-status');
  // #7848 item 8 — files Orbit regenerates (.orbit/**, the Codex MCP managed
  // file) are not the operator's work: parking them strands a stale copy and
  // restoring it would overwrite the newer generated one. They stay in place.
  const beforePaths = statusPaths(porcelain).filter(path => !isOrbitRegeneratedPath(path));
  if (!beforePaths.length) throw new Error(`${projectSlug || 'Project'} canonical checkout is already clean (Orbit-regenerated files are never parked).`);
  return parkOverlayPaths({ projectSlug, project, runGit, now, selectedPaths: beforePaths, reason, source, incidentId });
}

function jsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}
