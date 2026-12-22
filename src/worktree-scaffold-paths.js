import { managedProjectRuleFiles } from './project-rule-file-contract.js';
import { ORBIT_POOL_OWNER_WRITTEN_PATHS } from './pool-owner-file-contract.js';
import { ORBIT_RUN_OWNER_WRITTEN_PATHS } from './run-owner-file-contract.js';

function normalizedRootPath(path) {
  return String(path || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

// Harness state is not agent work. CodeWhale still writes its subagent lock and
// transcript state beneath the cwd, while its configured home is routed below
// Orbit's own .orbit tree. OpenCode, Codex, AGY and Claude Code do not write an
// equivalent untracked state tree in the project: Orbit routes the first two,
// AGY uses the user home, and Claude's .claude files are tracked project config.
export const ORBIT_HARNESS_STATE_PATHS = Object.freeze([
  '.codewhale',
  '.orbit/codewhale-home',
]);

// This is derived from the declarations consumed by the actual scaffold
// writers. Adding a project rule file or owner marker to its writer declaration
// therefore changes dirtiness classification without another exclusion edit.
export function buildOrbitWorktreeScaffoldPaths({
  projectRuleFiles = managedProjectRuleFiles(),
  poolOwnerFiles = ORBIT_POOL_OWNER_WRITTEN_PATHS,
  runOwnerFiles = ORBIT_RUN_OWNER_WRITTEN_PATHS,
  harnessStatePaths = ORBIT_HARNESS_STATE_PATHS,
} = {}) {
  return [...new Set([
    ...projectRuleFiles,
    ...poolOwnerFiles,
    ...runOwnerFiles,
    ...harnessStatePaths,
  ].map(normalizedRootPath).filter(Boolean))].sort();
}

export const ORBIT_WORKTREE_SCAFFOLD_PATHS = Object.freeze(buildOrbitWorktreeScaffoldPaths());
const ORBIT_WORKTREE_SCAFFOLD_PATH_SET = new Set(ORBIT_WORKTREE_SCAFFOLD_PATHS);

export function isOrbitWorktreeScaffoldPath(path) {
  const normalized = normalizedRootPath(path);
  if (!normalized) return false;
  for (const root of ORBIT_WORKTREE_SCAFFOLD_PATH_SET) {
    if (normalized === root || normalized.startsWith(`${root}/`)) return true;
  }
  return false;
}
