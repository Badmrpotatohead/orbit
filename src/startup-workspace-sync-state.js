import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defaultOrbitHome } from './startup-git-salvage-notices.js';

export const STARTUP_WORKSPACE_SYNC_STATE_FILENAME = 'startup-workspace-sync-state.json';

export function startupWorkspaceSyncStatePath(orbitHome = defaultOrbitHome()) {
  return join(orbitHome, STARTUP_WORKSPACE_SYNC_STATE_FILENAME);
}

export function readStartupWorkspaceSyncState({ statePath = startupWorkspaceSyncStatePath() } = {}) {
  try {
    if (!existsSync(statePath)) return null;
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    return state && typeof state === 'object' ? state : null;
  } catch {
    return null;
  }
}

export function recordStartupWorkspaceSyncDegradation(degradation, { statePath = startupWorkspaceSyncStatePath() } = {}) {
  const state = {
    schemaVersion: 1,
    state: 'degraded',
    observedAt: new Date().toISOString(),
    ...degradation,
  };
  mkdirSync(dirname(statePath), { recursive: true });
  const temporary = `${statePath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(temporary, statePath);
  return state;
}

export function clearStartupWorkspaceSyncDegradation({ statePath = startupWorkspaceSyncStatePath() } = {}) {
  try { unlinkSync(statePath); return true; } catch { return !existsSync(statePath); }
}

// ── What actually blocked the sync ───────────────────────────────────────────
// `blockingFile` is populated by exactly one family of refusals: the ones that
// inspected `git status` and found a dirty path (dirty-overlap, dirty-restore-failed,
// dirty-preservation-failed and friends). Every other refusal in
// runDevWorkspaceSync() returns BEFORE `git status` is ever run - the
// 'unexpected-branch' refusal at src/dev-workspace-sync.js:106 is two lines above it -
// so `blockingFile` is structurally null for them and can never be anything else.
//
// The old copy read `${blockingFile || 'unknown file'}`, which turned that structural
// null into a claim: it told the user a file was to blame and that Orbit did not know
// which one. Neither half was true. The live case was
//   { reason: 'unexpected-branch',
//     message: "Dev startup expected 'master' but found 'orbit/workspace'.",
//     blockingFile: null, dirtyPaths: [] }
// - Orbit's own source checkout sitting on a dev branch. No file, and nothing unknown.
//
// So the subject of the sentence comes from the refusal itself. `reason` is the stable
// machine label and is what the copy is driven off; `message` is the operator-facing
// sentence the refusal already wrote and is preferred for long-form surfaces.
const STARTUP_WORKSPACE_SYNC_REASON_LABELS = Object.freeze({
  'unexpected-branch': 'unexpected branch',
  'detached-head': 'detached HEAD',
  'fetch-failed': 'fetch failed',
  'status-unreadable': 'checkout status unreadable',
  'tip-unreadable': 'revision unreadable',
  'canonical-tip-unreadable': 'canonical revision unreadable',
  'workspace-relationship-unreadable': 'branch comparison unreadable',
  'canonical-relationship-unreadable': 'canonical comparison unreadable',
  'workspace-canonical-relationship-unreadable': 'branch comparison unreadable',
  'worktree-list-unreadable': 'worktree list unreadable',
  'canonical-checked-out-elsewhere': 'canonical branch checked out elsewhere',
  'workspace-diverged': 'local commits diverged',
  'canonical-diverged': 'canonical branch diverged',
  'workspace-canonical-diverged': 'local commits diverged',
  'dirty-overlap': 'local changes overlap',
  'dirty-overlap-unreadable': 'local-change overlap unprovable',
  'dirty-preservation-failed': 'local changes could not be preserved',
  'dirty-preservation-unverifiable': 'preserved changes unverified',
  'dirty-restore-failed': 'preserved changes not restored',
  'dirty-restore-verification-failed': 'restored changes unverified',
  'state-changed-before-sync': 'checkout changed mid-sync',
  'canonical-changed-before-sync': 'canonical branch changed mid-sync',
  'canonical-fast-forward-failed': 'canonical fast-forward failed',
  'workspace-fast-forward-failed': 'fast-forward failed',
  'post-sync-verification-failed': 'post-sync verification failed',
  'dev-sync-failed': 'sync refused',
});

// The short subject for a badge or a one-line label. Prefers the real blocking file when
// the refusal genuinely had one; otherwise names the refusal. Never invents a file, and
// never says "unknown" for something that is recorded.
export function startupWorkspaceSyncBlockSubject(state) {
  const blockingFile = String(state?.blockingFile || state?.dirtyPaths?.[0] || '').trim();
  if (blockingFile) return blockingFile;
  const reason = String(state?.reason || '').trim();
  if (STARTUP_WORKSPACE_SYNC_REASON_LABELS[reason]) return STARTUP_WORKSPACE_SYNC_REASON_LABELS[reason];
  // An unmapped reason is still a fact we hold. Render it readably rather than
  // discarding it for a placeholder.
  if (reason) return reason.replace(/[-_]+/g, ' ');
  return 'reason not recorded';
}

// The long form for a Needs You card or a tooltip. Uses the refusal's own message when it
// wrote one, because it is more specific than anything this map can reconstruct.
export function describeStartupWorkspaceSyncBlock(state) {
  if (state?.sourceCurrency === true || state?.reason === 'source-currency') return String(state.message);
  const blockingFile = String(state?.blockingFile || state?.dirtyPaths?.[0] || '').trim();
  if (blockingFile) return `local file ${blockingFile} blocks the incoming change`;
  const message = String(state?.message || '').trim();
  if (message) return message;
  return `the pre-launch git sync refused (${startupWorkspaceSyncBlockSubject(state)})`;
}

export function buildStartupWorkspaceSyncWarning(state) {
  if (!state || state.state !== 'degraded') return null;
  const project = String(state.project || 'orbit');
  const blockingFile = state.blockingFile || state.dirtyPaths?.[0] || null;
  return {
    key: `startup-workspace-sync:${project}`,
    policyKey: 'workspace-sync-degradation',
    kind: 'workspace_sync_degradation',
    project,
    title: `${project} started from a stale checkout`,
    reason: `Startup could not synchronize the workspace: ${describeStartupWorkspaceSyncBlock(state)}. Orbit is visibly degraded until the checkout is synchronized and the app restarts.`,
    createdAt: state.observedAt || null,
    conditionId: 'startup-workspace-sync-degraded',
    actions: [
      { type: 'retry-workspace-sync', project, primary: true },
      { type: 'ask-apollo', conditionId: 'startup-workspace-sync-degraded' },
    ],
    // blockingFile stays null when there was no file. The Needs You detail line reads it
    // and used to print "Blocking file: unknown file" off the back of the old default.
    metadata: { ...state, blockingFile, blockSubject: startupWorkspaceSyncBlockSubject(state) },
  };
}
