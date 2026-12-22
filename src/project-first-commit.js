import { defaultRunGitAsync } from './worktree-run-isolation.js';
import { assertGitCapability, getGitCapability } from './git-capability.js';

export const PROJECT_HAS_NO_COMMITS_MESSAGE = "This project's folder has no commits yet, so there's nothing for an agent to branch from. Make a first commit, or let Orbit create an empty starting commit.";

export function projectBranchError(reason, message, evidence = {}) {
  return Object.assign(new Error(message), {
    code: reason,
    retryable: false,
    terminalReason: { state: 'LAUNCH_FAILED', reason, headline: message, retryable: false, evidence },
  });
}

// Only called after a canonical commit lookup fails. Both launch paths drive
// these same probes, leaving successful launch lookups unchanged.
export function* diagnoseMissingCanonicalCommit(canonicalRef) {
  const head = yield ['symbolic-ref', '-q', 'HEAD'];
  const commits = yield ['rev-list', '--all', '--max-count=1'];
  const branches = yield ['for-each-ref', '--format=%(refname:short)', 'refs/heads'];
  if (!commits.ok || !branches.ok) throw new Error('Orbit could not inspect this project’s Git history. Check that its repository is readable.');
  if (head.ok && !String(commits.stdout || '').trim()) {
    throw projectBranchError('project_has_no_commits', PROJECT_HAS_NO_COMMITS_MESSAGE, { canonicalRef, branch: head.stdout });
  }
  const availableBranches = String(branches.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const branch = canonicalRef.replace(/^refs\/heads\//, '');
  if (!availableBranches.includes(branch)) {
    throw projectBranchError('project_branch_missing', `The project’s launch branch "${branch}" does not exist. Available branches: ${availableBranches.join(', ') || 'none'}. Choose an existing launch branch in project settings.`, { canonicalRef, availableBranches });
  }
  throw new Error(`Orbit could not read the commit on branch "${branch}". Check the project’s Git repository.`);
}

// Explicit action only. Concurrent clicks share one operation; Git still owns
// its index/ref locks. No retry or background creation is scheduled.
const pending = new Map();
export async function getProjectFirstCommitEligibility(projectRoot) {
  const capability = await getGitCapability({ directory: projectRoot });
  if (!capability.ready) {
    try { assertGitCapability(capability); }
    catch (error) { return { eligible: false, capability, terminalReason: error.terminalReason }; }
  }
  const head = await defaultRunGitAsync(projectRoot, ['symbolic-ref', '-q', 'HEAD']);
  const commits = await defaultRunGitAsync(projectRoot, ['rev-list', '--all', '--max-count=1']);
  return { eligible: head.ok && commits.ok && !commits.stdout.trim(), capability,
    launchReady: head.ok && commits.ok && Boolean(commits.stdout.trim()),
    message: !head.ok || !commits.ok ? 'Orbit could not inspect this project’s Git history. Check that its repository is readable.'
      : commits.stdout.trim() ? 'This project already has commits.' : PROJECT_HAS_NO_COMMITS_MESSAGE };
}
export function createProjectFirstCommit(projectRoot, { runGit = defaultRunGitAsync } = {}) {
  if (pending.has(projectRoot)) return pending.get(projectRoot);
  const operation = (async () => {
    if (runGit === defaultRunGitAsync) assertGitCapability(await getGitCapability({ directory: projectRoot }));
    const head = await runGit(projectRoot, ['symbolic-ref', '-q', 'HEAD']);
    if (!head.ok) throw new Error('Check out a branch before creating the first commit.');
    const commits = await runGit(projectRoot, ['rev-list', '--all', '--max-count=1']);
    if (!commits.ok) throw new Error('Orbit could not inspect this project’s Git history.');
    if (commits.stdout.trim()) return { created: false, message: 'This project already has commits.' };
    const configuredIdentity = {};
    for (const key of ['user.name', 'user.email']) {
      const identity = await runGit(projectRoot, ['config', '--get', key]);
      if (!identity.ok || !identity.stdout.trim()) {
        throw new Error(`Git ${key} is not configured. Set ${key} in Git, then click Create first commit again.`);
      }
      configuredIdentity[key] = identity.stdout.trim();
    }
    // --only with no paths leaves the user's staged files out of this empty
    // starting commit and preserves their index and working tree.
    const result = await runGit(projectRoot, ['commit', '--allow-empty', '--only', '-m', 'Initial commit'], { env: {
      GIT_AUTHOR_NAME: configuredIdentity['user.name'], GIT_COMMITTER_NAME: configuredIdentity['user.name'],
      GIT_AUTHOR_EMAIL: configuredIdentity['user.email'], GIT_COMMITTER_EMAIL: configuredIdentity['user.email'],
    } });
    if (!result.ok) throw new Error(`Git could not create the first commit: ${result.stderr || result.stdout}`);
    return { created: true, message: 'First commit created. The prompt can now be launched.' };
  })();
  pending.set(projectRoot, operation);
  operation.finally(() => pending.delete(projectRoot)).catch(() => {});
  return operation;
}
