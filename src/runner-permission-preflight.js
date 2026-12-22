import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from './instrumented-child-process.js';

import {
  PERMISSION_POSTURES,
  adapterAuthority,
  authorityDiagnostics,
  autonomousAuthorityFailure,
  mergeOpenCodeRuntimePermission,
  resolveHarnessAuthority,
} from './harness-permissions.js';
import {
  detectCodewhaleCli,
  detectCommandCodeCli,
  detectGrokCli,
  detectMuseCli,
  detectOpenCode,
  probeOpenCodeAuth,
  runNativeHarnessCanary,
  runNativeHarnessCanaryAsync,
  writeManagedOpenCodeConfig,
} from './native-harness-runners.js';
// #7628 — the OpenCode auth-list reading and the Go provider id are the same ones the
// harness probe uses, so "signed into Go" cannot mean two different things.
import { classifyAuthProbe, parseOpenCodeAuthenticatedProviders } from './agent-harness-runtime.js';
import { OPENCODE_GO_PROVIDER_ID } from './coding-runner-registry.js';
import {
  buildCodewhaleExecArgs,
  buildCommandCodeArgs,
  buildMuseArgs,
  buildOpenCodeArgs,
} from './agent-cli-spawn.js';
import {
  buildCodewhaleSpawnEnv,
  resolveCodewhaleBinarySync,
  writeManagedCodewhaleConfig,
} from './codewhale-runner.js';

export const NATIVE_AUTONOMOUS_RUNNERS = Object.freeze(['codewhale', 'grok', 'muse', 'opencode', 'commandcode']);

// Returns classifyAuthProbe's { verdict, detail }. Runners whose credential is a key or
// file (no probe) answer directly; probing runners go through the shared classifier,
// so a timed-out or crashed probe is 'unknown' here exactly as in inspectHarness.
function authVerdictForRunner(runner, { env, explicitAuthAvailable, detection, versionSpawnSync, model } = {}) {
  const known = (present) => ({ verdict: present ? 'authenticated' : 'unauthenticated', detail: null });
  if (typeof explicitAuthAvailable === 'boolean') return known(explicitAuthAvailable);
  if (runner === 'codewhale') return known(Boolean(env.DEEPSEEK_API_KEY));
  if (runner === 'grok') {
    return known(Boolean(env.XAI_API_KEY || existsSync(join(env.GROK_HOME || join(homedir(), '.grok'), 'auth.json'))));
  }
  if (runner === 'muse') return known(Boolean(detection?.cliDetected));
  if (runner === 'commandcode') {
    let result;
    try {
      const run = versionSpawnSync || spawnSync;
      // The installed Windows npm shim completed the end-to-end status probe in
      // 5.6s; 10s leaves bounded startup headroom without adding a retry or timer.
      result = run(detection?.command || detection?.executablePath, [...(detection?.commandArgs || []), 'status'], {
        env, encoding: 'utf8', timeout: 10_000, windowsHide: true,
      });
    } catch (error) {
      result = { status: null, error };
    }
    const output = `${result?.stdout || ''}\n${result?.stderr || ''}`;
    return classifyAuthProbe(result, /(?:authentication\s+verified|authenticated\s+as|logged\s+in\s+as)/i.test(output));
  }
  if (runner === 'opencode') {
    const auth = probeOpenCodeAuth({ executablePath: detection?.executablePath, env, spawnSyncImpl: versionSpawnSync });
    // #7628 — an `opencode-go/<id>` model bills the Go subscription, so "some provider
    // is signed in" is not the credential that run needs. The auth-list output the probe
    // already read decides it: one reading, no second probe, and no credential VALUE is
    // ever looked at. Without this, a Go tier on a machine signed into Anthropic but not
    // Go would spend a full permission canary before the launch gate refused it.
    const shown = auth.ok && (!goModelProvider(model)
      || parseOpenCodeAuthenticatedProviders(auth.output).includes(OPENCODE_GO_PROVIDER_ID));
    return classifyAuthProbe(auth.probe, shown);
  }
  return known(false);
}

/**
 * #7628 — the provider a model belongs to when the model says so itself.
 *
 * `opencode-go/...` is the one id shape that names a provider Orbit must not substitute
 * for, so it is read from the model exactly as `modelValidForRunner` reads its families.
 */
function goModelProvider(model) {
  return /^opencode-go\//i.test(String(model || '').trim());
}

// The single authority on "can this native harness accept this model". #6506
// exports it so the SELECTION site can consult the same rule the rejection site
// uses; duplicating the families is what let routing pick a runner that the
// preflight then correctly refused.
export function modelValidForRunner(runner, model) {
  const value = String(model || '').trim().toLowerCase();
  if (!value) return false;
  if (runner === 'codewhale') return value.startsWith('deepseek');
  if (runner === 'grok') return value.startsWith('grok-') || value.startsWith('xai/');
  if (runner === 'muse') return value.startsWith('muse-');
  if (runner === 'commandcode') return value.length > 0;
  return runner === 'opencode';
}

/** Native autonomous runners that `modelValidForRunner` would accept for `model`. */
export function compatibleNativeRunnersForModel(model, runners = NATIVE_AUTONOMOUS_RUNNERS) {
  return runners.filter(runner => modelValidForRunner(runner, model));
}

function detect(runner, requested, options) {
  if (runner === 'codewhale') {
    return detectCodewhaleCli({
      configuredPath: requested.executablePath,
      managedPath: options.codewhaleBinary || resolveCodewhaleBinarySync({ env: options.env }),
      env: options.env,
      spawnSyncImpl: options.versionSpawnSync,
    });
  }
  if (runner === 'grok') return detectGrokCli({ configuredPath: requested.executablePath, env: options.env, spawnSyncImpl: options.versionSpawnSync });
  if (runner === 'muse') return detectMuseCli({ configuredPath: requested.executablePath, env: options.env, spawnSyncImpl: options.versionSpawnSync });
  if (runner === 'commandcode') return detectCommandCodeCli({ configuredPath: requested.executablePath, env: options.env, spawnSyncImpl: options.versionSpawnSync });
  return detectOpenCode({
    configuredPath: requested.executablePath,
    managedPath: options.managedOpenCodePath,
    env: options.env,
    spawnSyncImpl: options.versionSpawnSync,
  });
}

/**
 * The canary's throwaway home. Measured 2026-08-17: the canary used to hunt the
 * dependency pool for a slot in `state='available' AND owner_queue_row_id IS
 * NULL`, so a `dependencyMode: 'none'` project (worldgen #53 / q10709) had
 * nowhere for it to live and could NEVER launch on a native runner, and under
 * load the canary lost slot races against real runs. Canaries do not count
 * against the slot limit: every probe gets its own directory, outside every
 * checkout, removed on success and on failure.
 *
 * It is a plain directory, never a registered git worktree. `runNativeHarnessCanary`
 * needs nothing but a writable cwd, and `git worktree remove` is the one removal
 * that follows a `node_modules` junction into the canonical checkout — an
 * unregistered directory removed with a recursive delete cannot reach that path.
 */
function createEphemeralCanaryHome(runner, { canaryRootDir = tmpdir(), mkdtempImpl = mkdtempSync } = {}) {
  return mkdtempImpl(join(canaryRootDir, `orbit-canary-${runner}-`));
}

/** Recursive delete only — never `git worktree remove`; see createEphemeralCanaryHome. */
function removeEphemeralCanaryHome(canaryWorktree, { rmImpl = rmSync } = {}) {
  if (!canaryWorktree) return;
  try { rmImpl(canaryWorktree, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a stale probe dir is inert */ }
}

function prepareNativeHarnessBeforeSlot({
  runner,
  config = {},
  projectSlug = null,
  model,
  canaryRootDir = tmpdir(),
  mkdtempImpl = mkdtempSync,
  env = process.env,
  explicitAuthAvailable,
  explicitPermission = {},
  codewhaleBinary = null,
  managedOpenCodePath = null,
  versionSpawnSync,
  projectRoot = null,
} = {}) {
  const id = String(runner || '').trim().toLowerCase();
  if (!NATIVE_AUTONOMOUS_RUNNERS.includes(id)) return { ok: true, skipped: true, reason: 'non-native-runner' };
  const requested = resolveHarnessAuthority({ config, projectSlug, runner: id });
  const detection = detect(id, requested, { env, codewhaleBinary, managedOpenCodePath, versionSpawnSync });
  const base = { requested, detection };
  if (!detection.cliDetected) {
    return { ...base, ok: false, status: 'configuration-failure', reason: id === 'opencode' && detection.desktopDetected
      ? 'OpenCode Desktop is installed, but the OpenCode CLI runner is missing.'
      : `${id} CLI runner is missing.` };
  }
  if (!modelValidForRunner(id, model)) return { ...base, ok: false, status: 'configuration-failure', reason: `Selected model is invalid for ${id}.` };
  const auth = authVerdictForRunner(id, { env, explicitAuthAvailable, detection, versionSpawnSync, model });
  if (auth.verdict === 'unknown') {
    // The probe did not answer; say so instead of claiming the credential is missing.
    // This refusal is the pre-claim deferral, which already retries the row.
    return { ...base, ok: false, status: 'configuration-failure', reason: `${id} authentication could not be checked: ${auth.detail}.` };
  }
  if (auth.verdict === 'unauthenticated') {
    // #7628 — name the credential that is actually missing. "opencode authentication is
    // unavailable" would send a Go tier's operator looking for a provider key that has
    // nothing to do with the subscription they have to sign into.
    return { ...base, ok: false, status: 'configuration-failure', reason: id === 'opencode' && goModelProvider(model)
      ? 'OpenCode has no OpenCode Go subscription credential. Run `opencode auth login` and choose OpenCode Go.'
      : `${id} authentication is unavailable.` };
  }
  if (id === 'muse' && requested.executionBoundary !== 'workspace-only') {
    return { ...base, ok: false, status: 'configuration-failure', reason: 'Muse Code only supports Orbit-managed workspace execution.' };
  }
  if (requested.requestedPosture !== PERMISSION_POSTURES.FULL_ACCESS) {
    return { ...base, ok: false, status: 'configuration-failure', reason: `Queued coding requires Full access; effective request is ${requested.requestedPosture}.` };
  }
  const authority = adapterAuthority({
    runner: id, posture: requested.requestedPosture, boundary: requested.executionBoundary,
    interactive: false, explicitPermission: { ...requested.explicitPermission, ...explicitPermission },
  });
  // #8017: Grok validates trust on the actual execution directory after claim.
  // Do not create/trust/delete a second Git worktree just to start a real one.
  // This is configuration evidence, never a claim that a source-write probe ran.
  if (id === 'grok') return {
    ...base, ok: true, status: 'passed', authority,
    diagnostics: authorityDiagnostics({ requested, effective: authority, detection,
      preflight: { status: 'configured', reason: 'Actual workspace trust and boundary are checked before process creation.' } }),
  };
  let canaryWorktree;
  try {
    canaryWorktree = createEphemeralCanaryHome(id, { canaryRootDir, mkdtempImpl });
  } catch (error) {
    return { ...base, ok: false, status: 'configuration-failure',
      reason: `The permission canary could not create a throwaway directory: ${error?.message || error}` };
  }

  const managedDir = join(canaryWorktree, '.orbit', 'tmp', `harness-preflight-${id}`);
  mkdirSync(managedDir, { recursive: true });
  let args;
  let canaryEnv = { ...env };
  try {
    if (id === 'codewhale') {
      const managed = writeManagedCodewhaleConfig({
        home: managedDir,
        approvalPolicy: authority.approvalPolicy,
        sandboxMode: authority.sandboxMode,
        allowShell: true,
      });
      canaryEnv = buildCodewhaleSpawnEnv({
        apiKey: env.DEEPSEEK_API_KEY || '',
        home: managedDir,
        managedConfigPath: managed.managedConfigPath,
        requirementsPath: managed.requirementsPath,
        allowShell: true,
        approvalPolicy: authority.approvalPolicy,
        sandboxMode: authority.sandboxMode,
        sourceEnv: canaryEnv,
      });
      args = buildCodewhaleExecArgs({ cwd: canaryWorktree, model, authorityArgs: authority.args });
    } else if (id === 'muse') {
      args = buildMuseArgs({ cwd: canaryWorktree, model, authorityArgs: authority.args });
    } else if (id === 'commandcode') {
      args = buildCommandCodeArgs({ model, authorityArgs: authority.args, prefixArgs: detection.commandArgs || [] });
    } else {
      const configPath = join(managedDir, 'opencode.json');
      const runtimePermission = mergeOpenCodeRuntimePermission(authority.permission, canaryEnv.OPENCODE_PERMISSION);
      writeManagedOpenCodeConfig({ configPath, permission: runtimePermission });
      canaryEnv.OPENCODE_CONFIG = configPath;
      canaryEnv.OPENCODE_PERMISSION = JSON.stringify(runtimePermission);
      args = buildOpenCodeArgs({ model, authorityArgs: authority.args });
    }
    return {
      prepared: true,
      id,
      base,
      requested,
      detection,
      authority,
      managedDir,
      executablePath: detection.command || detection.executablePath,
      args,
      canaryWorktree,
      canaryEnv,
      projectRoot,
    };
  } catch (error) {
    removeEphemeralCanaryHome(canaryWorktree);
    throw error;
  }
}

function completeNativeHarnessPreflight(prepared, canary) {
  const {
    base, requested, detection, authority, canaryEnv,
  } = prepared;
  const effective = {
    ...authority,
    // The ephemeral canary proves source writes only. A linked worktree's Git
    // metadata can be outside this sandbox; final verification follows claim.
    runtimePosture: canary.ok ? 'source-write-verified' : authority.runtimePosture,
    writesAvailable: canary.writesAvailable,
    allowShell: canary.shellAvailable,
    blockingRuleSource: canary.ok ? null : [
      canary.reason,
      canaryEnv.CODEWHALE_MANAGED_CONFIG_PATH,
      canaryEnv.CODEWHALE_REQUIREMENTS_PATH,
    ].filter(Boolean).join(' · '),
  };
  const diagnostics = authorityDiagnostics({ requested, effective, detection, preflight: canary });
  const failure = autonomousAuthorityFailure(diagnostics);
  if (canary.operatorAttentionRequired && canary.operatorAttentionQuestion) {
    return {
      ...base,
      ok: false,
      status: 'needs_input',
      reason: canary.reason,
      needsInput: { pending: true, question: canary.operatorAttentionQuestion },
      authority,
      canary,
      diagnostics,
    };
  }
  return failure || !canary.ok
    ? { ...base, ok: false, status: 'configuration-failure', reason: failure || canary.reason, authority, canary, diagnostics }
    : { ...base, ok: true, status: 'passed', authority, canary, diagnostics, env: canaryEnv };
}

// One delete retires the probe: managedDir lives inside the ephemeral home.
function cleanupPreparedNativeHarness(prepared) {
  removeEphemeralCanaryHome(prepared?.canaryWorktree);
}

export function preflightNativeHarnessBeforeSlot(options = {}) {
  const prepared = prepareNativeHarnessBeforeSlot(options);
  if (!prepared?.prepared) return prepared;
  try {
    const runCanary = options.runCanary || runNativeHarnessCanary;
    const canary = runCanary({
      executablePath: prepared.executablePath,
      args: prepared.args,
      runner: prepared.id,
      cwd: prepared.canaryWorktree,
      env: prepared.canaryEnv,
      markerName: prepared.markerName,
    });
    return completeNativeHarnessPreflight(prepared, canary);
  } finally {
    cleanupPreparedNativeHarness(prepared);
  }
}

export async function preflightNativeHarnessBeforeSlotAsync(options = {}) {
  const prepared = prepareNativeHarnessBeforeSlot(options);
  if (!prepared?.prepared) return prepared;
  try {
    const runCanaryAsync = options.runCanaryAsync || runNativeHarnessCanaryAsync;
    const canary = await runCanaryAsync({
      executablePath: prepared.executablePath,
      args: prepared.args,
      runner: prepared.id,
      cwd: prepared.canaryWorktree,
      env: prepared.canaryEnv,
      markerName: prepared.markerName,
    });
    return completeNativeHarnessPreflight(prepared, canary);
  } finally {
    cleanupPreparedNativeHarness(prepared);
  }
}
