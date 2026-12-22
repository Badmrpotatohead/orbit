import { existsSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import './managed-child-process.js';

import executionContract from './git-execution-contract.cjs';
export const { resolveGitExecution, refreshGitEnvironment, withGitExecutionContract } = executionContract;

export function sanitizeGitFailure(value) {
  return String(value || 'Git could not run.').replace(/https?:\/\/\S+/gi, '[remote]')
    .replace(/(?:token|password|secret|authorization)\s*[:=]\s*\S+/gi, '[redacted]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 400).trim();
}

const GIT_TIMEOUT_MESSAGE = 'Git was too slow to answer while Orbit was busy; this launch will be retried.';

function isGitExecutorTimeout(error) {
  return error?.code === 'ETIMEDOUT';
}

export function gitCapabilityFromResults(execution, version, identity = {}) {
  const machineName = hostname();
  const install = process.platform === 'win32' ? 'winget install --id Git.Git -e --source winget'
    : process.platform === 'darwin' ? 'xcode-select --install' : null;
  const base = { machineName, install, downloadUrl: 'https://git-scm.com/downloads', identity };
  if (!execution.executable) return { ...base, cause: 'executable_absent', ready: false,
    message: "Git is needed before your first build. Orbit uses Git to save the changes your agents make. Git isn't installed on this computer." };
  if (isGitExecutorTimeout(version?.error) || identity.errorCode === 'ETIMEDOUT') return { ...base, cause: 'execution_timeout', ready: false,
    message: GIT_TIMEOUT_MESSAGE };
  if (version?.status !== 0 && version?.ok !== true) return { ...base, cause: 'execution_failed', ready: false,
    message: `Git could not run: ${sanitizeGitFailure(version?.stderr || version?.error?.message || version?.error?.code || `exit ${version?.status}`)}. Repair Git, then check again.` };
  if (identity.error) return { ...base, cause: 'execution_failed', ready: false, message: `Git could not read your identity: ${sanitizeGitFailure(identity.error)}. Repair Git configuration, then check again.` };
  if (!identity.name || !identity.email) return { ...base, cause: 'identity_missing', ready: false,
    message: 'Choose the name and email for your saved changes. These details will be recorded in your Git commits. Saving them here sets the defaults for Git projects on this computer.' };
  return { ...base, cause: 'ready', ready: true, message: 'Git is ready.' };
}

export function gitProbeDirectory(directory) {
  try { if (directory && existsSync(directory) && statSync(directory).isDirectory()) return directory; } catch {}
  return homedir();
}

export async function getGitCapability({ directory, runGit, refresh = true } = {}) {
  if (refresh) refreshGitEnvironment();
  const execution = resolveGitExecution();
  if (!execution.executable) return gitCapabilityFromResults(execution);
  const cwd = gitProbeDirectory(directory);
  const identityScope = directory && cwd === directory ? [] : ['--global'];
  const run = runGit || (await import('./git-executor.js')).runGitInWorker;
  let version;
  try { version = await run(cwd, ['--version'], { env: execution.env, label: 'git-capability' }); }
  catch (error) { return gitCapabilityFromResults(execution, { status: -1, error }); }
  if (version.status !== 0 && version.ok !== true) return gitCapabilityFromResults(execution, version);
  const identity = {};
  for (const [field, key] of [['name', 'user.name'], ['email', 'user.email']]) {
    let result;
    try { result = await run(cwd, ['config', ...identityScope, '--get', key], { env: execution.env, label: 'git-capability-identity' }); }
    catch (error) {
      identity.error = error.message || error.code;
      if (isGitExecutorTimeout(error)) identity.errorCode = error.code;
      break;
    }
    if (result.status !== 0 && result.status !== 1 && result.ok !== true) identity.error = result.stderr || result.error?.message || `exit ${result.status}`;
    identity[field] = String(result.stdout || '').trim();
  }
  return gitCapabilityFromResults(execution, version, identity);
}

export function assertGitCapability(capability) {
  if (capability.ready) return;
  const reason = `git_${capability.cause}`;
  const retryable = capability.cause === 'execution_timeout';
  const headline = capability.cause === 'executable_absent'
    ? `Git isn't installed on this computer. ${capability.install || 'Download Git from git-scm.com/downloads'}, then check again.` : capability.message;
  throw Object.assign(new Error(headline), { code: reason, retryable,
    terminalReason: { state: 'LAUNCH_FAILED', reason, headline, retryable, evidence: capability } });
}
