import { mkdirSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Test fixture repositories live under <checkout>/.orbit/tmp. A fixture whose
// own .git is missing (never created, or removed while the test still runs)
// does not fail: Git walks up from it, finds the checkout itself, and the
// fixture's `git config` / `git commit` land in the real repository. Measured
// 2026-11-26 to 2026-12-04: user.name=Fixture, user.email=fixture@example.invalid,
// core.hooksPath=.git/no-hooks and commit.gpgsign=false ended up in the
// canonical .git/config, so 342 real commits were authored "Fixture" and the
// repository's own hooks were switched off. A Git ceiling at .orbit/tmp stops
// repository discovery there, so a fixture without its own .git fails loudly
// instead of writing into the checkout.
export function fixtureGitCeilings(repoRoot = REPO_ROOT) {
  const tmp = join(repoRoot, '.orbit', 'tmp');
  const ceilings = [tmp];
  try {
    mkdirSync(tmp, { recursive: true });
    const real = realpathSync.native(tmp);
    if (real !== tmp) ceilings.push(real);
  } catch { /* the literal path still applies */ }
  return ceilings;
}

// The agent's Git index and recorder hooks belong to its run checkout, never
// to repositories created by tests. Keep the caller's environment untouched.
export function testFixtureEnvironment(parent = process.env, { repoRoot = REPO_ROOT } = {}) {
  const env = { ...parent };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:INDEX_FILE|DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(key)) delete env[key];
  }
  const existing = String(env.GIT_CEILING_DIRECTORIES || '').split(delimiter).filter(Boolean);
  env.GIT_CEILING_DIRECTORIES = [...new Set([...existing, ...fixtureGitCeilings(repoRoot)])].join(delimiter);
  return env;
}
