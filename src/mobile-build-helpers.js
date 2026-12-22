import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export function resolveIosProjectPath(projectPath, configuredPath) {
  return isAbsolute(configuredPath) ? configuredPath : join(projectPath, configuredPath);
}

export function resolveIosUploadLane(lane) {
  return lane === 'testflight' ? 'orbit_testflight' : lane;
}

export function getCurrentGitBranch(projectPath) {
  try {
    const headPath = join(projectPath, '.git', 'HEAD');
    if (!existsSync(headPath)) return null;
    const head = readFileSync(headPath, 'utf8').trim();
    const m = head.match(/^ref:\s+refs\/heads\/(.+)$/);
    return m ? m[1] : head.slice(0, 8);
  } catch {
    return null;
  }
}

export function shouldAutoUpload(strategy, opts, branch, mobileConfig) {
  if (!strategy?.autoUpload) return { allowed: false, reason: 'Strategy has no auto-upload' };
  if (opts?.skipUpload === true) return { allowed: false, reason: 'skipUpload flag set on build request' };
  if (mobileConfig?.autoUploadDisabled === true) {
    return { allowed: false, reason: 'Auto-upload disabled in project config' };
  }
  const expectedBranch = mobileConfig?.uploadBranch || strategy?.uploadBranch || 'main';
  if (!branch) {
    return { allowed: false, reason: `Could not determine current git branch — auto-upload requires branch '${expectedBranch}'` };
  }
  if (branch !== expectedBranch) {
    return { allowed: false, reason: `Not on upload branch (current: '${branch}', expected: '${expectedBranch}')` };
  }
  return { allowed: true, reason: null };
}
