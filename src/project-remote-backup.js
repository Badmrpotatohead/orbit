import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

import { getProject, loadConfig, patchProject } from './config.js';
import { runGitInWorker } from './git-executor.js';
import { redactGitRemoteUrl } from './git-inspection.js';
import {
  createPrivateGitHubRepository,
  findGitHubBackupRepository,
} from './github-repository-adapter.js';
import { log } from './logger.js';
import { physicalRelativePath, samePhysicalPath } from './physical-path-identity.js';
import { getSecret } from './vault.js';

export const REMOTE_BACKUP_STATES = Object.freeze({
  NONE: 'none',
  OFFER_DECLINED: 'offer_declined',
  OFFER_UNAVAILABLE: 'offer_unavailable',
  CREATE_REQUESTED: 'create_requested',
  REPO_CREATED: 'repo_created',
  REMOTE_ADDED: 'remote_added',
  PUSH_IN_PROGRESS: 'push_in_progress',
  CREATED_PUSHED: 'created_pushed',
  CREATE_FAILED: 'create_failed',
  ADD_REMOTE_FAILED: 'add_remote_failed',
  CREATED_PUSH_FAILED: 'created_push_failed',
});

export const REMOTE_BACKUP_ACTIVE_STATES = Object.freeze([
  REMOTE_BACKUP_STATES.CREATE_REQUESTED,
  REMOTE_BACKUP_STATES.REPO_CREATED,
  REMOTE_BACKUP_STATES.REMOTE_ADDED,
  REMOTE_BACKUP_STATES.PUSH_IN_PROGRESS,
]);

export const GITHUB_MAX_BLOB_BYTES = 100 * 1024 * 1024;
export const GITHUB_PUSH_TIMEOUT_MS = 45_000;
export const GITHUB_ASKPASS_PREFIX = 'orbit-github-askpass-';

const SHA_PATTERN = /^[0-9a-f]{40,64}$/i;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9_]+$/;
const activeOperations = new Map();

const FAILURE_DETAILS = Object.freeze({
  auth_failed: 'Your GitHub connection needs refreshing.',
  name_conflict: 'That repository name is already in use. Choose another name.',
  timeout: 'The operation timed out. You can retry safely.',
  provider_unavailable: 'GitHub could not complete the request.',
  provider_identity_missing: 'GitHub did not return a durable repository identity.',
  provider_identity_mismatch: 'The GitHub repository no longer matches this backup operation.',
  provider_repo_missing: 'The private GitHub repository could not be found.',
  private_required: 'Orbit only creates private repositories for backup.',
  git_precondition_changed: 'The local branch or commit changed before backup could continue.',
  git_remote_present: 'This project already has a Git remote.',
  git_remote_mismatch: 'The local origin does not match this backup operation.',
  git_remote_add_failed: 'Orbit could not add the private GitHub repository as origin.',
  git_push_failed: 'GitHub rejected the upload.',
  git_upstream_failed: 'The upload finished, but Orbit could not record the upstream branch.',
  remote_branch_diverged: 'The GitHub branch contains different history. Orbit will not force-push.',
  large_file: 'The repository contains a file above GitHub’s 100 MB Git limit.',
  lfs_unavailable: 'This repository uses Git LFS, but Git LFS is not available locally.',
  repository_unavailable: 'The project is not currently safe to push.',
  token_unavailable: 'Connect GitHub in project settings to enable private backup.',
});

function nowIso() {
  return new Date().toISOString();
}

function samePath(left, right) {
  return samePhysicalPath(left, right);
}

function hasGithubToken(getSecretFn = getSecret) {
  try {
    return Boolean(String(getSecretFn('github_token') || '').trim());
  } catch {
    return false;
  }
}

function readGithubToken(getSecretFn = getSecret) {
  let token = '';
  try {
    token = String(getSecretFn('github_token') || '').trim();
  } catch {
    token = '';
  }
  if (!token) {
    const error = new Error(FAILURE_DETAILS.token_unavailable);
    error.code = 'AUTH_FAILED';
    throw error;
  }
  return token;
}

function cleanGitEnvironment(extra = {}) {
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_') || key === 'ORBIT_GITHUB_PUSH_SECRET') continue;
    environment[key] = value;
  }
  return { ...environment, ...extra };
}

async function gitResult(projectPath, args, {
  runGit = runGitInWorker,
  env,
  encoding = 'utf8',
  timeout = 15_000,
  label = 'project-remote-backup',
  maxBuffer,
} = {}) {
  try {
    const result = await runGit(projectPath, args, {
      encoding,
      timeout,
      label,
      env: env || cleanGitEnvironment(),
      ...(maxBuffer ? { maxBuffer } : {}),
    });
    return {
      status: Number.isInteger(result?.status) ? result.status : -1,
      stdout: result?.stdout ?? (encoding === 'buffer' ? Buffer.alloc(0) : ''),
      errorCode: result?.error?.code || null,
    };
  } catch (error) {
    return {
      status: -1,
      stdout: encoding === 'buffer' ? Buffer.alloc(0) : '',
      errorCode: error?.code || 'EXECUTOR_REJECTED',
    };
  }
}

function outputText(result) {
  return typeof result?.stdout === 'string' ? result.stdout.trim() : '';
}

function outputLines(result) {
  return outputText(result).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

async function readRepositoryFacts(projectPath, { runGit = runGitInWorker } = {}) {
  const [root, head, branch, remotes] = await Promise.all([
    gitResult(projectPath, ['rev-parse', '--show-toplevel'], { runGit }),
    gitResult(projectPath, ['rev-parse', '--verify', 'HEAD'], { runGit }),
    gitResult(projectPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { runGit }),
    gitResult(projectPath, ['remote'], { runGit }),
  ]);
  return {
    root: root.status === 0 ? outputText(root) : null,
    head: head.status === 0 && SHA_PATTERN.test(outputText(head)) ? outputText(head) : null,
    branch: branch.status === 0 && outputText(branch) && outputText(branch) !== 'HEAD'
      ? outputText(branch)
      : null,
    remotes: remotes.status === 0 ? outputLines(remotes) : null,
    readable: [root, head, branch, remotes].every((result) => result.status >= 0),
  };
}

function unavailable(reason, facts = null) {
  return { eligible: false, reason, facts, preview: null };
}

async function inspectTreeAndLfs(projectPath, { runGit = runGitInWorker } = {}) {
  const tree = await gitResult(projectPath, ['ls-tree', '-r', '-l', '-z', 'HEAD'], {
    runGit,
    encoding: 'buffer',
    timeout: 20_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (tree.status !== 0 || !Buffer.isBuffer(tree.stdout)) {
    const error = new Error(FAILURE_DETAILS.repository_unavailable);
    error.code = 'REPOSITORY_UNAVAILABLE';
    throw error;
  }

  let approximateBytes = 0;
  let largestBlobBytes = 0;
  let blobCount = 0;
  for (const rawEntry of tree.stdout.toString('utf8').split('\0')) {
    if (!rawEntry) continue;
    const match = rawEntry.match(/^\d+\s+blob\s+[0-9a-f]+\s+(\d+)\t/i);
    if (!match) continue;
    const size = Number(match[1]);
    if (!Number.isFinite(size)) continue;
    blobCount += 1;
    approximateBytes += size;
    largestBlobBytes = Math.max(largestBlobBytes, size);
  }

  // Include historical blobs, not only the checked-out tree. GitHub evaluates
  // every object sent by the push, so a deleted oversized file is still a
  // predictable failure. --batch-all-objects is read-only and avoids a shell
  // pipeline or touching the user's index/history.
  const allObjects = await gitResult(
    projectPath,
    ['cat-file', '--batch-check=%(objecttype) %(objectsize)', '--batch-all-objects', '--unordered'],
    { runGit, timeout: 20_000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (allObjects.status === 0) {
    let historicalBytes = 0;
    let historicalBlobCount = 0;
    for (const line of outputLines(allObjects)) {
      const match = line.match(/^blob\s+(\d+)$/);
      if (!match) continue;
      const size = Number(match[1]);
      if (!Number.isFinite(size)) continue;
      historicalBlobCount += 1;
      historicalBytes += size;
      largestBlobBytes = Math.max(largestBlobBytes, size);
    }
    approximateBytes = Math.max(approximateBytes, historicalBytes);
    blobCount = Math.max(blobCount, historicalBlobCount);
  }

  const lfsPointers = await gitResult(
    projectPath,
    ['grep', '-l', '-F', 'version https://git-lfs.github.com/spec/v1', 'HEAD', '--'],
    { runGit, timeout: 20_000 },
  );
  const lfsFileCount = lfsPointers.status === 0 ? outputLines(lfsPointers).length : 0;
  let lfsAvailable = true;
  if (lfsFileCount > 0) {
    const lfs = await gitResult(projectPath, ['lfs', 'version'], { runGit, timeout: 10_000 });
    lfsAvailable = lfs.status === 0;
  }

  return {
    approximateBytes,
    largestBlobBytes,
    blobCount,
    lfsFileCount,
    lfsAvailable,
  };
}

async function adoptedPreview(projectPath, treeScope, { runGit = runGitInWorker } = {}) {
  const [commits, dirty] = await Promise.all([
    gitResult(projectPath, ['rev-list', '--count', 'HEAD'], { runGit, timeout: 20_000 }),
    gitResult(projectPath, ['status', '--porcelain=v1'], { runGit, timeout: 20_000 }),
  ]);
  return {
    commitCount: commits.status === 0 ? Math.max(0, Number.parseInt(outputText(commits), 10) || 0) : null,
    approximateBytes: treeScope.approximateBytes,
    largestBlobBytes: treeScope.largestBlobBytes,
    lfsFileCount: treeScope.lfsFileCount,
    hasLfsFiles: treeScope.lfsFileCount > 0,
    dirty: dirty.status === 0 ? Boolean(outputText(dirty)) : null,
  };
}

export async function inspectRemoteBackupEligibility(project, {
  runGit = runGitInWorker,
  includePreview = true,
} = {}) {
  if (!project?.path || !project?.git || typeof project.git !== 'object') {
    return unavailable('repository_unavailable');
  }
  const state = project.git.state;
  if (state !== 'initialized_committed' && state !== 'adopted') {
    return unavailable('repository_unavailable');
  }

  const facts = await readRepositoryFacts(project.path, { runGit });
  if (
    !facts.readable
    || !facts.root
    || !samePath(facts.root, project.path)
    || !facts.head
    || !facts.branch
    || !Array.isArray(facts.remotes)
  ) {
    return unavailable('repository_unavailable', facts);
  }
  if (facts.remotes.length !== 0) return unavailable('git_remote_present', facts);

  if (state === 'initialized_committed') {
    if (
      project.git.provenance !== 'orbit_init'
      || !SHA_PATTERN.test(String(project.git.initialCommitSha || ''))
      || facts.head !== project.git.initialCommitSha
      || !project.git.branch
      || facts.branch !== project.git.branch
    ) {
      return unavailable('repository_unavailable', facts);
    }
  } else {
    if (
      !Array.isArray(project.git.remotes)
      || project.git.remotes.length !== 0
      || !project.git.branch
      || facts.branch !== project.git.branch
    ) {
      return unavailable('git_remote_present', facts);
    }
  }

  let treeScope;
  try {
    treeScope = await inspectTreeAndLfs(project.path, { runGit });
  } catch {
    return unavailable('repository_unavailable', facts);
  }
  if (treeScope.largestBlobBytes > GITHUB_MAX_BLOB_BYTES) return unavailable('large_file', facts);
  if (treeScope.lfsFileCount > 0 && !treeScope.lfsAvailable) return unavailable('lfs_unavailable', facts);

  const preview = state === 'adopted' && includePreview
    ? {
        ...(await adoptedPreview(project.path, treeScope, { runGit })),
        repoName: basename(project.path),
        branch: facts.branch,
      }
    : null;
  return {
    eligible: true,
    reason: null,
    facts,
    preview,
    preflight: treeScope,
  };
}

export function normalizeGitHubBackupName(value) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 100)
    .replace(/[._-]+$/g, '');
  if (!normalized || normalized === '.' || normalized === '..') {
    const error = new Error('Repository name must contain a letter or number.');
    error.code = 'INVALID_REPO_NAME';
    throw error;
  }
  if (!/^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$/.test(normalized)) {
    const error = new Error('Repository name must be 1–100 letters, numbers, dots, hyphens, or underscores.');
    error.code = 'INVALID_REPO_NAME';
    throw error;
  }
  return normalized;
}

function baseRecord(state, overrides = {}) {
  return {
    provider: 'github',
    operationId: null,
    requestedName: null,
    requestedVisibility: 'private',
    state,
    providerRepoId: null,
    providerFullName: null,
    sanitizedUrl: null,
    startedAt: null,
    lastAttemptAt: null,
    retryable: false,
    failureStage: null,
    failureReason: null,
    ...overrides,
  };
}

function patchRemoteBackup(slug, updater, { patchProjectFn = patchProject } = {}) {
  return patchProjectFn(slug, (current) => {
    const existing = current.remoteBackup && typeof current.remoteBackup === 'object'
      ? current.remoteBackup
      : baseRecord(REMOTE_BACKUP_STATES.NONE);
    return { remoteBackup: updater(existing, current) };
  });
}

function publicFailure(reason) {
  if (!reason || typeof reason !== 'object') return null;
  return {
    code: String(reason.code || 'provider_unavailable'),
    detail: String(reason.detail || FAILURE_DETAILS.provider_unavailable),
  };
}

function publicRecord(record) {
  const safe = record && typeof record === 'object'
    ? record
    : baseRecord(REMOTE_BACKUP_STATES.NONE);
  return {
    provider: safe.provider || 'github',
    operationId: safe.operationId || null,
    requestedName: safe.requestedName || null,
    requestedVisibility: 'private',
    state: safe.state || REMOTE_BACKUP_STATES.NONE,
    providerRepoId: safe.providerRepoId || null,
    providerFullName: safe.providerFullName || null,
    sanitizedUrl: redactGitRemoteUrl(safe.sanitizedUrl) || null,
    startedAt: safe.startedAt || null,
    lastAttemptAt: safe.lastAttemptAt || null,
    retryable: safe.retryable === true,
    failureStage: safe.failureStage || null,
    failureReason: publicFailure(safe.failureReason),
  };
}

function userMessageForState(state) {
  if (state === REMOTE_BACKUP_STATES.CREATED_PUSHED) {
    return 'Project created and backed up — a new private GitHub repository was created and uploaded.';
  }
  if (state === REMOTE_BACKUP_STATES.CREATE_FAILED) {
    return "The project is safe locally — Orbit couldn't reach GitHub to create a remote repo (your GitHub connection may need refreshing). You can retry later.";
  }
  if (state === REMOTE_BACKUP_STATES.CREATED_PUSH_FAILED) {
    return "The project is safe locally — the private GitHub repo was created but the upload didn't finish. You can retry the upload later.";
  }
  if (state === REMOTE_BACKUP_STATES.ADD_REMOTE_FAILED) {
    return "The project is safe locally — the private GitHub repo was created but Orbit couldn't add it as the local origin. You can retry later.";
  }
  return null;
}

function retryActionForState(state) {
  if (state === REMOTE_BACKUP_STATES.CREATE_FAILED) return 'retry_create';
  if (state === REMOTE_BACKUP_STATES.ADD_REMOTE_FAILED) return 'retry_add_origin';
  if (state === REMOTE_BACKUP_STATES.CREATED_PUSH_FAILED) return 'retry_push';
  return null;
}

export async function getRemoteBackupSnapshot(slug, {
  getProjectFn = getProject,
  getSecretFn = getSecret,
  patchProjectFn = patchProject,
  runGit = runGitInWorker,
} = {}) {
  const project = getProjectFn(slug);
  if (!project) {
    const error = new Error(`Project '${slug}' not found.`);
    error.code = 'PROJECT_NOT_FOUND';
    throw error;
  }
  const tokenAvailable = hasGithubToken(getSecretFn);
  let record = project.remoteBackup && typeof project.remoteBackup === 'object'
    ? project.remoteBackup
    : baseRecord(REMOTE_BACKUP_STATES.NONE);

  const terminalOrActive = [
    ...REMOTE_BACKUP_ACTIVE_STATES,
    REMOTE_BACKUP_STATES.CREATED_PUSHED,
    REMOTE_BACKUP_STATES.CREATE_FAILED,
    REMOTE_BACKUP_STATES.ADD_REMOTE_FAILED,
    REMOTE_BACKUP_STATES.CREATED_PUSH_FAILED,
  ].includes(record.state);

  if (!tokenAvailable && !terminalOrActive && record.state !== REMOTE_BACKUP_STATES.OFFER_DECLINED) {
    const patched = patchRemoteBackup(slug, (current) => {
      if (
        REMOTE_BACKUP_ACTIVE_STATES.includes(current.state)
        || [
          REMOTE_BACKUP_STATES.CREATED_PUSHED,
          REMOTE_BACKUP_STATES.CREATE_FAILED,
          REMOTE_BACKUP_STATES.ADD_REMOTE_FAILED,
          REMOTE_BACKUP_STATES.CREATED_PUSH_FAILED,
          REMOTE_BACKUP_STATES.OFFER_DECLINED,
        ].includes(current.state)
      ) {
        return current;
      }
      return baseRecord(REMOTE_BACKUP_STATES.OFFER_UNAVAILABLE, {
        failureStage: 'offer',
        failureReason: { code: 'token_unavailable', detail: FAILURE_DETAILS.token_unavailable },
      });
    }, { patchProjectFn });
    record = patched?.remoteBackup || record;
  }

  let eligibility = { eligible: false, reason: 'token_unavailable', preview: null };
  const mayEvaluate = tokenAvailable && !REMOTE_BACKUP_ACTIVE_STATES.includes(record.state)
    && record.state !== REMOTE_BACKUP_STATES.CREATED_PUSHED;
  if (mayEvaluate) eligibility = await inspectRemoteBackupEligibility(project, { runGit });

  const offer = tokenAvailable
    && eligibility.eligible
    && [REMOTE_BACKUP_STATES.NONE, REMOTE_BACKUP_STATES.OFFER_UNAVAILABLE].includes(record.state);
  const canSetup = tokenAvailable && eligibility.eligible && !REMOTE_BACKUP_ACTIVE_STATES.includes(record.state);
  const publicState = publicRecord(record);
  return {
    ...publicState,
    offer,
    canSetup,
    tokenAvailable,
    pending: tokenAvailable
      && !project.git
      && [REMOTE_BACKUP_STATES.NONE, REMOTE_BACKUP_STATES.OFFER_UNAVAILABLE].includes(record.state),
    unavailableReason: eligibility.eligible ? null : eligibility.reason,
    preview: eligibility.preview || null,
    userMessage: userMessageForState(publicState.state),
    retryAction: retryActionForState(publicState.state),
  };
}

export function declineRemoteBackup(slug, {
  patchProjectFn = patchProject,
} = {}) {
  const patched = patchRemoteBackup(slug, (current) => baseRecord(
    REMOTE_BACKUP_STATES.OFFER_DECLINED,
    {
      operationId: current.operationId || null,
      requestedName: current.requestedName || null,
      startedAt: current.startedAt || null,
      lastAttemptAt: nowIso(),
    },
  ), { patchProjectFn });
  return publicRecord(patched?.remoteBackup);
}

function normalizedFailure(error) {
  const code = String(error?.code || '').toUpperCase();
  if (code === 'AUTH_FAILED') return { code: 'auth_failed', detail: FAILURE_DETAILS.auth_failed };
  if (code === 'NAME_CONFLICT' || code === 'INVALID_REPO_NAME') {
    return { code: 'name_conflict', detail: FAILURE_DETAILS.name_conflict };
  }
  if (code === 'TIMEOUT' || code === 'ETIMEDOUT' || code === 'ABORT_ERR') {
    return { code: 'timeout', detail: FAILURE_DETAILS.timeout };
  }
  if (code === 'PROVIDER_IDENTITY_MISSING') {
    return { code: 'provider_identity_missing', detail: FAILURE_DETAILS.provider_identity_missing };
  }
  if (code === 'PROVIDER_IDENTITY_MISMATCH') {
    return { code: 'provider_identity_mismatch', detail: FAILURE_DETAILS.provider_identity_mismatch };
  }
  if (code === 'PROVIDER_REPO_MISSING' || code === 'NOT_FOUND') {
    return { code: 'provider_repo_missing', detail: FAILURE_DETAILS.provider_repo_missing };
  }
  if (code === 'PRIVATE_REPOSITORY_REQUIRED') {
    return { code: 'private_required', detail: FAILURE_DETAILS.private_required };
  }
  if (code === 'GIT_PRECONDITION_CHANGED') {
    return { code: 'git_precondition_changed', detail: FAILURE_DETAILS.git_precondition_changed };
  }
  if (code === 'GIT_REMOTE_PRESENT') {
    return { code: 'git_remote_present', detail: FAILURE_DETAILS.git_remote_present };
  }
  if (code === 'GIT_REMOTE_MISMATCH') {
    return { code: 'git_remote_mismatch', detail: FAILURE_DETAILS.git_remote_mismatch };
  }
  if (code === 'GIT_REMOTE_ADD_FAILED') {
    return { code: 'git_remote_add_failed', detail: FAILURE_DETAILS.git_remote_add_failed };
  }
  if (code === 'REMOTE_BRANCH_DIVERGED') {
    return { code: 'remote_branch_diverged', detail: FAILURE_DETAILS.remote_branch_diverged };
  }
  if (code === 'GIT_UPSTREAM_FAILED') {
    return { code: 'git_upstream_failed', detail: FAILURE_DETAILS.git_upstream_failed };
  }
  if (code === 'GIT_PUSH_FAILED') {
    return { code: 'git_push_failed', detail: FAILURE_DETAILS.git_push_failed };
  }
  if (code === 'LARGE_FILE') return { code: 'large_file', detail: FAILURE_DETAILS.large_file };
  if (code === 'LFS_UNAVAILABLE') return { code: 'lfs_unavailable', detail: FAILURE_DETAILS.lfs_unavailable };
  if (code === 'REPOSITORY_UNAVAILABLE') {
    return { code: 'repository_unavailable', detail: FAILURE_DETAILS.repository_unavailable };
  }
  return { code: 'provider_unavailable', detail: FAILURE_DETAILS.provider_unavailable };
}

function failOperation(slug, state, stage, error, { patchProjectFn = patchProject } = {}) {
  const failure = normalizedFailure(error);
  const patched = patchRemoteBackup(slug, (current) => ({
    ...current,
    state,
    lastAttemptAt: nowIso(),
    retryable: true,
    failureStage: stage,
    failureReason: failure,
  }), { patchProjectFn });
  return patched?.remoteBackup;
}

function assertPreflight(preflight) {
  if (preflight.largestBlobBytes > GITHUB_MAX_BLOB_BYTES) {
    const error = new Error(FAILURE_DETAILS.large_file);
    error.code = 'LARGE_FILE';
    throw error;
  }
  if (preflight.lfsFileCount > 0 && !preflight.lfsAvailable) {
    const error = new Error(FAILURE_DETAILS.lfs_unavailable);
    error.code = 'LFS_UNAVAILABLE';
    throw error;
  }
}

function assertExpectedFacts(project, operation, facts, { requireNoRemotes = false } = {}) {
  if (
    !facts?.root
    || !samePath(facts.root, project.path)
    || !facts.head
    || !facts.branch
    || facts.head !== operation.expectedHead
    || facts.branch !== operation.expectedBranch
  ) {
    const error = new Error(FAILURE_DETAILS.git_precondition_changed);
    error.code = 'GIT_PRECONDITION_CHANGED';
    throw error;
  }
  if (requireNoRemotes && (!Array.isArray(facts.remotes) || facts.remotes.length !== 0)) {
    const error = new Error(FAILURE_DETAILS.git_remote_present);
    error.code = 'GIT_REMOTE_PRESENT';
    throw error;
  }
}

function isInside(parent, child) {
  return physicalRelativePath(parent, child) !== null;
}

function askPassScript(platform) {
  if (platform === 'win32') {
    return [
      '@echo off',
      'setlocal',
      'set "_orbit_prompt=%~1"',
      'echo(%_orbit_prompt%| %SystemRoot%\\System32\\findstr.exe /I "username" >nul',
      'if not errorlevel 1 (',
      '  echo(x-access-token',
      ') else (',
      '  echo(%ORBIT_GITHUB_PUSH_SECRET%',
      ')',
      '',
    ].join('\r\n');
  }
  return [
    '#!/bin/sh',
    'case "$1" in',
    '  *sername*) printf "%s\\n" "x-access-token" ;;',
    '  *) printf "%s\\n" "$ORBIT_GITHUB_PUSH_SECRET" ;;',
    'esac',
    '',
  ].join('\n');
}

export async function withGithubAskPass(projectPath, token, callback, {
  platform = process.platform,
  tempDirectory = tmpdir(),
  onHelperCreated = null,
} = {}) {
  const secret = String(token || '').trim();
  if (!secret || !SAFE_TOKEN_PATTERN.test(secret)) {
    const error = new Error('GitHub credential format is invalid.');
    error.code = 'AUTH_FAILED';
    throw error;
  }
  const root = await mkdtemp(join(tempDirectory, `${GITHUB_ASKPASS_PREFIX}${process.pid}-`));
  if (isInside(projectPath, root)) {
    await rm(root, { recursive: true, force: true });
    throw new Error('Git credential helper must be outside the project root.');
  }
  const helperPath = join(root, platform === 'win32' ? 'askpass.cmd' : 'askpass.sh');
  try {
    await writeFile(helperPath, askPassScript(platform), { encoding: 'utf8', mode: 0o700 });
    try {
      await chmod(root, 0o700);
      await chmod(helperPath, 0o700);
    } catch {
      // Windows does not implement POSIX mode bits. The helper still lives in
      // the current user's restricted OS temp directory and is always removed.
    }
    await onHelperCreated?.(helperPath);
    const environment = cleanGitEnvironment({
      GIT_ASKPASS: helperPath,
      GIT_TERMINAL_PROMPT: '0',
      ORBIT_GITHUB_PUSH_SECRET: secret,
    });
    return await callback({ env: environment, helperPath });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function cleanupStaleGithubAskPassHelpers({
  tempDirectory = tmpdir(),
} = {}) {
  let entries = [];
  try {
    entries = await readdir(tempDirectory, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(GITHUB_ASKPASS_PREFIX)) continue;
    const ownerMatch = entry.name.slice(GITHUB_ASKPASS_PREFIX.length).match(/^(\d+)-/);
    const ownerPid = ownerMatch ? Number.parseInt(ownerMatch[1], 10) : null;
    if (ownerPid && ownerPid !== process.pid) {
      let ownerAlive = false;
      try {
        process.kill(ownerPid, 0);
        ownerAlive = true;
      } catch {
        ownerAlive = false;
      }
      if (ownerAlive) continue;
    }
    await rm(join(tempDirectory, entry.name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

async function remoteOrigin(projectPath, { runGit = runGitInWorker } = {}) {
  const result = await gitResult(projectPath, ['remote', 'get-url', 'origin'], { runGit });
  return result.status === 0 ? redactGitRemoteUrl(outputText(result)) : null;
}

function sameRemote(left, right) {
  const normalizeRemote = (value) => String(redactGitRemoteUrl(value) || '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  return normalizeRemote(left) === normalizeRemote(right);
}

async function ensureRemoteAdded(slug, project, operation, {
  runGit = runGitInWorker,
  patchProjectFn = patchProject,
} = {}) {
  const facts = await readRepositoryFacts(project.path, { runGit });
  assertExpectedFacts(project, operation, facts);
  if (!Array.isArray(facts.remotes)) {
    const error = new Error(FAILURE_DETAILS.git_remote_add_failed);
    error.code = 'GIT_REMOTE_ADD_FAILED';
    throw error;
  }
  if (facts.remotes.includes('origin')) {
    const url = await remoteOrigin(project.path, { runGit });
    if (!sameRemote(url, operation.sanitizedUrl)) {
      const error = new Error(FAILURE_DETAILS.git_remote_mismatch);
      error.code = 'GIT_REMOTE_MISMATCH';
      throw error;
    }
  } else {
    if (facts.remotes.length !== 0) {
      const error = new Error(FAILURE_DETAILS.git_remote_present);
      error.code = 'GIT_REMOTE_PRESENT';
      throw error;
    }
    const immediatelyBefore = await readRepositoryFacts(project.path, { runGit });
    assertExpectedFacts(project, operation, immediatelyBefore, { requireNoRemotes: true });
    const added = await gitResult(
      project.path,
      ['remote', 'add', 'origin', operation.sanitizedUrl],
      { runGit, timeout: 15_000 },
    );
    if (added.status !== 0) {
      const error = new Error(FAILURE_DETAILS.git_remote_add_failed);
      error.code = 'GIT_REMOTE_ADD_FAILED';
      throw error;
    }
    const url = await remoteOrigin(project.path, { runGit });
    if (!sameRemote(url, operation.sanitizedUrl)) {
      const error = new Error(FAILURE_DETAILS.git_remote_mismatch);
      error.code = 'GIT_REMOTE_MISMATCH';
      throw error;
    }
  }

  const patched = patchRemoteBackup(slug, (current) => ({
    ...current,
    state: REMOTE_BACKUP_STATES.REMOTE_ADDED,
    lastAttemptAt: nowIso(),
    retryable: false,
    failureStage: null,
    failureReason: null,
  }), { patchProjectFn });
  return patched?.remoteBackup;
}

function remoteBranchSha(output) {
  const first = String(output || '').trim().split(/\s+/)[0] || '';
  return SHA_PATTERN.test(first) ? first : null;
}

async function pushBranch(slug, project, operation, token, {
  runGit = runGitInWorker,
  patchProjectFn = patchProject,
  askPass = withGithubAskPass,
} = {}) {
  const facts = await readRepositoryFacts(project.path, { runGit });
  assertExpectedFacts(project, operation, facts);
  if (!facts.remotes?.includes('origin')) {
    const error = new Error(FAILURE_DETAILS.git_remote_mismatch);
    error.code = 'GIT_REMOTE_MISMATCH';
    throw error;
  }
  const origin = await remoteOrigin(project.path, { runGit });
  if (!sameRemote(origin, operation.sanitizedUrl)) {
    const error = new Error(FAILURE_DETAILS.git_remote_mismatch);
    error.code = 'GIT_REMOTE_MISMATCH';
    throw error;
  }

  patchRemoteBackup(slug, (current) => ({
    ...current,
    state: REMOTE_BACKUP_STATES.PUSH_IN_PROGRESS,
    lastAttemptAt: nowIso(),
    retryable: false,
    failureStage: null,
    failureReason: null,
  }), { patchProjectFn });

  await askPass(project.path, token, async ({ env }) => {
    const remoteRef = `refs/heads/${operation.expectedBranch}`;
    const before = await gitResult(
      project.path,
      ['ls-remote', '--heads', 'origin', remoteRef],
      { runGit, env, timeout: GITHUB_PUSH_TIMEOUT_MS },
    );
    if (before.status !== 0) {
      const error = new Error(FAILURE_DETAILS.git_push_failed);
      error.code = before.errorCode === 'ETIMEDOUT' ? 'ETIMEDOUT' : 'GIT_PUSH_FAILED';
      throw error;
    }
    const existingSha = remoteBranchSha(before.stdout);
    if (existingSha && existingSha !== operation.expectedHead) {
      const error = new Error(FAILURE_DETAILS.remote_branch_diverged);
      error.code = 'REMOTE_BRANCH_DIVERGED';
      throw error;
    }
    if (!existingSha) {
      const immediatelyBefore = await readRepositoryFacts(project.path, { runGit });
      assertExpectedFacts(project, operation, immediatelyBefore);
      const pushed = await gitResult(
        project.path,
        [
          'push',
          'origin',
          `refs/heads/${operation.expectedBranch}:refs/heads/${operation.expectedBranch}`,
        ],
        { runGit, env, timeout: GITHUB_PUSH_TIMEOUT_MS },
      );
      if (pushed.status !== 0) {
        const error = new Error(FAILURE_DETAILS.git_push_failed);
        error.code = pushed.errorCode === 'ETIMEDOUT' ? 'ETIMEDOUT' : 'GIT_PUSH_FAILED';
        throw error;
      }
    }
  });

  const upstream = await gitResult(
    project.path,
    [
      'branch',
      `--set-upstream-to=origin/${operation.expectedBranch}`,
      operation.expectedBranch,
    ],
    { runGit, timeout: 15_000 },
  );
  if (upstream.status !== 0) {
    const error = new Error(FAILURE_DETAILS.git_upstream_failed);
    error.code = 'GIT_UPSTREAM_FAILED';
    throw error;
  }

  const patched = patchRemoteBackup(slug, (current) => ({
    ...current,
    state: REMOTE_BACKUP_STATES.CREATED_PUSHED,
    lastAttemptAt: nowIso(),
    retryable: false,
    failureStage: null,
    failureReason: null,
  }), { patchProjectFn });
  return patched?.remoteBackup;
}

async function runRemoteBackupOperation(slug, {
  getProjectFn = getProject,
  getSecretFn = getSecret,
  patchProjectFn = patchProject,
  runGit = runGitInWorker,
  findRepository = findGitHubBackupRepository,
  createRepository = createPrivateGitHubRepository,
  askPass = withGithubAskPass,
  afterProviderCreate = null,
} = {}) {
  let project = getProjectFn(slug);
  let operation = project?.remoteBackup;
  if (!project || !operation?.operationId) return null;
  const token = readGithubToken(getSecretFn);

  if (!operation.providerRepoId || !operation.providerFullName) {
    const facts = await readRepositoryFacts(project.path, { runGit });
    assertExpectedFacts(project, operation, facts, { requireNoRemotes: true });
    const preflight = await inspectTreeAndLfs(project.path, { runGit });
    assertPreflight(preflight);

    let identity = await findRepository(operation);
    if (!identity) {
      identity = await createRepository(operation);
      await afterProviderCreate?.({ slug, operation, identity });
    }
    const patched = patchRemoteBackup(slug, (current) => ({
      ...current,
      state: REMOTE_BACKUP_STATES.REPO_CREATED,
      providerRepoId: identity.providerRepoId,
      providerFullName: identity.providerFullName,
      sanitizedUrl: redactGitRemoteUrl(identity.sanitizedUrl),
      lastAttemptAt: nowIso(),
      retryable: false,
      failureStage: null,
      failureReason: null,
    }), { patchProjectFn });
    operation = patched?.remoteBackup;
  } else {
    const identity = await findRepository(operation);
    if (!identity) {
      const error = new Error(FAILURE_DETAILS.provider_repo_missing);
      error.code = 'PROVIDER_REPO_MISSING';
      throw error;
    }
  }

  project = getProjectFn(slug);
  operation = project?.remoteBackup;
  if (!operation?.sanitizedUrl) {
    const error = new Error(FAILURE_DETAILS.provider_identity_missing);
    error.code = 'PROVIDER_IDENTITY_MISSING';
    throw error;
  }

  if (![REMOTE_BACKUP_STATES.REMOTE_ADDED, REMOTE_BACKUP_STATES.PUSH_IN_PROGRESS].includes(operation.state)) {
    operation = await ensureRemoteAdded(slug, project, operation, { runGit, patchProjectFn });
  } else {
    operation = await ensureRemoteAdded(slug, project, operation, { runGit, patchProjectFn });
  }

  project = getProjectFn(slug);
  operation = project?.remoteBackup;
  return pushBranch(slug, project, operation, token, {
    runGit,
    patchProjectFn,
    askPass,
  });
}

export async function resumeRemoteBackup(slug, dependencies = {}) {
  if (activeOperations.has(slug)) return activeOperations.get(slug);
  const operation = (async () => {
    const getProjectFn = dependencies.getProjectFn || getProject;
    try {
      return await runRemoteBackupOperation(slug, dependencies);
    } catch (error) {
      if (error?.preserveRemoteBackupState === true) throw error;
      const currentState = getProjectFn(slug)?.remoteBackup?.state;
      const hasProvider = Boolean(getProjectFn(slug)?.remoteBackup?.providerRepoId);
      let failureState;
      let stage;
      if (!hasProvider || currentState === REMOTE_BACKUP_STATES.CREATE_REQUESTED) {
        failureState = REMOTE_BACKUP_STATES.CREATE_FAILED;
        stage = 'create';
      } else if (currentState === REMOTE_BACKUP_STATES.REPO_CREATED) {
        failureState = REMOTE_BACKUP_STATES.ADD_REMOTE_FAILED;
        stage = 'add_origin';
      } else {
        failureState = REMOTE_BACKUP_STATES.CREATED_PUSH_FAILED;
        stage = 'push';
      }
      return failOperation(slug, failureState, stage, error, dependencies);
    }
  })().finally(() => {
    if (activeOperations.get(slug) === operation) activeOperations.delete(slug);
  });
  activeOperations.set(slug, operation);
  return operation;
}

function launchDetached(slug, dependencies) {
  queueMicrotask(() => {
    void resumeRemoteBackup(slug, dependencies).catch((error) => {
      log(`[remote-backup] ${slug}: detached operation stopped (${normalizedFailure(error).code})`);
    });
  });
}

export async function requestRemoteBackup(slug, {
  requestedName = null,
  detached = true,
  ...dependencies
} = {}) {
  const getProjectFn = dependencies.getProjectFn || getProject;
  const getSecretFn = dependencies.getSecretFn || getSecret;
  const patchProjectFn = dependencies.patchProjectFn || patchProject;
  const runGit = dependencies.runGit || runGitInWorker;
  const project = getProjectFn(slug);
  if (!project) {
    const error = new Error(`Project '${slug}' not found.`);
    error.code = 'PROJECT_NOT_FOUND';
    throw error;
  }
  readGithubToken(getSecretFn);

  const current = project.remoteBackup && typeof project.remoteBackup === 'object'
    ? project.remoteBackup
    : baseRecord(REMOTE_BACKUP_STATES.NONE);
  const retryingProviderStep = Boolean(current.operationId) && [
    REMOTE_BACKUP_STATES.ADD_REMOTE_FAILED,
    REMOTE_BACKUP_STATES.CREATED_PUSH_FAILED,
    REMOTE_BACKUP_STATES.REPO_CREATED,
    REMOTE_BACKUP_STATES.REMOTE_ADDED,
    REMOTE_BACKUP_STATES.PUSH_IN_PROGRESS,
  ].includes(current.state);

  if (!retryingProviderStep) {
    const eligibility = await inspectRemoteBackupEligibility(project, { runGit });
    if (!eligibility.eligible) {
      const error = new Error(FAILURE_DETAILS[eligibility.reason] || FAILURE_DETAILS.repository_unavailable);
      error.code = String(eligibility.reason || 'repository_unavailable').toUpperCase();
      throw error;
    }
    assertPreflight(eligibility.preflight);
    const repoName = normalizeGitHubBackupName(requestedName || current.requestedName || slug);
    const attemptAt = nowIso();
    const operationId = current.operationId || randomUUID();
    patchRemoteBackup(slug, () => baseRecord(REMOTE_BACKUP_STATES.CREATE_REQUESTED, {
      operationId,
      requestedName: repoName,
      requestedVisibility: 'private',
      startedAt: current.startedAt || attemptAt,
      lastAttemptAt: attemptAt,
      expectedHead: eligibility.facts.head,
      expectedBranch: eligibility.facts.branch,
      scopePreview: eligibility.preview,
    }), { patchProjectFn });
  } else {
    patchRemoteBackup(slug, (existing) => ({
      ...existing,
      lastAttemptAt: nowIso(),
      retryable: false,
      failureStage: null,
      failureReason: null,
    }), { patchProjectFn });
  }

  if (detached) launchDetached(slug, { ...dependencies, getProjectFn, getSecretFn, patchProjectFn, runGit });
  else await resumeRemoteBackup(slug, { ...dependencies, getProjectFn, getSecretFn, patchProjectFn, runGit });
  return publicRecord(getProjectFn(slug)?.remoteBackup);
}

export async function recoverPendingRemoteBackups({
  loadConfigFn = loadConfig,
  ...dependencies
} = {}) {
  await cleanupStaleGithubAskPassHelpers(dependencies);
  const projects = loadConfigFn()?.projects || {};
  const resumed = [];
  for (const [slug, project] of Object.entries(projects)) {
    if (!REMOTE_BACKUP_ACTIVE_STATES.includes(project?.remoteBackup?.state)) continue;
    resumed.push(slug);
    launchDetached(slug, dependencies);
  }
  return resumed;
}

export function getRemoteBackupActiveCountForTests() {
  return activeOperations.size;
}
