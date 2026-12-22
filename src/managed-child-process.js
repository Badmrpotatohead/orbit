// ES module facade for the CommonJS authority, also usable by generated run
// hooks whose standalone Node entrypoints cannot load ES modules on Node 18.
import policy from './managed-child-process.cjs';

export const {
  VISIBLE_WINDOW_CONTRACTS,
  visibleWindowOptions,
  headlessWindowsOptions,
  installManagedChildProcessPolicy,
  armTestProcessGuard,
  spawn,
  spawnSync,
  exec,
  execSync,
  execFile,
  execFileSync,
  fork,
} = policy;
