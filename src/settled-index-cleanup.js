import { runGitInWorker } from './git-executor.js';

function stagedPathsFromNul(stdout = '') {
  return String(stdout || '').split('\0').filter(Boolean);
}

function configuredWorkspaceBranch(projectConfig = null) {
  return String(
    projectConfig?.settings?.worktree?.workspaceBranch
      || projectConfig?.worktree?.workspaceBranch
      || '',
  ).trim().replace(/^refs\/heads\//, '');
}

/**
 * A terminal legacy shared-tree run must never leave shared-index state behind.
 * Configured workspace indexes are operator-owned and are only inspected with
 * optional locks disabled. For legacy roots, unstaging is deliberately the only
 * cleanup operation: it preserves every worktree byte.
 */
export async function cleanSettledGitIndex({
  projectRoot,
  projectConfig = null,
  runGit = runGitInWorker,
  log = () => {},
} = {}) {
  if (!projectRoot) return { ok: true, skipped: true, paths: [] };

  const invoke = (args) => runGit(projectRoot, args, {
    timeout: 15_000,
    label: 'settled-index-cleanup',
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  const staged = await invoke(['diff', '--cached', '--name-only', '-z']);
  if (staged.status !== 0) {
    const detail = String(staged.stderr || staged.stdout || `exit ${staged.status}`).trim();
    log(`[settled-index] VIOLATION: could not inspect index after settlement — ${detail}`);
    return { ok: false, reason: 'inspect-failed', detail, paths: [] };
  }

  const paths = stagedPathsFromNul(staged.stdout);
  const workspaceBranch = configuredWorkspaceBranch(projectConfig);
  if (workspaceBranch) {
    log(`[settled-index] preserved operator-owned configured workspace index on ${workspaceBranch}${paths.length ? ` (${paths.length} staged path(s))` : ''}`);
    return {
      ok: true,
      skipped: true,
      preserved: true,
      reason: 'configured-workspace-operator-owned',
      workspaceBranch,
      paths,
    };
  }
  if (paths.length) {
    const unstage = await invoke(['restore', '--staged', '--', ...paths]);
    if (unstage.status !== 0) {
      const detail = String(unstage.stderr || unstage.stdout || `exit ${unstage.status}`).trim();
      log(`[settled-index] VIOLATION: ${paths.length} staged path(s) survived settlement and could not be unstaged — ${paths.join(', ')}; ${detail}`);
      return { ok: false, reason: 'unstage-failed', detail, paths };
    }
    log(`[settled-index] unstaged ${paths.length} leftover path(s) after settlement, preserving worktree bytes: ${paths.join(', ')}`);
  }

  const assertion = await invoke(['diff', '--cached', '--quiet']);
  if (assertion.status === 0) return { ok: true, paths, cleaned: paths.length > 0 };
  const detail = String(assertion.stderr || assertion.stdout || `exit ${assertion.status}`).trim();
  log(`[settled-index] VIOLATION: index remains staged after settlement${paths.length ? ` (initial paths: ${paths.join(', ')})` : ''} — ${detail}`);
  return { ok: false, reason: 'index-not-clean', detail, paths };
}
