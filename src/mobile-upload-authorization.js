import { resolve } from 'node:path';

import { runGitInWorker } from './git-executor.js';

const FULL_COMMIT_RE = /^[0-9a-f]{40}$/i;

function cleanGitEnvironment() {
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[name];
  }
  return env;
}

async function defaultRunGit(projectRoot, args) {
  return runGitInWorker(resolve(projectRoot), args, {
    label: 'mobile-upload-authorization',
    timeout: 30_000,
    env: cleanGitEnvironment(),
  });
}

function output(result) {
  return String(result?.stdout || '').trim();
}

async function callGit(runGit, projectRoot, args) {
  try {
    return await runGit(projectRoot, args);
  } catch (error) {
    return { status: -1, stdout: '', stderr: error?.message || String(error) };
  }
}

function normalizeBranch(value) {
  return String(value || '').trim().replace(/^refs\/heads\//, '');
}

function readPackageVersion(raw) {
  try {
    const version = JSON.parse(String(raw || ''))?.version;
    return typeof version === 'string' ? version.trim() : '';
  } catch {
    return '';
  }
}

function decision({ allowed, code, reason, sourceCommit, protectedBranch, protectedBranchCommit, releaseVersion, versionCommit }) {
  return {
    allowed,
    outcome: allowed ? 'authorized' : 'refused',
    code,
    reason,
    sourceCommit: sourceCommit || null,
    protectedBranch,
    protectedBranchCommit: protectedBranchCommit || null,
    releaseVersion: releaseVersion || null,
    versionCommit: versionCommit || null,
  };
}

function refusal(values, code, detail) {
  const commit = values.sourceCommit || values.requestedSource || 'unresolved';
  const reason = `Upload authorization refused [${code}]: commit ${commit}; protected branch '${values.protectedBranch}'; outcome=refused. ${detail}`;
  return decision({ ...values, allowed: false, code, reason });
}

export async function resolveMobileUploadSourceCommit(projectRoot, source = 'HEAD', runGit = defaultRunGit) {
  if (!projectRoot) return null;
  const requestedSource = String(source || 'HEAD').trim() || 'HEAD';
  const result = await callGit(runGit, projectRoot, ['rev-parse', '--verify', `${requestedSource}^{commit}`]);
  const commit = output(result).toLowerCase();
  return result?.status === 0 && FULL_COMMIT_RE.test(commit) ? commit : null;
}

/**
 * Authorize one mobile store upload from immutable Git provenance.
 *
 * The checked-out branch is deliberately irrelevant. Authorization requires the
 * exact source commit to be an ancestor of the configured protected branch and
 * the release version recorded at that commit to match the requested artifact.
 */
export async function authorizeMobileUpload({
  projectRoot,
  strategy = {},
  request = {},
  mobileConfig = {},
  sourceCommit = null,
  versionCommit = null,
  releaseVersion = null,
  runGit = defaultRunGit,
} = {}) {
  const protectedBranch = normalizeBranch(mobileConfig.uploadBranch || strategy.uploadBranch || 'main');
  const requestedSource = String(sourceCommit || 'HEAD').trim() || 'HEAD';
  const values = {
    requestedSource,
    sourceCommit: null,
    protectedBranch,
    protectedBranchCommit: null,
    releaseVersion: String(releaseVersion || '').trim() || null,
    versionCommit: String(versionCommit || '').trim().toLowerCase() || null,
  };

  if (!projectRoot) return refusal(values, 'project_root_missing', 'The project root was not provided.');
  if (!protectedBranch) return refusal(values, 'protected_branch_missing', 'No protected upload branch is configured.');

  const branchFormat = await callGit(runGit, projectRoot, ['check-ref-format', '--branch', protectedBranch]);
  if (branchFormat?.status !== 0) {
    return refusal(values, 'protected_branch_invalid', `The configured protected branch name is invalid.`);
  }

  const resolvedSource = await callGit(runGit, projectRoot, ['rev-parse', '--verify', `${requestedSource}^{commit}`]);
  values.sourceCommit = output(resolvedSource).toLowerCase() || null;
  if (resolvedSource?.status !== 0 || !FULL_COMMIT_RE.test(values.sourceCommit || '')) {
    return refusal(values, 'source_commit_unresolved', `Git could not resolve immutable source '${requestedSource}' to a commit.`);
  }

  const protectedRef = `refs/heads/${protectedBranch}`;
  const resolvedProtected = await callGit(runGit, projectRoot, ['rev-parse', '--verify', `${protectedRef}^{commit}`]);
  values.protectedBranchCommit = output(resolvedProtected).toLowerCase() || null;
  if (resolvedProtected?.status !== 0 || !FULL_COMMIT_RE.test(values.protectedBranchCommit || '')) {
    return refusal(values, 'protected_branch_unresolved', `Git could not resolve ${protectedRef} to a commit.`);
  }

  if (strategy?.autoUpload !== true) {
    return refusal(values, 'auto_upload_not_declared', 'This release target does not declare automatic upload capability.');
  }
  if (request?.skipUpload === true) {
    return refusal(values, 'build_only_requested', 'The build request explicitly selected build only.');
  }
  if (mobileConfig?.autoUploadDisabled === true) {
    return refusal(values, 'auto_upload_disabled', 'Automatic uploads are disabled in the project configuration.');
  }

  const ancestry = await callGit(runGit, projectRoot, ['merge-base', '--is-ancestor', values.sourceCommit, values.protectedBranchCommit]);
  if (ancestry?.status !== 0) {
    const detail = ancestry?.status === 1
      ? `Commit ${values.sourceCommit} is not reachable from protected branch '${protectedBranch}' at ${values.protectedBranchCommit}.`
      : `Git could not prove reachability from protected branch '${protectedBranch}' at ${values.protectedBranchCommit}.`;
    return refusal(values, 'source_commit_not_reachable', detail);
  }

  if (values.versionCommit && values.versionCommit !== values.sourceCommit) {
    return refusal(
      values,
      'version_record_commit_mismatch',
      `Recorded version commit ${values.versionCommit} does not match the immutable source commit ${values.sourceCommit}.`,
    );
  }

  const packageAtCommit = await callGit(runGit, projectRoot, ['show', `${values.sourceCommit}:package.json`]);
  const recordedVersion = packageAtCommit?.status === 0 ? readPackageVersion(packageAtCommit.stdout) : '';
  if (!recordedVersion) {
    return refusal(values, 'release_version_unrecorded', `Commit ${values.sourceCommit} does not contain a readable package.json release version.`);
  }
  if (values.releaseVersion && recordedVersion !== values.releaseVersion) {
    return refusal(
      values,
      'release_version_mismatch',
      `Commit ${values.sourceCommit} records release version '${recordedVersion}', not '${values.releaseVersion}'.`,
    );
  }
  values.releaseVersion = values.releaseVersion || recordedVersion;
  values.versionCommit = values.versionCommit || values.sourceCommit;

  return decision({
    ...values,
    allowed: true,
    code: 'authorized',
    reason: `Upload authorized: commit ${values.sourceCommit} is reachable from protected branch '${protectedBranch}' at ${values.protectedBranchCommit}, and records release version '${values.releaseVersion}'. outcome=authorized.`,
  });
}

export function mobileUploadAuthorizationMessage(authorization, prefix = 'Built without uploading.') {
  if (!authorization) return `${prefix} Upload authorization produced no decision.`;
  return `${prefix} ${authorization.reason}`;
}
