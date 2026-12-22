/**
 * The ONE declaration of the native modules a project's worktree contract
 * requires — and therefore the one list the build has to produce.
 *
 * Exactly two consumers read this file, and neither keeps a copy:
 *   - src/project-worktree-scaffolding.js turns it into the worktree contract
 *     that native verification enforces inside a provisioned pool slot.
 *   - scripts/rebuild-declared-native-modules.mjs is package.json's postinstall
 *     and rebuilds precisely what is declared here.
 *
 * These used to be two hand-maintained lists, and they drifted: the contract
 * declared better-sqlite3, node-pty and keytar while postinstall rebuilt only
 * `-o better-sqlite3,keytar`. node-pty was required but never built, so no
 * freshly provisioned orbit pool slot could produce
 * node_modules/node-pty/build/Release/spawn-helper, native verification could
 * never pass, and orbit — the only project carrying a native profile — could
 * not provision a worktree under isolation:'required' at all. Adding node-pty
 * to the hardcoded `-o` list would have fixed that symptom and left the trap
 * armed for the next declared module. Deriving the build set from the
 * declaration is what makes the drift unrepresentable: declare a module here
 * and the build already covers it, because there is no second list to forget.
 */

export const ORBIT_PROJECT_SLUG = 'orbit';

/** Verifier kinds scripts/verify-worktree-native-runtime.cjs knows how to run. */
const KNOWN_VERIFIERS = Object.freeze(['better-sqlite3', 'node-pty', 'keytar', 'require']);

export const PROJECT_NATIVE_PROFILES = Object.freeze({
  [ORBIT_PROJECT_SLUG]: Object.freeze({
    nativeRuntime: 'electron',
    nativeModules: Object.freeze([
      Object.freeze({ name: 'better-sqlite3', verifier: 'better-sqlite3' }),
      Object.freeze({ name: 'node-pty', verifier: 'node-pty' }),
      Object.freeze({ name: 'keytar', verifier: 'keytar' }),
    ]),
  }),
});

// Definition-time validation. A malformed or duplicated declaration must fail
// where it is written, not on a machine that is already mid-dispatch trying to
// provision a slot from it.
for (const [slug, profile] of Object.entries(PROJECT_NATIVE_PROFILES)) {
  const seen = new Set();
  for (const declaration of profile.nativeModules) {
    const name = String(declaration?.name || '').trim();
    const verifier = String(declaration?.verifier || '').trim();
    if (!name) throw new Error(`PROJECT_NATIVE_PROFILES.${slug} has a native module declaration with no name`);
    if (!KNOWN_VERIFIERS.includes(verifier)) {
      throw new Error(`PROJECT_NATIVE_PROFILES.${slug} declares '${name}' with unknown verifier '${verifier || '(missing)'}'`);
    }
    if (seen.has(name)) throw new Error(`PROJECT_NATIVE_PROFILES.${slug} declares '${name}' more than once`);
    seen.add(name);
  }
}

/** The native profile for a project slug, or null when it declares none. */
export function getProjectNativeProfile(slug) {
  return PROJECT_NATIVE_PROFILES[String(slug || '').toLowerCase()] || null;
}

/**
 * The module names a project's build must produce — the authoritative input to
 * postinstall's rebuild. Order follows the declaration so the derived
 * electron-rebuild `--only` list is stable and diffable.
 */
export function declaredNativeModuleNames(slug) {
  const profile = getProjectNativeProfile(slug);
  return profile ? profile.nativeModules.map(declaration => declaration.name) : [];
}
