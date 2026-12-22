import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Orbit's own desktop release needs an Electron runtime plus the native modules
// its main process loads. Nothing about that contract belongs to an unrelated
// project, so every element of it is derived from the target project's own
// manifest and the selected release target instead of being assumed.
export const ORBIT_NATIVE_BOOTSTRAP_MODULES = Object.freeze(['better-sqlite3', 'keytar', 'node-pty']);
export const ORBIT_INSTALL_SCRIPT_PACKAGES = Object.freeze(['esbuild', 'protobufjs', 'sharp']);

// Artifact kinds a mobile toolchain produces. These never run Electron, even
// when the surrounding repository happens to declare it for another target.
export const MOBILE_TARGET_KINDS = Object.freeze(['aab', 'apk', 'ipa']);
// Artifact kinds an Electron desktop packager can produce.
export const DESKTOP_TARGET_KINDS = Object.freeze(['exe', 'installer', 'dmg', 'zip', 'package', 'msi', 'nsis', 'deb', 'appimage']);

const MOBILE_KIND_SET = new Set(MOBILE_TARGET_KINDS);
const DESKTOP_KIND_SET = new Set(DESKTOP_TARGET_KINDS);

function normalizedKind(targetConfig) {
  return String(targetConfig?.kind || '').trim().toLowerCase();
}

/**
 * Read a project manifest without ever throwing. A missing or unreadable
 * package.json is reported as such so the caller can name the real problem
 * rather than failing later inside an unrelated install step.
 */
export function readProjectManifest(worktreePath) {
  const manifestPath = join(String(worktreePath || ''), 'package.json');
  if (!existsSync(manifestPath)) {
    return { manifestPath, present: false, manifest: null, error: 'package.json is missing.' };
  }
  try {
    return { manifestPath, present: true, manifest: JSON.parse(readFileSync(manifestPath, 'utf8')), error: null };
  } catch (error) {
    return { manifestPath, present: true, manifest: null, error: `package.json could not be parsed: ${error?.message || error}` };
  }
}

/**
 * Every dependency name the project declares, across the four manifest fields
 * npm installs from. Declaration is the only evidence Orbit accepts that a
 * package belongs to this project.
 */
export function declaredDependencyNames(manifest) {
  const names = new Set();
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const section = manifest?.[field];
    if (!section || typeof section !== 'object') continue;
    for (const name of Object.keys(section)) names.add(name);
  }
  return names;
}

/**
 * The dependency names that must be present after an install. Optional and peer
 * declarations are excluded: a platform-specific optional package is allowed to
 * be absent, and treating that as a failure would break honest builds.
 */
export function requiredDependencyNames(manifest) {
  const names = new Set();
  for (const field of ['dependencies', 'devDependencies']) {
    const section = manifest?.[field];
    if (!section || typeof section !== 'object') continue;
    for (const name of Object.keys(section)) names.add(name);
  }
  return names;
}

export function projectDeclaresElectron(manifest) {
  return declaredDependencyNames(manifest).has('electron');
}

export function targetKindIsMobile(targetConfig) {
  return MOBILE_KIND_SET.has(normalizedKind(targetConfig));
}

export function targetKindCanRunElectron(targetConfig) {
  const kind = normalizedKind(targetConfig);
  if (!kind) return false;
  if (MOBILE_KIND_SET.has(kind)) return false;
  return DESKTOP_KIND_SET.has(kind);
}

/**
 * Derive the dependency preparation a detached release build should perform.
 *
 * mode 'orbit-native-bootstrap' means the project genuinely declares Electron
 * and the selected target is a desktop artifact, so Orbit hydrates Electron and
 * verifies the native modules that project actually declares.
 *
 * mode 'project-dependencies' means the release installs exactly what the
 * project declares and then runs the project's configured typed build command.
 * No Electron hydration and no Orbit-specific native-module contract apply.
 */
export function resolveReleaseDependencyPlan({
  worktreePath,
  project = '',
  targetId = '',
  targetConfig = null,
} = {}) {
  const kind = normalizedKind(targetConfig);
  const { manifestPath, present, manifest, error: manifestError } = readProjectManifest(worktreePath);
  const declared = declaredDependencyNames(manifest);
  const electronDeclared = declared.has('electron');
  const targetSupportsElectron = targetKindCanRunElectron(targetConfig);
  const mobileTarget = MOBILE_KIND_SET.has(kind);
  const requiresElectron = electronDeclared && targetSupportsElectron;
  const lockfilePath = join(String(worktreePath || ''), 'package-lock.json');
  const lockfilePresent = existsSync(lockfilePath);

  const reason = requiresElectron
    ? `${project || 'This project'} declares electron and target ${targetId || kind || 'unknown'} builds a desktop artifact.`
    : mobileTarget
      ? `Target ${targetId || kind} builds a mobile artifact, which never uses Electron.`
      : electronDeclared
        ? `${project || 'This project'} declares electron, but target ${targetId || kind || 'unknown'} does not build a desktop artifact.`
        : `${project || 'This project'} does not declare electron.`;

  return {
    project: String(project || ''),
    targetId: String(targetId || ''),
    targetKind: kind || null,
    mode: requiresElectron ? 'orbit-native-bootstrap' : 'project-dependencies',
    manifestPath,
    manifestPresent: present,
    manifestError: manifestError,
    lockfilePath,
    lockfilePresent,
    electronDeclared,
    targetSupportsElectron,
    mobileTarget,
    requiresElectron,
    // Only modules this project declares are ever demanded. An unrelated mobile
    // project inherits none of Orbit's native-module contract.
    requiredNativeModules: ORBIT_NATIVE_BOOTSTRAP_MODULES.filter(name => declared.has(name)),
    installScriptPackages: ORBIT_INSTALL_SCRIPT_PACKAGES.filter(name => declared.has(name)),
    declaredDependencyCount: declared.size,
    reason,
  };
}

/**
 * The npm invocation a plan implies. Orbit's own bootstrap installs with
 * scripts disabled and hydrates them itself under verification; a project
 * release installs exactly what the project declares, scripts included, because
 * the project's own postinstall steps are part of its declared dependencies.
 */
export function planDependencyInstallArgs(plan) {
  return plan?.mode === 'orbit-native-bootstrap' ? ['ci', '--ignore-scripts'] : ['ci'];
}

/**
 * A one-line, operator-readable description of what preparation will run.
 * Written to the build log before any install starts, so a failure afterwards
 * can be attributed to a decision the operator can see.
 */
export function describeReleaseDependencyPlan(plan) {
  if (!plan) return 'Dependency preparation plan is unavailable.';
  const install = `npm ${planDependencyInstallArgs(plan).join(' ')}`;
  if (plan.mode === 'orbit-native-bootstrap') {
    const modules = plan.requiredNativeModules.length ? plan.requiredNativeModules.join(', ') : 'no declared native modules';
    return `Dependency plan: Electron hydration and native verification (${modules}) via ${install}. ${plan.reason}`;
  }
  return `Dependency plan: project-declared dependencies only via ${install}; Electron setup skipped. ${plan.reason}`;
}

/**
 * Structured, operator-safe failure text. A dependency failure must name the
 * package, target, source revision, and stage that failed instead of collapsing
 * into a generic "could not start the build".
 */
export function describeDependencyFailure({
  plan = null,
  stage = '',
  packageName = '',
  project = '',
  targetId = '',
  sourceCommit = '',
  detail = '',
} = {}) {
  const parts = [];
  parts.push(`Release dependency preparation failed at stage ${String(stage || 'unknown').trim() || 'unknown'}`);
  if (packageName) parts.push(`for package ${packageName}`);
  const identity = [
    project || plan?.project ? `project ${project || plan.project}` : '',
    targetId || plan?.targetId ? `target ${targetId || plan.targetId}` : '',
    sourceCommit ? `source ${String(sourceCommit).slice(0, 12)}` : '',
    plan?.mode ? `mode ${plan.mode}` : '',
  ].filter(Boolean).join(', ');
  const head = identity ? `${parts.join(' ')} (${identity}).` : `${parts.join(' ')}.`;
  const tail = String(detail || '').trim();
  return tail ? `${head} ${tail}` : head;
}

/**
 * Build the identity a release must show and persist before it launches: the
 * exact commit it will build and the version that commit actually declares.
 * A requested version that no source revision carries is rejected here rather
 * than being printed on an artifact.
 */
export function resolveReleaseSourceIdentity({
  worktreePath,
  sourceRef = '',
  pinnedCommit = '',
  requestedVersion = null,
  versionRecordCommit = null,
} = {}) {
  const { manifest, error: manifestError } = readProjectManifest(worktreePath);
  const declaredVersion = typeof manifest?.version === 'string' && manifest.version.trim() ? manifest.version.trim() : null;
  const commit = String(pinnedCommit || '').trim().toLowerCase();
  const recordCommit = String(versionRecordCommit || '').trim().toLowerCase() || null;
  const requested = requestedVersion === null || requestedVersion === undefined || requestedVersion === ''
    ? null
    : String(requestedVersion).trim();
  const version = requested || declaredVersion;
  // A pinned identity is either a Git commit (40 hex) or an immutable source
  // snapshot digest (64 hex). Both tie an artifact to one exact source state.
  const identity = {
    sourceRef: String(sourceRef || ''),
    commit: /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) ? commit : null,
    versionRecordCommit: recordCommit,
    declaredVersion,
    requestedVersion: requested,
    version: version || null,
    versionKnown: !!version,
    manifestError: manifestError || null,
    tiedToSource: false,
    error: null,
  };
  if (!identity.commit) {
    identity.error = `The exact source revision for ${identity.sourceRef || 'this release'} could not be resolved, so no version can be tied to it.`;
    return identity;
  }
  // A version is only rejected when the build would be LABELLED with one that
  // the pinned source does not carry. A project that declares no version at all
  // labels nothing, so it stays buildable.
  if (requested && declaredVersion && requested !== declaredVersion && !recordCommit) {
    identity.error = `Version ${requested} is not present at source revision ${identity.commit.slice(0, 12)}, which declares ${declaredVersion}. Record the version on a commit or tag before building it.`;
    return identity;
  }
  if (requested && !declaredVersion && !recordCommit) {
    identity.error = `Version ${requested} cannot be tied to source revision ${identity.commit.slice(0, 12)}: ${manifestError || 'that revision declares no version.'}`;
    return identity;
  }
  identity.tiedToSource = true;
  return identity;
}

export function describeReleaseSourceIdentity(identity) {
  if (!identity) return 'Release source identity is unavailable.';
  if (identity.error) return identity.error;
  const record = identity.versionRecordCommit ? `, recorded by ${identity.versionRecordCommit.slice(0, 12)}` : '';
  const version = identity.versionKnown ? identity.version : 'an unversioned source';
  return `Building ${version} from ${identity.sourceRef || 'the pinned source'} at ${identity.commit.slice(0, 12)}${record}.`;
}
