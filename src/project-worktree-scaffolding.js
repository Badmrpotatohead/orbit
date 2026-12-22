import { projectRepositoryBoundary } from './project-repository-boundary.js';
import { registerManagedWorktreeLocation } from './managed-worktree-locations.js';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getProjectNativeProfile } from './native-module-profiles.js';
import { DEPENDENCY_MODES } from './worktree-isolation-contracts.js';

export const PROJECT_WORKTREE_SCAFFOLD_VERSION = 1;
// Orbit-created worktree pool/run directories under <project>/.worktrees must
// never show up as untracked in the user's git status — that self-inflicted
// dirt is exactly what makes CONCURRENT_CHANGE_UNATTRIBUTED fire on the very
// isolation feature meant to prevent it.
export const WORKTREE_ROOT_GIT_EXCLUDE_ENTRY = '.worktrees/';

// Isolation is always on for every project; the operator tri-state is retired.
const DEFAULT_ISOLATION_MODE = 'required';

// Native profiles live in src/native-module-profiles.js, which is also what
// postinstall derives its electron-rebuild `--only` list from. Keeping the
// declaration in one file is the whole point: a module this contract requires
// is, by construction, a module the build produces.

function hasDeterministicNpmInstall(projectPath) {
  if (!projectPath) return false;
  const root = resolve(projectPath);
  if (!existsSync(join(root, 'package.json'))) return false;
  return existsSync(join(root, 'package-lock.json'))
    || existsSync(join(root, 'npm-shrinkwrap.json'));
}

function dependencyModeReconciliationReason(previousDependencyMode, nextDependencyMode) {
  if (!DEPENDENCY_MODES.includes(previousDependencyMode)) {
    return `dependencyMode '${previousDependencyMode}' is not declared, so Orbit replaced it with the project default`;
  }
  if (previousDependencyMode === 'none' && nextDependencyMode === 'pool') {
    return 'a deterministic npm lockfile became available';
  }
  if (previousDependencyMode === 'pool' && nextDependencyMode === 'none') {
    return 'a deterministic npm install is no longer available';
  }
  return `the managed scaffold required dependencyMode '${nextDependencyMode}'`;
}

/**
 * Build the safe, automatically maintained worktree contract for a project.
 * Native modules stay declaration-only; scaffolding never infers them from a
 * manifest or installed dependency tree.
 */
export function buildProjectWorktreeScaffold(projectPath, existingWorktree = null, { slug = null } = {}) {
  const usePool = hasDeterministicNpmInstall(projectPath);
  const nativeProfile = getProjectNativeProfile(slug);
  const isolation = DEFAULT_ISOLATION_MODE;
  const existingDependencyMode = DEPENDENCY_MODES.includes(existingWorktree?.dependencyMode)
    ? existingWorktree.dependencyMode
    : null;
  // `none` and `pool` are Orbit's inferred modes and continue to follow the
  // project's deterministic-install capability. Every other declared mode is
  // an explicit operator choice and must survive managed reconciliation.
  const dependencyMode = existingDependencyMode && !['none', 'pool'].includes(existingDependencyMode)
    ? existingDependencyMode
    : usePool ? 'pool' : 'none';
  return {
    isolation,
    dependencyMode,
    nativeRuntime: nativeProfile?.nativeRuntime || 'node',
    nativeModules: nativeProfile
      ? nativeProfile.nativeModules.map((declaration) => ({ ...declaration }))
      : [],
    provision: usePool
      ? { command: 'npm', args: ['ci'], timeoutMs: 900_000 }
      : null,
    prepare: null,
    managedByOrbit: true,
    scaffoldVersion: PROJECT_WORKTREE_SCAFFOLD_VERSION,
    ...(existingWorktree?.canonicalBranch
      ? { canonicalBranch: existingWorktree.canonicalBranch }
      : {}),
    ...(existingWorktree?.workspaceBranch
      ? { workspaceBranch: existingWorktree.workspaceBranch }
      : {}),
  };
}

/**
 * Reconcile only Orbit-managed contracts. Explicit operator configurations,
 * including the disabled escape hatch and native-module declarations, remain
 * untouched. Newly registered projects opt in through canonical registration.
 */
export function reconcileProjectWorktreeScaffold(project, {
  scaffoldWhenMissing = false,
  slug = null,
  log = console.warn,
} = {}) {
  if (!project || typeof project !== 'object' || Array.isArray(project)) return false;
  if (!project.settings || typeof project.settings !== 'object' || Array.isArray(project.settings)) {
    if (!scaffoldWhenMissing) return false;
    project.settings = {};
  }

  // Explicit provisioning binds the durable registration identity before constructors run.
  // No repository yet is valid during onboarding; Git setup provisions it later.
  if (project.id && project.path && existsSync(project.path) && projectRepositoryBoundary(project.path)) {
    registerManagedWorktreeLocation(project.path, { projectId: project.id });
  }

  const current = project.settings.worktree;
  if (current !== undefined && current?.managedByOrbit !== true) return false;
  if (current === undefined && !scaffoldWhenMissing) return false;

  const next = buildProjectWorktreeScaffold(project.path, current, { slug });
  if (isDeepStrictEqual(current, next)) return false;
  const previousDependencyMode = current?.dependencyMode ?? null;
  if (previousDependencyMode != null && previousDependencyMode !== next.dependencyMode) {
    const reason = dependencyModeReconciliationReason(previousDependencyMode, next.dependencyMode);
    project.settings.worktreeReconciliation = {
      status: 'dependency-mode-changed',
      previousDependencyMode,
      nextDependencyMode: next.dependencyMode,
      reason,
    };
    try {
      log(`[worktree-scaffold] ${slug || project.slug || project.path || 'unknown-project'}: dependencyMode ${previousDependencyMode} -> ${next.dependencyMode}; reason=${reason}`);
    } catch { /* persisted project evidence remains authoritative */ }
  }
  project.settings.worktree = next;
  return true;
}
