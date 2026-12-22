// Built-in macOS build verifier (#7508).
//
// scripts/verify-mac-build.mjs has existed for a long time with real
// codesign/spctl/app.asar/launch-smoke checks and zero JS callers. This module
// is the caller, and — just as importantly — the capability negotiation in
// front of it.
//
// The script is NOT a generic "verify a Mac artifact" tool:
//   * it asserts the layout of an unpacked .app bundle (Contents/MacOS binary,
//     Contents/Resources/app.asar) AND the presence of the matching .dmg;
//   * the asar and sidecar-resource assertions are Orbit-specific
//     (image-studio/server.js, memtrace, sweep, forbidden context paths);
//   * codesign/spctl/launch smoke only exist on macOS.
//
// So it covers exactly one Dispatch artifact kind — `dmg` on the `mac`
// platform, for the `orbit` project, where electron-builder left both the
// .app and the .dmg in dist/. Everything else is reported honestly rather
// than forced through: an unsupported kind or a host without the tooling
// yields not-run:verifier-unavailable, never a pass.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from '../instrumented-child-process.js';
import {
  VERIFICATION_FAILED,
  VERIFICATION_NOT_APPLICABLE,
  VERIFICATION_NOT_RUN,
  VERIFICATION_PASSED,
  VERIFIER_UNAVAILABLE_REASONS,
  createVerificationOutcome,
} from './build-verification-result.js';

export const MAC_VERIFIER_NAME = 'mac-build';
export const MAC_VERIFIER_SCRIPT = 'scripts/verify-mac-build.mjs';

// Artifact kinds this verifier claims. Anything outside this set is a declared
// gap, not something to point the script at and hope.
export const MAC_VERIFIER_SUPPORTED_KINDS = Object.freeze(['dmg']);

// Kinds Dispatch can emit for the mac platform that this verifier does NOT
// cover yet. Listed explicitly so the gap shows up in logs and in the report
// instead of being discovered as a confusing script failure.
export const MAC_VERIFIER_UNSUPPORTED_KINDS = Object.freeze(['zip', 'pkg', 'package', 'installer', 'mas']);

// The script only understands the Orbit app bundle's internals.
export const MAC_VERIFIER_SUPPORTED_PROJECTS = Object.freeze(['orbit']);

// Fixed macOS locations. Probing by absolute path keeps the capability check
// off the event loop entirely — no child process just to ask whether one exists.
const MAC_TOOLING = Object.freeze([
  { name: 'codesign', path: '/usr/bin/codesign' },
  { name: 'spctl', path: '/usr/sbin/spctl' },
]);
const APP_SEARCH_DIRS = Object.freeze(['mac-arm64', 'mac', 'mac-universal', 'mac-x64']);
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Child env for scripts/verify-mac-build.mjs. Dispatch always runs this from
 * Electron's process.execPath (ELECTRON_RUN_AS_NODE). Without ELECTRON_NO_ASAR,
 * Node's patched fs reports Contents/Resources/app.asar as a directory, so
 * statSync().isFile() is false and the script prints "app.asar exists missing"
 * even though @electron/asar.listPackage can read the same path.
 *
 * ORBIT_RELEASE_BUILD=1 matches Dispatch policy: shipped builds must not
 * contain the baked Memtrace OEM key.
 */
export function macVerifierChildEnv(env = process.env) {
  return {
    ...env,
    ELECTRON_RUN_AS_NODE: '1',
    ELECTRON_NO_ASAR: '1',
    ORBIT_RELEASE_BUILD: '1',
  };
}

function outcome(result, { reason = '', detail = '', artifactKind = '', artifacts = [] } = {}) {
  return createVerificationOutcome({
    verifier: MAC_VERIFIER_NAME,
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

function manifestPaths(artifactManifest) {
  if (!Array.isArray(artifactManifest)) return [];
  return artifactManifest
    .map(entry => (typeof entry === 'string' ? entry : entry?.path))
    .filter(Boolean)
    .map(String);
}

function isDirectory(path) {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path) {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Locate the unpacked .app bundle and the .dmg the script needs. Prefers paths
 * the build already declared; falls back to the conventional electron-builder
 * dist layout.
 */
export function locateMacArtifacts({ root, artifactManifest = [] } = {}) {
  const buildRoot = resolve(String(root || '.'));
  const declared = manifestPaths(artifactManifest).map(path => (resolve(buildRoot, path)));

  let appPath = declared.find(path => path.toLowerCase().endsWith('.app') && isDirectory(path)) || null;
  let dmgPath = declared.find(path => path.toLowerCase().endsWith('.dmg') && isFile(path)) || null;

  const distDir = join(buildRoot, 'dist');
  if (!appPath && isDirectory(distDir)) {
    for (const dirName of APP_SEARCH_DIRS) {
      const dir = join(distDir, dirName);
      if (!isDirectory(dir)) continue;
      let entries = [];
      try { entries = readdirSync(dir); } catch { entries = []; }
      const bundle = entries.find(name => name.toLowerCase().endsWith('.app') && isDirectory(join(dir, name)));
      if (bundle) {
        appPath = join(dir, bundle);
        break;
      }
    }
  }
  if (!dmgPath && isDirectory(distDir)) {
    let entries = [];
    try { entries = readdirSync(distDir); } catch { entries = []; }
    const dmg = entries.filter(name => name.toLowerCase().endsWith('.dmg') && isFile(join(distDir, name)));
    // Prefer an arm64 DMG when dist/ has accumulated several, matching the
    // script's own default path.
    dmgPath = dmg.map(name => join(distDir, name)).sort((a, b) => {
      const arm = /arm64/i;
      return (arm.test(b) ? 1 : 0) - (arm.test(a) ? 1 : 0);
    })[0] || null;
  }

  return { appPath, dmgPath };
}

function macToolingAvailable() {
  const missing = MAC_TOOLING.filter(tool => !isFile(tool.path)).map(tool => tool.name);
  return { available: missing.length === 0, missing };
}

/**
 * Capability negotiation. Answers "may this verifier speak about this build at
 * all, and if not, why" without running anything.
 */
export function describeMacVerifierCapability({
  project,
  targetConfig = {},
  root,
  platform = process.platform,
  artifactManifest = [],
  probeTooling = true,
} = {}) {
  const kind = normalizeKind(targetConfig.kind);
  const targetPlatform = normalizeKind(targetConfig.platform);
  const slug = String(project || '').trim().toLowerCase();

  if (targetPlatform !== 'mac') {
    return { outcome: outcome(VERIFICATION_NOT_APPLICABLE, { artifactKind: kind, detail: `target platform is ${targetPlatform || 'unset'}, not mac` }) };
  }
  if (!MAC_VERIFIER_SUPPORTED_PROJECTS.includes(slug)) {
    return {
      outcome: outcome(VERIFICATION_NOT_APPLICABLE, {
        artifactKind: kind,
        detail: `${MAC_VERIFIER_SCRIPT} asserts Orbit's own app.asar and sidecar resources; it has nothing to say about project '${slug || 'unknown'}'`,
      }),
    };
  }
  if (!MAC_VERIFIER_SUPPORTED_KINDS.includes(kind)) {
    return {
      outcome: outcome(VERIFICATION_NOT_RUN, {
        reason: VERIFIER_UNAVAILABLE_REASONS.UNSUPPORTED_ARTIFACT_KIND,
        artifactKind: kind,
        detail: `${MAC_VERIFIER_SCRIPT} covers ${MAC_VERIFIER_SUPPORTED_KINDS.join(', ')} only; artifact kind '${kind || 'unset'}' is not covered (known gaps: ${MAC_VERIFIER_UNSUPPORTED_KINDS.join(', ')})`,
      }),
    };
  }

  const buildRoot = resolve(String(root || '.'));
  const scriptPath = join(buildRoot, 'scripts', 'verify-mac-build.mjs');
  if (!isFile(scriptPath)) {
    return {
      outcome: outcome(VERIFICATION_NOT_RUN, {
        reason: VERIFIER_UNAVAILABLE_REASONS.VERIFIER_SCRIPT_MISSING,
        artifactKind: kind,
        detail: `${scriptPath} is not present in this build tree`,
      }),
    };
  }

  // Platform gate is unconditional: codesign, spctl and the launch smoke test
  // only exist on macOS, so a non-darwin node can never produce a verdict here.
  if (platform !== 'darwin') {
    return {
      outcome: outcome(VERIFICATION_NOT_RUN, {
        reason: VERIFIER_UNAVAILABLE_REASONS.PLATFORM_TOOLING_UNAVAILABLE,
        artifactKind: kind,
        detail: `codesign/spctl/launch-smoke require a macOS host; this node runs ${platform}`,
      }),
    };
  }
  if (probeTooling) {
    const tooling = macToolingAvailable();
    if (!tooling.available) {
      return {
        outcome: outcome(VERIFICATION_NOT_RUN, {
          reason: VERIFIER_UNAVAILABLE_REASONS.PLATFORM_TOOLING_UNAVAILABLE,
          artifactKind: kind,
          detail: `macOS tooling missing on this host: ${tooling.missing.join(', ')}`,
        }),
      };
    }
  }

  const { appPath, dmgPath } = locateMacArtifacts({ root: buildRoot, artifactManifest });
  if (!appPath || !dmgPath) {
    const missing = [!appPath ? 'unpacked .app bundle' : '', !dmgPath ? '.dmg' : ''].filter(Boolean).join(' and ');
    return {
      outcome: outcome(VERIFICATION_NOT_RUN, {
        reason: VERIFIER_UNAVAILABLE_REASONS.ARTIFACT_NOT_LOCATED,
        artifactKind: kind,
        detail: `${MAC_VERIFIER_SCRIPT} needs both the unpacked .app bundle and the .dmg; could not locate the ${missing} under ${join(buildRoot, 'dist')}`,
      }),
    };
  }

  return { scriptPath, appPath, dmgPath, kind, runnable: true };
}

// Asynchronous child-process runner. The mac verification does real work
// (codesign, spctl, and a launch smoke test with its own multi-second budget),
// so it must never hold the main-process event loop.
function runVerifierScript(executable, args, { cwd, env, timeoutMs }) {
  return new Promise((resolveRun, rejectRun) => {
    let child;
    try {
      child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
    child.on('error', error => settle({ status: null, error }));
    child.on('close', code => settle({ status: code, error: null }));
  });
}

/**
 * Run scripts/verify-mac-build.mjs for real, after capability negotiation says
 * it applies. Never invents a verdict: anything that prevents the script from
 * producing one comes back as not-run:verifier-unavailable.
 */
export async function verifyMacBuild({
  project,
  targetConfig = {},
  root,
  platform = process.platform,
  artifactManifest = [],
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  skipLaunch = false,
  strictGatekeeper = false,
  nodeExecutable = process.execPath,
  probeTooling = true,
} = {}) {
  const capability = describeMacVerifierCapability({ project, targetConfig, root, platform, artifactManifest, probeTooling });
  if (!capability.runnable) return capability.outcome;

  const { scriptPath, appPath, dmgPath, kind } = capability;
  const args = [scriptPath];
  if (skipLaunch) args.push('--skip-launch');
  if (strictGatekeeper) args.push('--strict-gatekeeper');

  let run;
  try {
    run = await runVerifierScript(nodeExecutable, args, {
      cwd: resolve(String(root || '.')),
      timeoutMs,
      env: {
        ...macVerifierChildEnv(env),
        ORBIT_MAC_APP: appPath,
        ORBIT_MAC_DMG: dmgPath,
      },
    });
  } catch (err) {
    return outcome(VERIFICATION_NOT_RUN, {
      reason: VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED,
      artifactKind: kind,
      artifacts: [appPath, dmgPath],
      detail: `could not spawn ${MAC_VERIFIER_SCRIPT}: ${err?.message || String(err)}`,
    });
  }

  const output = run.output;
  if (run.timedOut) {
    return outcome(VERIFICATION_FAILED, {
      artifactKind: kind,
      artifacts: [appPath, dmgPath],
      detail: `${MAC_VERIFIER_SCRIPT} timed out after ${timeoutMs}ms${output ? `\n${output}` : ''}`,
    });
  }
  if (run.error) {
    return outcome(VERIFICATION_NOT_RUN, {
      reason: VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED,
      artifactKind: kind,
      artifacts: [appPath, dmgPath],
      detail: `${MAC_VERIFIER_SCRIPT} could not run: ${run.error.message || String(run.error)}`,
    });
  }
  if (run.status === 0) {
    return outcome(VERIFICATION_PASSED, {
      artifactKind: kind,
      artifacts: [appPath, dmgPath],
      detail: output || `${MAC_VERIFIER_SCRIPT} passed`,
    });
  }
  return outcome(VERIFICATION_FAILED, {
    artifactKind: kind,
    artifacts: [appPath, dmgPath],
    detail: output || `${MAC_VERIFIER_SCRIPT} exited ${run.status}`,
  });
}
