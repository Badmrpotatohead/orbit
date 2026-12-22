// The missing finish door for opt-in MCP workspaces. It composes the existing
// handle authority and canonical publication funnel, not a second publisher.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isPathInsideWorkspace } from './mcp-working-session.js';
import { publishCanonicalTrackedChange, DEFAULT_CANONICAL_WRITE_PUSH_TIMEOUT_MS } from './canonical-tracked-publication.js';
import { resolvePublicationDestination } from './completion-publication-destination.js';
import { runSerializedPublication } from './repository-publication-queue.js';
import { DEFAULT_GIT_REMOTE_TIMEOUT_MS, redactGitDiagnostic } from './git-publish-state.js';

const COMMIT = /^[a-f0-9]{40,64}$/i;
const forbiddenPath = path => /(^|\/)\.git(?:\/|$)|(^|\/)node_modules(?:\/|$)|(^|\/)\.orbit(?:\/|$)|(^|\/)COMPLETION_LOG(?:\.archive)?\.md$|(^|\/)\.orbit-session-owner\.json$/i.test(path);
const refusal = (reason, detail = null, extra = {}) => ({ ok: false, reason,
  detail: typeof detail === 'string' ? redactGitDiagnostic(detail) : detail, ...extra });

export async function finishMcpWorkingSession({ registry, callerKey, nodeId, projectSlug, project,
  handle, paths, message, expectedHead, mode = 'preview', runGit, log = () => {} }) {
  const attached = registry.attach({ handle, callerKey, projectSlug, nodeId });
  if (!attached.ok) return refusal(attached.code, attached.message);
  const session = attached.record;
  if (!project?.path || !isPathInsideWorkspace(project.path, session.projectRoot)
      || !isPathInsideWorkspace(session.projectRoot, project.path)) return refusal('working_session_project_registration_changed');
  if (!Array.isArray(paths) || !paths.length || typeof message !== 'string' || !message.trim()
      || /[\r\n\0]/.test(message) || !['preview', 'finish'].includes(mode)) return refusal('invalid_finish_request');
  const selected = [...new Set(paths)];
  for (const path of selected) {
    if (typeof path !== 'string' || !path || /[\\\0]/.test(path) || path.startsWith('/')
        || path.split('/').some(part => !part || part === '.' || part === '..') || forbiddenPath(path)
        || !isPathInsideWorkspace(join(session.worktreePath, path), session.worktreePath)) return refusal('invalid_finish_path', String(path));
    try { if (lstatSync(join(session.worktreePath, path)).isDirectory()) return refusal('finish_requires_file_paths', path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; } // tracked deletions are valid
  }
  const git = async (cwd, args, options = {}) => {
    const env = { ...process.env };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key];
    const result = await runGit(cwd, args, { timeout: DEFAULT_GIT_REMOTE_TIMEOUT_MS, ...options,
      env: { ...env, ...options.env, GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0' } });
    return { ...result, ok: result.ok === true || result.status === 0 };
  };
  const read = async (args, options = {}) => git(session.worktreePath, args, options);
  const identity = async () => {
    const [branch, head, baseline] = await Promise.all([
      read(['symbolic-ref', '-q', 'HEAD']), read(['rev-parse', '--verify', 'HEAD']),
      read(['merge-base', '--is-ancestor', session.baselineCommit, 'HEAD']),
    ]);
    if (!branch.ok || branch.stdout.trim() !== `refs/heads/${session.branch}` || !head.ok || !baseline.ok) return null;
    return head.stdout.trim();
  };
  const head = await identity();
  if (!head) return refusal('working_session_git_identity_changed');
  const status = await read(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...selected], { trimOutput: false, retainFullOutput: true });
  if (!status.ok || status.stdoutTruncated) return refusal('session_status_unavailable');
  if (mode === 'preview') return { ok: true, mode, head, paths: selected, hasChanges: Boolean(status.stdout),
    message, instruction: 'After reviewing the selected files, call finish with this head as expected_head. No additional user confirmation is required when integration is already authorized.' };
  if (!COMMIT.test(String(expectedHead || '')) || head !== expectedHead) return refusal('session_head_changed', null, { head });
  const turn = await runSerializedPublication({ repositoryRoot: session.projectRoot, publish: async () => {
    // Recheck after acquiring the existing cross-process publication turn.
    const current = registry.attach({ handle, callerKey, projectSlug, nodeId });
    if (!current.ok) return refusal(current.code, current.message);
    if (await identity() !== expectedHead) return refusal('session_head_changed');
    let implementationCommit = head;
    if (status.stdout) {
      const staged = await read(['add', '--', ...selected]);
      if (!staged.ok) return refusal('session_stage_failed', staged.stderr);
      // --only excludes every unrelated pre-existing staged file.
      const committed = await read(['commit', '--only', '-m', message, '--', ...selected], { timeout: DEFAULT_CANONICAL_WRITE_PUSH_TIMEOUT_MS });
      if (!committed.ok) return refusal('session_commit_failed', committed.stderr || committed.stdout);
      implementationCommit = await identity();
      if (!implementationCommit) return refusal('working_session_git_identity_changed');
    }
    const destination = resolvePublicationDestination(project, { fallbackBranch: session.canonicalRef });
    // Session finish must never publish only to local canonical history.
    // The existing upstream funnel pushes before canonical sync; a local-only
    // policy leaves the implementation safely on its session branch.
    if (!destination.pushRequired) return refusal('session_publication_requires_push',
      'Session work is preserved; configure upstream publication before advancing canonical history.', { implementationCommit });
    const publication = await publishCanonicalTrackedChange({ projectSlug, project, projectRoot: session.projectRoot,
      canonicalRef: destination.localRef, paths: selected, message, runGit: git, log,
      // Already inside this repository's publication turn, do not nest the lock.
      serialize: async work => ({ ok: true, result: await work() }),
      prepareCommit: async ({ base }) => {
        if (!await identity()) return refusal('working_session_git_identity_changed');
        const included = await read(['merge-base', '--is-ancestor', implementationCommit, base]);
        if (included.ok) return { changed: false };
        const dirty = await read(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { trimOutput: false, retainFullOutput: true });
        if (!dirty.ok || dirty.stdoutTruncated) return refusal('session_status_unavailable');
        if (dirty.stdout) return refusal('session_has_uncommitted_changes', 'Selected files were committed; remaining session edits are preserved. Commit them separately or finish from a clean session.', { implementationCommit });
        const conflict = await read(['merge-tree', '--write-tree', '--name-only', 'HEAD', base], { retainFullOutput: true });
        if (!conflict.ok) return refusal('session_merge_conflict', conflict.stdout || conflict.stderr, { implementationCommit });
        // Merge upstream in the owned session, never in the operator checkout.
        // Repository merge/commit hooks and pre-push hooks remain enabled.
        const merged = await read(['merge', '--no-edit', base], { timeout: DEFAULT_CANONICAL_WRITE_PUSH_TIMEOUT_MS });
        if (!merged.ok) return refusal('session_merge_failed', merged.stderr || merged.stdout, { implementationCommit });
        const candidate = await identity();
        const after = await read(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { trimOutput: false, retainFullOutput: true });
        if (!candidate || !after.ok || after.stdout || after.stdoutTruncated) return refusal('session_changed_during_merge', null, { implementationCommit });
        return { changed: true, commit: { ok: true, changed: true, commitHash: candidate, publicationCwd: session.worktreePath } };
      },
    });
    registry.touch(session);
    return { ...publication, implementationCommit, branch: session.branch, working_directory: session.worktreePath,
      completionRegistered: false, verificationAuthority: 'repository-hooks',
      instruction: publication.ok ? 'Changes reached the configured publication target. Preserve original verification/report evidence; use orbit_register_completion for the work ledger. The session remains open.' : 'Work remains on the session branch. Resolve the reported blocker and retry; do not discard the workspace.' };
  } });
  return turn.ok ? turn.result : refusal(turn.reason, null, { retryable: turn.retryable === true });
}
