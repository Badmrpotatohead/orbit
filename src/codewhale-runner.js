import { spawnSync } from './instrumented-child-process.js';
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { buildOrbitCodexEntry } from './codex-config.js';

export const CODEWHALE_PINNED_VERSION = '0.9.7';
export const CODEWHALE_RELEASE_TAG = `v${CODEWHALE_PINNED_VERSION}`;

// DeepSeek model mapping for CodeWhale.
// Map Orbit's DeepSeek model ids to ids codewhale actually accepts before launch.
// deepseek-flash -> deepseek-v4-flash; deepseek-v4-pro stays; any other id is passed
// as-is only if codewhale resolves it without fallback.
export const CODEWHALE_MODEL_MAP = Object.freeze({
  'deepseek-flash': 'deepseek-v4-flash',
  'deepseek-v4-flash': 'deepseek-v4-flash',
  'deepseek-v4-pro': 'deepseek-v4-pro',
});

export function mapOrbitModelToCodewhale(model) {
  const normalized = String(model || '').trim().toLowerCase();
  return CODEWHALE_MODEL_MAP[normalized] || model;
}

export const DEEPSEEK_API_KEY_VAULT_SERVICE = 'deepseek_api_key';
export const CODEWHALE_QUEUED_SHELL_POSTURE = Object.freeze({
  mode: 'yolo',
  shellEnabled: true,
  sandboxMode: 'workspace-write',
  ordinaryCommandClasses: Object.freeze(['inspection', 'test', 'build', 'package-script', 'git-inspection', 'git-commit']),
  windowsOsSandboxEnforced: false,
});

const WINDOWS_ASSET = `codewhale-windows-x64.exe`;
const UNIX_ASSET = process.arch === 'arm64'
  ? `codewhale-${process.platform === 'darwin' ? 'macos' : 'linux'}-arm64`
  : `codewhale-${process.platform === 'darwin' ? 'macos' : 'linux'}-x64`;

export function pinnedCodewhaleAssetName(platform = process.platform) {
  return platform === 'win32' ? WINDOWS_ASSET : UNIX_ASSET;
}

export function pinnedCodewhaleDownloadUrl(platform = process.platform) {
  return `https://github.com/Hmbown/CodeWhale/releases/download/${CODEWHALE_RELEASE_TAG}/${pinnedCodewhaleAssetName(platform)}`;
}

export function defaultCodewhaleInstallDir(platform = process.platform) {
  const base = platform === 'win32'
    ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Orbit', 'runners', 'codewhale', CODEWHALE_PINNED_VERSION)
    : join(homedir(), '.orbit', 'runners', 'codewhale', CODEWHALE_PINNED_VERSION);
  return base;
}

export function defaultCodewhaleBinaryPath(platform = process.platform) {
  const name = platform === 'win32' ? 'codewhale.exe' : 'codewhale';
  return join(defaultCodewhaleInstallDir(platform), name);
}

export function resolveCodewhaleHome({ projectRoot, queueRowId } = {}) {
  const root = String(projectRoot || '').trim();
  const id = queueRowId == null ? 'session' : String(queueRowId);
  if (root) return join(root, '.orbit', 'codewhale-home', `q${id}`);
  return join(defaultCodewhaleInstallDir(), 'homes', `q${id}`);
}

export function buildCodewhaleSpawnEnv({
  apiKey = '',
  home,
  managedConfigPath = null,
  requirementsPath = null,
  allowShell = true,
  approvalPolicy = 'untrusted',
  sandboxMode = 'workspace-write',
  sourceEnv = {},
} = {}) {
  if (!home) throw new Error('CODEWHALE_HOME is required');
  const env = { ...sourceEnv };
  env.CODEWHALE_HOME = home;
  env.CODEWHALE_TELEMETRY = '0';
  env.CODEWHALE_NO_UPDATE_CHECK = '1';
  env.CODEWHALE_TELEMETRY_ENDPOINT = '';
  env.CODEWHALE_ALLOW_SHELL = CODEWHALE_QUEUED_SHELL_POSTURE.shellEnabled ? '1' : '0';
  env.CODEWHALE_SANDBOX_MODE = CODEWHALE_QUEUED_SHELL_POSTURE.sandboxMode;
  if (apiKey) env.DEEPSEEK_API_KEY = String(apiKey);
  env.CODEWHALE_ALLOW_SHELL = allowShell ? '1' : '0';
  env.CODEWHALE_APPROVAL_POLICY = String(approvalPolicy);
  env.CODEWHALE_SANDBOX_MODE = String(sandboxMode);
  // Administrator-supplied managed/requirements layers are stronger than
  // Orbit's generated layer. Preserve them so the canary sees and reports a
  // denial instead of silently bypassing policy.
  if (managedConfigPath && !env.CODEWHALE_MANAGED_CONFIG_PATH) env.CODEWHALE_MANAGED_CONFIG_PATH = managedConfigPath;
  if (requirementsPath && !env.CODEWHALE_REQUIREMENTS_PATH) env.CODEWHALE_REQUIREMENTS_PATH = requirementsPath;
  delete env.DSH_HOME;
  return env;
}

export function writeManagedCodewhaleConfig({
  home,
  approvalPolicy = 'untrusted',
  sandboxMode = 'workspace-write',
  allowShell = true,
  orbitPort,
  projectSlug = '',
  selfReferentialReadOnly = false,
  queueRowId = null,
} = {}) {
  if (!home) throw new Error('CODEWHALE_HOME is required');
  if (approvalPolicy === 'never') {
    throw new Error('approval_policy=never cannot represent autonomous CodeWhale authority');
  }
  mkdirSync(home, { recursive: true });
  const managedConfigPath = join(home, 'orbit-managed-config.toml');
  const requirementsPath = join(home, 'orbit-requirements.toml');
  const mcpConfigPath = join(home, 'mcp.json');
  const managed = [
    `allow_shell = ${allowShell ? 'true' : 'false'}`,
    `approval_policy = "${approvalPolicy}"`,
    `sandbox_mode = "${sandboxMode}"`,
    'telemetry = false',
    '',
  ].join('\n');
  const requirements = [
    `allowed_approval_policies = ["${approvalPolicy}"]`,
    `allowed_sandbox_modes = ["${sandboxMode}"]`,
    '',
  ].join('\n');
  writeFileSync(managedConfigPath, managed, 'utf8');
  writeFileSync(requirementsPath, requirements, 'utf8');
  let existingMcpConfig = {};
  if (existsSync(mcpConfigPath)) {
    try {
      existingMcpConfig = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
    } catch (error) {
      throw new Error(`CodeWhale MCP configuration is invalid JSON: ${error.message}`);
    }
    if (!existingMcpConfig || typeof existingMcpConfig !== 'object' || Array.isArray(existingMcpConfig)) {
      throw new Error('CodeWhale MCP configuration must contain a JSON object');
    }
  }
  const existingServers = existingMcpConfig.servers;
  if (existingServers !== undefined && (!existingServers || typeof existingServers !== 'object' || Array.isArray(existingServers))) {
    throw new Error('CodeWhale MCP configuration servers must be a JSON object');
  }
  // Reuse the exact stdio bridge entry Codex receives. CodeWhale accepts an
  // env-bearing command server, while its URL server shape cannot carry the
  // project scope header required by Orbit.
  const orbitEntry = buildOrbitCodexEntry({
    transport: 'stdio', orbitPort, projectSlug, selfReferentialReadOnly, queueRowId,
  });
  const mcpConfig = {
    ...existingMcpConfig,
    timeouts: existingMcpConfig.timeouts || {
      connect_timeout: 10,
      execute_timeout: 60,
      read_timeout: 120,
    },
    servers: {
      ...(existingServers || {}),
      orbit: {
        command: orbitEntry.command,
        args: orbitEntry.args,
        env: orbitEntry.env,
        disabled: false,
      },
    },
  };
  writeFileSync(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8');
  const managedReadback = readFileSync(managedConfigPath, 'utf8');
  const requirementsReadback = readFileSync(requirementsPath, 'utf8');
  const mcpReadback = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
  if (!managedReadback.includes(`allow_shell = ${allowShell ? 'true' : 'false'}`)
      || !managedReadback.includes(`sandbox_mode = "${sandboxMode}"`)
      || !requirementsReadback.includes(`"${sandboxMode}"`)
      || !mcpReadback?.servers?.orbit?.command
      || !Array.isArray(mcpReadback?.servers?.orbit?.args)) {
    throw new Error('Managed CodeWhale configuration is missing, unreadable, or stricter than requested');
  }
  return { managedConfigPath, requirementsPath, mcpConfigPath, orbitEntry, approvalPolicy, sandboxMode, allowShell };
}

function readPinnedVersion(bin) {
  try {
    const result = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    const text = `${result.stdout || ''}${result.stderr || ''}`;
    return /codewhale\s+0\.9\.7\b/i.test(text) ? CODEWHALE_PINNED_VERSION : null;
  } catch {
    return null;
  }
}

export function resolveCodewhaleBinarySync({
  env = process.env,
  platform = process.platform,
} = {}) {
  const override = String(env.ORBIT_CODEWHALE_BIN || '').trim();
  if (override) {
    if (!existsSync(override)) return null;
    return override;
  }
  const installed = defaultCodewhaleBinaryPath(platform);
  if (existsSync(installed)) return installed;
  return null;
}

export async function ensurePinnedCodewhaleBinary({
  env = process.env,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
} = {}) {
  const existing = resolveCodewhaleBinarySync({ env, platform });
  if (existing && readPinnedVersion(existing) === CODEWHALE_PINNED_VERSION) return existing;
  if (String(env.ORBIT_CODEWHALE_BIN || '').trim()) {
    throw new Error(`ORBIT_CODEWHALE_BIN is set but is not pinned CodeWhale ${CODEWHALE_PINNED_VERSION}.`);
  }
  const dest = defaultCodewhaleBinaryPath(platform);
  mkdirSync(dirname(dest), { recursive: true });
  const url = pinnedCodewhaleDownloadUrl(platform);
  const response = await fetchImpl(url);
  if (!response?.ok) {
    throw new Error(`Failed to download pinned CodeWhale ${CODEWHALE_PINNED_VERSION} from ${url} (${response?.status || 'no response'}).`);
  }
  await pipeline(response.body, createWriteStream(dest));
  if (platform !== 'win32') chmodSync(dest, 0o755);
  if (readPinnedVersion(dest) !== CODEWHALE_PINNED_VERSION) {
    throw new Error(`Downloaded CodeWhale binary is not pinned ${CODEWHALE_PINNED_VERSION}.`);
  }
  return dest;
}

export function parseCodewhaleModelResolveOutput(stdout) {
  const result = {
    requested: null,
    resolved: null,
    provider: null,
    usedFallback: false,
    providerSource: null,
    modelSource: null,
  };
  const text = String(stdout || '');
  const parts = text.split(/[\r\n/]+/);
  for (const part of parts) {
    const colonIndex = part.indexOf(':');
    if (colonIndex < 0) continue;
    const key = part.slice(0, colonIndex).trim().toLowerCase();
    const value = part.slice(colonIndex + 1).trim();
    if (key === 'requested') result.requested = value;
    else if (key === 'resolved') result.resolved = value;
    else if (key === 'provider') result.provider = value;
    else if (key === 'used_fallback') result.usedFallback = value.toLowerCase() === 'true';
    else if (key === 'provider_source') result.providerSource = value;
    else if (key === 'model_source') result.modelSource = value;
  }
  return result;
}

export function parseCodewhaleVersion(text) {
  const match = String(text || '').match(/codewhale\s+([0-9]+\.[0-9]+\.[0-9]+[a-z0-9._-]*)/i);
  return match ? match[1] : null;
}

const codewhaleVersionCache = new Map();

export function getCodewhaleVersion(bin = defaultCodewhaleBinaryPath()) {
  const resolved = String(bin || defaultCodewhaleBinaryPath());
  if (codewhaleVersionCache.has(resolved)) return codewhaleVersionCache.get(resolved);
  try {
    const result = spawnSync(resolved, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    });
    const version = parseCodewhaleVersion(`${result.stdout || ''} ${result.stderr || ''}`) || CODEWHALE_PINNED_VERSION;
    codewhaleVersionCache.set(resolved, version);
    return version;
  } catch {
    return CODEWHALE_PINNED_VERSION;
  }
}

const codewhaleResolveCache = new Map();

export function clearCodewhaleResolveCacheForTests() {
  codewhaleResolveCache.clear();
}

export function getCodewhaleResolveCacheSizeForTests() {
  return codewhaleResolveCache.size;
}

export async function resolveCodewhaleModelOffThread({
  binaryPath = null,
  model,
  version = null,
  env = process.env,
  cwd,
  timeoutMs = 10_000,
  runnerImpl = null,
} = {}) {
  const bin = binaryPath || resolveCodewhaleBinarySync({ env }) || 'codewhale';
  const effectiveVersion = version || getCodewhaleVersion(bin) || CODEWHALE_PINNED_VERSION;
  const requestedModel = String(model || '').trim();
  const mappedModel = mapOrbitModelToCodewhale(requestedModel);

  const cacheKey = `${effectiveVersion}:${mappedModel}`;
  if (codewhaleResolveCache.has(cacheKey)) {
    const cached = codewhaleResolveCache.get(cacheKey);
    return {
      ...cached,
      requested: requestedModel,
    };
  }

  let rawResult;
  if (typeof runnerImpl === 'function') {
    rawResult = await runnerImpl({ command: bin, model: mappedModel, timeoutMs, env, cwd });
  } else {
    const { runScanTaskInWorker } = await import('./scan-executor.js');
    rawResult = await runScanTaskInWorker('codewhale-resolve', {
      command: bin,
      model: mappedModel,
      timeoutMs,
      env,
      cwd,
    });
  }

  if (rawResult?.error || (rawResult?.status != null && rawResult.status !== 0)) {
    const refusalReason = `CodeWhale model resolve failed for '${requestedModel}' (target '${mappedModel}'): ${rawResult?.error?.message || rawResult?.stderr || `exit code ${rawResult?.status}`}`;
    return {
      ok: false,
      requested: requestedModel,
      mapped: mappedModel,
      resolved: null,
      usedFallback: true,
      refusalReason,
      version: effectiveVersion,
    };
  }

  const parsed = parseCodewhaleModelResolveOutput(rawResult?.stdout);
  const resolved = parsed.resolved || null;
  const usedFallback = parsed.usedFallback === true;
  const ok = !usedFallback && resolved === mappedModel;

  const result = {
    ok,
    requested: requestedModel,
    mapped: mappedModel,
    resolved,
    provider: parsed.provider || 'deepseek',
    usedFallback,
    providerSource: parsed.providerSource,
    modelSource: parsed.modelSource,
    version: effectiveVersion,
  };

  if (!ok) {
    result.refusalReason = `CodeWhale model resolution fallback refused: requested '${requestedModel}', resolved to '${resolved}' (used_fallback: ${usedFallback})`;
  }

  codewhaleResolveCache.set(cacheKey, result);
  return result;
}

// --- Per-run reasoning effort -------------------------------------------
//
// CodeWhale 0.9.7 exposes NO reasoning-effort command-line flag. Measured
// 2026-09-16 against the pinned binary:
//   - `codewhale --help` lists no effort option, and
//     `codewhale --reasoning-effort high` exits 2 with "unexpected argument".
//     The `--reasoning-effort` / "Accepted values: auto, off, low, medium,
//     high, max" strings exist in the binary only on the Fleet worker-launch
//     path, which Orbit never uses (0 of the recorded runs invoked it).
//   - No CODEWHALE_* environment variable carries effort (93 CODEWHALE_*
//     names scanned out of the binary; no CODEWHALE_REASONING_EFFORT).
// The control that DOES exist is the `reasoning_effort` key in the CodeWhale
// config file, and the CodeWhale home is selected per run by CODEWHALE_HOME —
// the same env var resolveCodewhaleHome() already feeds every queued launch.
// So one key written into the RUN'S OWN home is the per-run mechanism:
// measured with CODEWHALE_HOME pointed at a scratch home,
// `codewhale config path` reported `<scratch>/config.toml`,
// `codewhale config get reasoning_effort` echoed the value written there
// ("high", then "low"), and `codewhale config list` reported it under
// `# configured values (<scratch>/config.toml)`.
//
// The config layer does NOT validate the value (the probe round-tripped
// "bogus" unchanged), so only the documented vocabulary is ever written.
// The operator's ~/.codewhale/config.toml is never touched: it is a different
// file from the per-run home, and Orbit only ever writes inside the home it
// resolved for the run.
//
// [UNVERIFIED] Orbit can prove the value is written, is readable back through
// the runner's own CLI, and is scoped to the run. Orbit cannot observe the
// provider request, so it cannot prove on the wire that the engine sends the
// configured effort. Named proof after a restart: the launch line in
// orbit.log naming the applied effort, paired with the TUI's effort readout
// for that run.
export const CODEWHALE_REASONING_EFFORTS = Object.freeze(['auto', 'off', 'low', 'medium', 'high', 'max']);

/**
 * Map an Orbit tier/row effort onto CodeWhale's documented vocabulary.
 *
 * Orbit effort values are none|low|medium|high|xhigh|max (plus 'default'/
 * 'auto' for "no tier preference"). CodeWhale has no `xhigh`, so `xhigh`
 * rounds DOWN to `high` — never up to `max`, which is reserved for a tier that
 * explicitly asks for it. Anything unrecognized falls back to `auto`, which is
 * CodeWhale's own default and lets its model routing decide.
 */
export function mapCodewhaleReasoningEffort(effort) {
  const normalized = String(effort ?? '').trim().toLowerCase();
  if (normalized === 'none' || normalized === 'off') return 'off';
  if (normalized === 'low' || normalized === 'medium' || normalized === 'high') return normalized;
  if (normalized === 'xhigh') return 'high';
  if (normalized === 'max') return 'max';
  return 'auto';
}

const CODEWHALE_CONFIG_HEADER_RE = /^[ \t]*\[/m;
const CODEWHALE_EFFORT_KEY_RE = /^[ \t]*reasoning_effort[ \t]*=[ \t]*.*$/m;

/**
 * Write the run's reasoning effort into the RUN'S CodeWhale home.
 *
 * Rewritten on every launch, including for `auto`, so a reused home can never
 * carry a previous run's value into a new one.
 */
export function writeCodewhaleReasoningEffort({ home, effort } = {}) {
  if (!home) throw new Error('CODEWHALE_HOME is required');
  const requested = String(effort ?? '').trim();
  const applied = mapCodewhaleReasoningEffort(requested);
  mkdirSync(home, { recursive: true });
  const configPath = join(home, 'config.toml');
  let existing = '';
  try {
    existing = readFileSync(configPath, 'utf8');
  } catch {
    existing = '';
  }
  const keyLine = `reasoning_effort = "${applied}"`;
  // TOML gotcha: a bare `reasoning_effort = ...` appended after a `[table]`
  // header belongs to that table, not to the document, and CodeWhale's own
  // generated template ends with an `[update]` section. Split the document at
  // the first header and keep the key in the top-level region above it.
  const headerIndex = existing.search(CODEWHALE_CONFIG_HEADER_RE);
  const head = headerIndex === -1 ? existing : existing.slice(0, headerIndex);
  const tail = headerIndex === -1 ? '' : existing.slice(headerIndex);
  let nextHead;
  if (CODEWHALE_EFFORT_KEY_RE.test(head)) {
    nextHead = head.replace(CODEWHALE_EFFORT_KEY_RE, keyLine);
  } else if (head.trim()) {
    nextHead = `${head.replace(/\s*$/, '')}\n${keyLine}\n`;
  } else {
    nextHead = `# Orbit-managed: rewritten at every launch with the tier's reasoning effort.\n${keyLine}\n`;
  }
  writeFileSync(configPath, `${nextHead}${tail}`, 'utf8');
  // Read back the value from the top-level region only: a key that landed
  // inside a table would read back as present but never be applied.
  const readback = readFileSync(configPath, 'utf8');
  const readbackHeader = readback.search(CODEWHALE_CONFIG_HEADER_RE);
  const readbackHead = readbackHeader === -1 ? readback : readback.slice(0, readbackHeader);
  if (!new RegExp(`^[ \\t]*reasoning_effort[ \\t]*=[ \\t]*"${applied}"`, 'm').test(readbackHead)) {
    throw new Error(`CodeWhale reasoning_effort="${applied}" is missing from ${configPath} after write`);
  }
  return { configPath, requested: requested || 'default', applied };
}
