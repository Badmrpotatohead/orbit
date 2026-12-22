// Built-in Android APK signature verifier (#7510).
//
// Part 3 of the per-kind verification sequence. It reuses the closed result
// vocabulary and the capability-negotiation shape established by #7508.
//
// What this deliberately does NOT do: parse the APK Signing Block by hand. APK
// signing has four schemes (v1 JAR, v2, v3/v3.1, v4), scheme stripping and
// downgrade attacks, and per-minSdk scheme requirements. A hand-rolled parser
// would be a new, unreviewed implementation of a security check that Google
// already ships. So this module shells out to `apksigner`, the authoritative
// tool from the Android SDK build-tools, and does nothing but locate it, feed
// it an artifact, and translate its verdict.
//
// If apksigner is not provisioned on this host the answer is
// not-run:verifier-unavailable. It is never a pass and never a home-grown
// substitute check.
//
// The existing AAB verifier (verifyAndroidAabArtifact in
// src/modules/android-upload.js) is structural-only and is untouched here: an
// `aab` target is not-applicable to this verifier because that one owns it.

import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

import { spawn } from '../instrumented-child-process.js';
import {
  VERIFICATION_FAILED,
  VERIFICATION_NOT_APPLICABLE,
  VERIFICATION_NOT_RUN,
  VERIFICATION_PASSED,
  VERIFIER_UNAVAILABLE_REASONS,
  createVerificationOutcome,
  worstVerificationResult,
} from './build-verification-result.js';

export const APK_VERIFIER_NAME = 'apk-signature';
export const APK_VERIFIER_TOOL = 'apksigner';

// The one artifact kind this verifier claims.
export const APK_VERIFIER_SUPPORTED_KINDS = Object.freeze(['apk']);

// Android kinds this verifier does not cover. `aab` is absent on purpose: it is
// owned by the structural Android App Bundle verifier, so it is not-applicable
// rather than a declared gap.
export const APK_VERIFIER_UNSUPPORTED_KINDS = Object.freeze(['apks', 'apex', 'aar', 'zip']);

// Where a built APK conventionally lands, relative to the build root. Searched
// only when the artifact manifest did not already name one.
export const APK_SEARCH_ROOTS = Object.freeze([
  'dist',
  join('android', 'app', 'build', 'outputs', 'apk'),
  join('app', 'build', 'outputs', 'apk'),
  join('build', 'app', 'outputs', 'flutter-apk'),
  join('build', 'outputs', 'apk'),
]);
const MAX_SEARCH_DEPTH = 5;
const MAX_ARTIFACTS = 8;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

function outcome(result, { reason = '', detail = '', artifactKind = '', artifacts = [] } = {}) {
  return createVerificationOutcome({
    verifier: APK_VERIFIER_NAME,
    result,
    reason,
    detail,
    artifactKind,
    artifacts,
  });
}

function normalizeKind(value) {
  return String(value || '').trim().toLowerCase();
}

function isFile(path) {
  try {
    return Boolean(path) && existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path) {
  try {
    return Boolean(path) && existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(path) {
  if (!isFile(path)) return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// build-tools directories are named after the platform version (34.0.0,
// 35.0.0, 36.1.0). Newest wins; apksigner is backward compatible.
function compareBuildToolsVersions(a, b) {
  const partsA = String(a).split('.').map(n => Number.parseInt(n, 10) || 0);
  const partsB = String(b).split('.').map(n => Number.parseInt(n, 10) || 0);
  for (let index = 0; index < Math.max(partsA.length, partsB.length); index += 1) {
    const diff = (partsB[index] || 0) - (partsA[index] || 0);
    if (diff !== 0) return diff;
  }
  return String(b).localeCompare(String(a));
}

function androidSdkRoots(env) {
  return [env?.ANDROID_SDK_ROOT, env?.ANDROID_HOME]
    .map(value => String(value || '').trim())
    .filter(Boolean)
    .filter(isDirectory);
}

function findOnPath(env, names) {
  const pathValue = String(env?.PATH || env?.Path || '');
  if (!pathValue) return null;
  for (const dir of pathValue.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = join(trimmed, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function locateJava(env, platform) {
  const exe = platform === 'win32' ? 'java.exe' : 'java';
  const javaHome = String(env?.JAVA_HOME || '').trim();
  if (javaHome) {
    const candidate = join(javaHome, 'bin', exe);
    if (isFile(candidate)) return candidate;
  }
  return findOnPath(env, [exe]);
}

/**
 * Find the authoritative apksigner.
 *
 * Preference order:
 *  1. ORBIT_APKSIGNER — an explicit operator-provisioned path (jar or binary).
 *  2. `java -jar <build-tools>/lib/apksigner.jar` — the shipped implementation
 *     invoked directly. This avoids the Windows .bat wrapper, and therefore
 *     avoids ever needing a shell.
 *  3. A native `apksigner` on PATH (the same jar behind a POSIX wrapper).
 *
 * Returns null when no authoritative tool is provisioned. The caller then
 * reports not-run:verifier-unavailable; it never substitutes a parser of its
 * own.
 */
export function locateApksigner({ env = process.env, platform = process.platform } = {}) {
  const explicit = String(env?.ORBIT_APKSIGNER || '').trim();
  if (explicit && isFile(explicit)) {
    if (explicit.toLowerCase().endsWith('.jar')) {
      const java = locateJava(env, platform);
      if (java) {
        return { command: java, prefixArgs: ['-jar', explicit], description: `${java} -jar ${explicit}`, source: 'ORBIT_APKSIGNER' };
      }
      return null;
    }
    return { command: explicit, prefixArgs: [], description: explicit, source: 'ORBIT_APKSIGNER' };
  }

  const java = locateJava(env, platform);
  for (const sdkRoot of androidSdkRoots(env)) {
    const buildTools = join(sdkRoot, 'build-tools');
    if (!isDirectory(buildTools)) continue;
    let versions = [];
    try {
      versions = readdirSync(buildTools).filter(name => isDirectory(join(buildTools, name)));
    } catch {
      versions = [];
    }
    versions.sort(compareBuildToolsVersions);
    for (const version of versions) {
      const jar = join(buildTools, version, 'lib', 'apksigner.jar');
      if (java && isFile(jar)) {
        return {
          command: java,
          prefixArgs: ['-jar', jar],
          description: `${java} -jar ${jar}`,
          source: `build-tools/${version}`,
        };
      }
      const native = join(buildTools, version, platform === 'win32' ? 'apksigner.bat' : 'apksigner');
      if (platform !== 'win32' && isExecutableFile(native)) {
        return { command: native, prefixArgs: [], description: native, source: `build-tools/${version}` };
      }
    }
  }

  if (platform !== 'win32') {
    const onPath = findOnPath(env, ['apksigner']);
    if (onPath) return { command: onPath, prefixArgs: [], description: onPath, source: 'PATH' };
  }
  return null;
}

function manifestPaths(artifactManifest) {
  if (!Array.isArray(artifactManifest)) return [];
  return artifactManifest
    .map(entry => (typeof entry === 'string' ? entry : entry?.path || entry?.relativePath))
    .filter(Boolean)
    .map(String);
}

function collectApks(dir, depth, found) {
  if (depth > MAX_SEARCH_DEPTH || found.length >= MAX_ARTIFACTS) return;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (found.length >= MAX_ARTIFACTS) return;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      collectApks(full, depth + 1, found);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.apk')) {
      found.push(full);
    }
  }
}

/**
 * Locate the .apk artifacts to verify. A configured uploadArtifact wins, then
 * the declared build manifest; the conventional output directories are only
 * searched when neither named an APK.
 */
export function locateApkArtifacts({ root, artifactManifest = [], targetConfig = {} } = {}) {
  const buildRoot = resolve(String(root || '.'));
  const configured = String(targetConfig?.uploadArtifact || '').trim();
  if (configured && configured.toLowerCase().endsWith('.apk')) {
    const full = isAbsolute(configured) ? configured : resolve(buildRoot, configured);
    if (isFile(full)) return [full];
  }

  const declared = manifestPaths(artifactManifest)
    .filter(path => path.toLowerCase().endsWith('.apk'))
    .map(path => (isAbsolute(path) ? path : resolve(buildRoot, path)))
    .filter(isFile);
  if (declared.length) return [...new Set(declared)].slice(0, MAX_ARTIFACTS);

  const found = [];
  for (const searchRoot of APK_SEARCH_ROOTS) {
    const dir = join(buildRoot, searchRoot);
    if (isDirectory(dir)) collectApks(dir, 0, found);
    if (found.length >= MAX_ARTIFACTS) break;
  }
  return [...new Set(found)];
}

/**
 * Capability negotiation: may this verifier speak about this build at all?
 * Nothing here runs apksigner; it only decides whether running it is possible.
 */
export function describeApkVerifierCapability({
  targetConfig = {},
  root,
  env = process.env,
  platform = process.platform,
  artifactManifest = [],
} = {}) {
  const kind = normalizeKind(targetConfig.kind);
  const targetPlatform = normalizeKind(targetConfig.platform);

  if (targetPlatform && targetPlatform !== 'android') {
    return {
      outcome: outcome(VERIFICATION_NOT_APPLICABLE, {
        artifactKind: kind,
        detail: `target platform is ${targetPlatform}, not android`,
      }),
    };
  }
  if (kind === 'aab') {
    return {
      outcome: outcome(VERIFICATION_NOT_APPLICABLE, {
        artifactKind: kind,
        detail: 'aab artifacts are covered by the structural Android App Bundle verifier, not by apksigner',
      }),
    };
  }
  if (!APK_VERIFIER_SUPPORTED_KINDS.includes(kind)) {
    if (!targetPlatform) {
      // No android target was declared at all, so this verifier has no opinion
      // rather than a gap to report.
      return {
        outcome: outcome(VERIFICATION_NOT_APPLICABLE, {
          artifactKind: kind,
          detail: `artifact kind '${kind || 'unset'}' is not an Android package`,
        }),
      };
    }
    return {
      outcome: outcome(VERIFICATION_NOT_RUN, {
        reason: VERIFIER_UNAVAILABLE_REASONS.UNSUPPORTED_ARTIFACT_KIND,
        artifactKind: kind,
        detail: `${APK_VERIFIER_NAME} covers ${APK_VERIFIER_SUPPORTED_KINDS.join(', ')} only; artifact kind '${kind || 'unset'}' is not covered (known gaps: ${APK_VERIFIER_UNSUPPORTED_KINDS.join(', ')})`,
      }),
    };
  }

  const tool = locateApksigner({ env, platform });
  if (!tool) {
    return {
      outcome: outcome(VERIFICATION_NOT_RUN, {
        reason: VERIFIER_UNAVAILABLE_REASONS.PLATFORM_TOOLING_UNAVAILABLE,
        artifactKind: kind,
        detail: `${APK_VERIFIER_TOOL} is not provisioned on this host (checked ORBIT_APKSIGNER, ANDROID_SDK_ROOT/ANDROID_HOME build-tools, and PATH); APK signature verification was not attempted and no substitute check was performed`,
      }),
    };
  }

  const artifacts = locateApkArtifacts({ root, artifactManifest, targetConfig });
  if (!artifacts.length) {
    return {
      outcome: outcome(VERIFICATION_NOT_RUN, {
        reason: VERIFIER_UNAVAILABLE_REASONS.ARTIFACT_NOT_LOCATED,
        artifactKind: kind,
        detail: `no .apk artifact was found in the build manifest or under ${APK_SEARCH_ROOTS.join(', ')} in ${resolve(String(root || '.'))}`,
      }),
    };
  }

  return { runnable: true, tool, artifacts, kind };
}

// apksigner reports both "no signature" and "tool misuse" with exit status 1,
// so the verdict is read from its output. Measured against build-tools 36.1.0
// apksigner 0.9 on 2026-09-14 with four real fixtures: a signed APK (exit 0,
// "Verifies"), an unsigned APK (exit 1, "DOES NOT VERIFY / Missing
// META-INF/MANIFEST.MF"), a byte-tampered signed APK (exit 1, "DOES NOT VERIFY
// / APK integrity check failed"), and a non-zip file (exit 1,
// ApkFormatException).
const APK_ARTIFACT_DEFECTS = Object.freeze([
  'com.android.apksig.apk.ApkFormatException',
  'com.android.apksig.zip.ZipFormatException',
  'com.android.apksig.apk.MinSdkVersionException',
]);

export function classifyApksignerRun({ status, output, error, timedOut } = {}) {
  const text = String(output || '');
  if (timedOut) {
    return { result: VERIFICATION_FAILED, reason: '', detail: `${APK_VERIFIER_TOOL} timed out\n${text}`.trim() };
  }
  if (error) {
    return {
      result: VERIFICATION_NOT_RUN,
      reason: VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED,
      detail: `${APK_VERIFIER_TOOL} could not run: ${error.message || String(error)}`,
    };
  }
  if (status === 0 && /\bVerifies\b/.test(text)) {
    return { result: VERIFICATION_PASSED, reason: '', detail: text };
  }
  if (/DOES NOT VERIFY/.test(text)) {
    return { result: VERIFICATION_FAILED, reason: '', detail: text };
  }
  if (APK_ARTIFACT_DEFECTS.some(name => text.includes(name))) {
    // The tool ran and reported that the artifact itself is not a well-formed
    // APK. That is a real verdict about the artifact, not a missing verifier.
    return { result: VERIFICATION_FAILED, reason: '', detail: text };
  }
  if (status === 0) {
    // Exit 0 with output this module does not recognise: refuse to read it as a
    // pass rather than assume one.
    return {
      result: VERIFICATION_NOT_RUN,
      reason: VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED,
      detail: `${APK_VERIFIER_TOOL} exited 0 without a recognised verdict:\n${text}`,
    };
  }
  return {
    result: VERIFICATION_NOT_RUN,
    reason: VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED,
    detail: `${APK_VERIFIER_TOOL} exited ${status} without a signature verdict (tool or invocation problem, not an artifact verdict):\n${text}`,
  };
}

// Asynchronous child-process runner; signature verification hashes the whole
// APK, so it must never hold the main-process event loop.
function runTool(command, args, { cwd, env, timeoutMs }) {
  return new Promise((resolveRun, rejectRun) => {
    let child;
    try {
      child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      rejectRun(err);
      return;
    }
    const chunks = [];
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, Math.max(1_000, Number(timeoutMs) || 0));
    const collect = chunk => chunks.push(String(chunk || ''));
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ ...result, output: chunks.join('').trim(), timedOut });
    };
    child.on('error', err => settle({ status: null, error: err }));
    child.on('close', code => settle({ status: code, error: null }));
  });
}

/**
 * Verify APK signatures with apksigner. Every located .apk must verify; the
 * overall result is the worst of them (failed > not-run > passed).
 */
export async function verifyApkSignature({
  targetConfig = {},
  root,
  env = process.env,
  platform = process.platform,
  artifactManifest = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  minSdkVersion = null,
} = {}) {
  const capability = describeApkVerifierCapability({ targetConfig, root, env, platform, artifactManifest });
  if (!capability.runnable) return capability.outcome;

  const { tool, artifacts, kind } = capability;
  const cwd = resolve(String(root || '.'));
  const results = [];
  const details = [];
  let firstUnavailableReason = '';

  for (const artifact of artifacts) {
    const args = [...tool.prefixArgs, 'verify', '--verbose', '--print-certs'];
    if (minSdkVersion != null) args.push('--min-sdk-version', String(minSdkVersion));
    args.push(artifact);

    let run;
    try {
      run = await runTool(tool.command, args, { cwd, env, timeoutMs });
    } catch (err) {
      run = { status: null, error: err, output: '', timedOut: false };
    }
    const classified = classifyApksignerRun(run);
    results.push(classified.result);
    if (classified.result === VERIFICATION_NOT_RUN && !firstUnavailableReason) {
      firstUnavailableReason = classified.reason || VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED;
    }
    details.push(`${artifact}: ${classified.result}${classified.detail ? `\n${classified.detail}` : ''}`);
  }

  const overall = worstVerificationResult(results) || VERIFICATION_NOT_RUN;
  return outcome(overall, {
    reason: overall === VERIFICATION_NOT_RUN
      ? (firstUnavailableReason || VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED)
      : '',
    artifactKind: kind,
    artifacts,
    detail: `${tool.description}\n${details.join('\n')}`,
  });
}
