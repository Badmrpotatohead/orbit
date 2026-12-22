// ── Built-bundle freshness contract (#4998) ─────────────────────────────────
// Some projects commit a BUILT, SERVED bundle into the repo alongside its
// source — e.g. `orbit-mobile/dist/` (a Vite/tsc PWA build) is git-tracked and is
// exactly what Vercel serves to the phone. A completion that changes the source
// (`orbit-mobile/src/`) WITHOUT rebuilding and committing the bundle
// (`orbit-mobile/dist/`) leaves the served artifact stale: the change is in git,
// but the deployed PWA never gets it. Prompts #4739 / #4857 / #4992 each did
// exactly this and "shipped" a stale bundle for hours/days.
//
// This module is the single source of truth for detecting that condition from a
// run's ACTUAL changed files, so finalization can withhold SHIPPED and surface a
// distinct NEEDS_REBUILD state instead of silently shipping a stale bundle.
//
// It is deliberately project-agnostic. Build pairs come from project config
// (`projectMeta.buildBundles` / `projectMeta.servers[].build`) merged with a
// built-in default set, so any project with a comparable src→served-dist split
// opts in the same way — Orbit is not assumed to be the only one.

export const NEEDS_REBUILD_FLAG = 'needs_rebuild';

// Built-in defaults so the known Orbit PWA is covered even though its config
// `servers` array is empty and orbit-mobile is a sibling app, not a config field.
// A default pair is inert for any project whose diffs never touch `srcDir`.
export const DEFAULT_BUILT_BUNDLE_PAIRS = Object.freeze([
  Object.freeze({
    label: 'orbit-mobile PWA',
    srcDir: 'orbit-mobile/src',
    distDir: 'orbit-mobile/dist',
    buildDir: 'orbit-mobile',
    buildCommand: 'npm run build',
  }),
]);

function normalizeRepoPath(file) {
  return String(file || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/^\/+/, '');
}

function normalizeDir(dir) {
  return normalizeRepoPath(dir).replace(/\/+$/, '');
}

// True when `file` lives at or under directory `dir`. Exact-dir match is included
// so a pathological commit of the bare directory entry still counts.
function isUnderDir(file, dir) {
  const f = normalizeRepoPath(file);
  const d = normalizeDir(dir);
  if (!f || !d) return false;
  return f === d || f.startsWith(`${d}/`);
}

function coercePair(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const srcDir = normalizeDir(raw.srcDir ?? raw.src ?? raw.source ?? raw.sourceDir ?? '');
  const distDir = normalizeDir(raw.distDir ?? raw.dist ?? raw.bundle ?? raw.bundleDir ?? raw.outDir ?? '');
  if (!srcDir || !distDir) return null;
  const buildDir = normalizeDir(raw.buildDir ?? raw.dir ?? raw.cwd ?? '') || null;
  const buildCommand = String(raw.buildCommand ?? raw.build ?? raw.command ?? 'npm run build').trim() || 'npm run build';
  const label = String(raw.label ?? raw.name ?? buildDir ?? srcDir).trim() || srcDir;
  return { label, srcDir, distDir, buildDir, buildCommand };
}

function pairsFromServers(projectMeta) {
  const servers = projectMeta && Array.isArray(projectMeta.servers) ? projectMeta.servers : [];
  const out = [];
  for (const server of servers) {
    if (!server || typeof server !== 'object') continue;
    // A server entry opts in by carrying a `build` block (or top-level srcDir/distDir)
    // that names the source and served-bundle directories.
    const candidate = server.build && typeof server.build === 'object'
      ? { buildCommand: server.buildCommand, buildDir: server.buildDir ?? server.dir ?? server.cwd, label: server.label ?? server.name, ...server.build }
      : server;
    const pair = coercePair(candidate);
    if (pair) out.push(pair);
  }
  return out;
}

/**
 * Resolve the effective built-bundle pairs for a project: explicit config pairs
 * (from `projectMeta.buildBundles` and `projectMeta.servers[].build`) merged with
 * the built-in defaults, de-duplicated by srcDir+distDir. Pure.
 *
 * @param {object|null} projectMeta
 * @returns {Array<{label:string, srcDir:string, distDir:string, buildDir:(string|null), buildCommand:string}>}
 */
export function resolveBuiltBundlePairs(projectMeta) {
  const configured = [];
  const declared = projectMeta && Array.isArray(projectMeta.buildBundles) ? projectMeta.buildBundles : [];
  for (const raw of declared) {
    const pair = coercePair(raw);
    if (pair) configured.push(pair);
  }
  configured.push(...pairsFromServers(projectMeta));

  const seen = new Set();
  const merged = [];
  for (const pair of [...configured, ...DEFAULT_BUILT_BUNDLE_PAIRS]) {
    const key = `${pair.srcDir}\0${pair.distDir}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(pair);
  }
  return merged;
}

/**
 * Detect a stale built bundle from a run's changed files. A pair is stale when at
 * least one changed file is under its `srcDir` and NONE is under its `distDir`.
 * Pure and side-effect free — the caller supplies the ground-truth changed files
 * (the attributed commits' actual `git diff-tree`, never the agent's self-report).
 *
 * @param {object} opts
 * @param {string[]} [opts.changedFiles]  the run's actual changed files
 * @param {object|null} [opts.projectMeta]  used to resolve pairs when `pairs` omitted
 * @param {Array|null} [opts.pairs]  explicit pairs (overrides projectMeta resolution)
 * @returns {{ stale:boolean, bundles:Array<{label,srcDir,distDir,buildDir,buildCommand,srcFiles:string[]}> }}
 */
export function detectStaleBuiltBundle({ changedFiles = [], projectMeta = null, pairs = null } = {}) {
  const bundles = [];
  for (const entry of bundlePairsTouchedBySource({ changedFiles, projectMeta, pairs })) {
    if (entry.distTouched) continue;
    const pair = { ...entry };
    delete pair.distTouched;
    bundles.push(pair);
  }
  return { stale: bundles.length > 0, bundles };
}

/** Stable key for a pair, so identity evidence and detection cannot drift apart. */
export function bundlePairKey(pair) {
  return `${normalizeDir(pair?.srcDir)} ${normalizeDir(pair?.distDir)}`;
}

/**
 * The bundle pairs a run's changed files actually touch on the SOURCE side, each
 * annotated with whether the run also touched the served bundle. Pure. A pair the
 * run never touched is absent, which is what keeps a desktop-only change from
 * ever asking for a mobile build.
 *
 * @param {{ changedFiles?:string[], projectMeta?:object|null, pairs?:Array|null }} opts
 * @returns {Array<{label,srcDir,distDir,buildDir,buildCommand,srcFiles:string[],distTouched:boolean}>}
 */
export function bundlePairsTouchedBySource({ changedFiles = [], projectMeta = null, pairs = null } = {}) {
  const files = (Array.isArray(changedFiles) ? changedFiles : [])
    .map(normalizeRepoPath)
    .filter(Boolean);
  if (!files.length) return [];
  const effectivePairs = Array.isArray(pairs) ? pairs : resolveBuiltBundlePairs(projectMeta);
  const touched = [];
  for (const pair of effectivePairs) {
    const srcFiles = files.filter((file) => isUnderDir(file, pair.srcDir));
    if (!srcFiles.length) continue;
    touched.push({
      ...pair,
      srcFiles: srcFiles.slice(0, 20),
      distTouched: files.some((file) => isUnderDir(file, pair.distDir)),
    });
  }
  return touched;
}

/**
 * #7173 — the freshness verdict that supersedes "did the run also touch dist?".
 *
 * The old question could only ever catch a run that forgot the build. It could
 * not catch a run that committed a dist built from source it then kept editing,
 * and it said nothing at all about a source change that arrived by settlement
 * with no dist in its own diff. Content identity answers all three: the served
 * bundle either records the fingerprint of the source it was compiled from, or
 * it cannot be trusted.
 *
 * Identity is authoritative when available. The changed-file heuristic survives
 * only as the fallback for `unknown` (git unreadable, source gone), so a git
 * hiccup degrades to the previous behaviour instead of to silence.
 *
 * @param {object} opts
 * @param {string[]} [opts.changedFiles]
 * @param {object|null} [opts.projectMeta]
 * @param {Array|null} [opts.pairs]
 * @param {Map<string,object>|object|null} [opts.identities] pair key → classification
 * @returns {{ stale:boolean, bundles:Array, verifiedFresh:Array, identityChecked:boolean }}
 */
export function combineBundleFreshness({ changedFiles = [], projectMeta = null, pairs = null, identities = null } = {}) {
  const touched = bundlePairsTouchedBySource({ changedFiles, projectMeta, pairs });
  const lookup = identities instanceof Map
    ? (key) => identities.get(key)
    : (key) => (identities && typeof identities === 'object' ? identities[key] : undefined);
  const bundles = [];
  const verifiedFresh = [];
  let identityChecked = false;
  for (const entry of touched) {
    const distTouched = entry.distTouched;
    const pair = { ...entry };
    delete pair.distTouched;
    const identity = lookup(bundlePairKey(entry)) || null;
    const status = identity?.status || null;
    if (status === 'fresh') {
      identityChecked = true;
      verifiedFresh.push({ ...pair, identity });
      continue;
    }
    if (status === 'stale') {
      identityChecked = true;
      bundles.push({ ...pair, identity, freshnessReason: identity.reason || 'bundle-built-from-older-source' });
      continue;
    }
    // No identity evidence: fall back to the pre-#7173 signal.
    if (distTouched) continue;
    bundles.push({ ...pair, identity, freshnessReason: identity?.reason || 'bundle-not-rebuilt-in-this-run' });
  }
  return { stale: bundles.length > 0, bundles, verifiedFresh, identityChecked };
}

/**
 * One-line, plain-English summary of a stale-bundle detection, for terminal
 * headlines and completion notes.
 * @param {Array<{buildDir,buildCommand,label,srcDir}>} bundles
 * @returns {string}
 */
export function describeStaleBundles(bundles = []) {
  const list = Array.isArray(bundles) ? bundles : [];
  if (!list.length) return 'Built bundle not rebuilt';
  const first = list[0];
  const where = first.buildDir || first.label || first.srcDir;
  const cmd = first.buildCommand || 'npm run build';
  const more = list.length > 1 ? ` (+${list.length - 1} more bundle${list.length - 1 === 1 ? '' : 's'})` : '';
  const cause = first.freshnessReason === 'bundle-built-from-older-source'
    ? 'The served bundle was built from older source'
    : first.freshnessReason === 'bundle-manifest-missing'
      ? 'The served bundle carries no build identity'
      : first.freshnessReason === 'bundle-predates-source-identity'
        ? 'The served bundle predates build identity and cannot be proven current'
        : 'Source changed but the served bundle was not rebuilt';
  return `${cause} — run \`${cmd}\` in ${where}/ and commit ${first.distDir}${more}`;
}

/**
 * The one concrete recovery action for a stale bundle, in the exact form an
 * operator or a follow-up prompt can run. Used by NEEDS_REBUILD rows, by the
 * rebuild reconciler, and by the phone's Settings copy so all three name the
 * same command.
 */
export function bundleRecoveryAction(bundle) {
  const buildDir = bundle?.buildDir || bundle?.label || bundle?.srcDir || 'the app directory';
  const buildCommand = bundle?.buildCommand || 'npm run build';
  const distDir = bundle?.distDir || 'the served bundle';
  return {
    buildDir,
    buildCommand,
    distDir,
    command: `cd ${buildDir} && ${buildCommand}`,
    instruction: `Run \`${buildCommand}\` in ${buildDir}/ and commit ${distDir}.`,
  };
}
