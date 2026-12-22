import { spawn } from './managed-child-process.js';
import { constants as fsConstants } from 'node:fs';
import { access, open, readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, join, resolve } from 'node:path';
import {
  defaultHarnessForProvider,
  getCodingRunnerDefinition,
  harnessSupportsProvider,
  listAgentHarnessDefinitions,
  OPENCODE_GO_PROVIDER_ID,
} from './coding-runner-registry.js';
import { defaultCodewhaleBinaryPath } from './codewhale-runner.js';
import { providerCliCheckAdmission } from './provider-cli-check-policy.js';

export const HARNESS_STATUSES = Object.freeze({
  READY: 'Ready',
  NEEDS_AUTH: 'Needs authentication',
  NOT_INSTALLED: 'Not installed',
  INCOMPATIBLE: 'Incompatible',
  ERROR: 'Error',
  PAUSED: 'Paused',
});

const CACHE_MS = 15_000;
const _probeCache = new Map();

function executableSuffixes(platform) {
  return platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
}

function unique(values) {
  return [...new Set(values.filter(Boolean).map((value) => resolve(String(value))))];
}

export function harnessExecutableCandidates(definition, {
  env = process.env,
  platform = process.platform,
  home = homedir(),
  configuredPath = null,
} = {}) {
  if (!definition || definition.builtIn) return [];
  const candidates = [];
  const configured = String(configuredPath || '').trim();
  if (configured) candidates.push(configured);
  const override = String(env[definition.envOverride] || '').trim();
  if (override) candidates.push(override);
  if (definition.id === 'codewhale') candidates.push(defaultCodewhaleBinaryPath(platform));

  const pathDirs = String(env.PATH || env.Path || '').split(delimiter).filter(Boolean);
  const names = definition.executableNames || [];
  for (const dir of pathDirs) {
    for (const name of names) {
      for (const suffix of executableSuffixes(platform)) candidates.push(join(dir, `${name}${suffix}`));
    }
  }

  const commonDirs = platform === 'win32'
    ? [
        join(home, '.opencode', 'bin'),
        join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'opencode'),
        join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'muse'),
        join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'opencode', 'bin'),
        join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm'),
      ]
    : [
        join(home, '.opencode', 'bin'),
        join(home, '.local', 'bin'),
        '/usr/local/bin',
        '/opt/homebrew/bin',
        '/usr/bin',
      ];
  for (const dir of commonDirs) {
    for (const name of names) {
      for (const suffix of executableSuffixes(platform)) candidates.push(join(dir, `${name}${suffix}`));
    }
  }
  return unique(candidates);
}

async function isExecutable(path, platform = process.platform) {
  try {
    await access(path, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isShebangScript(filePath) {
  try {
    const handle = await open(filePath, 'r');
    try {
      const buf = Buffer.alloc(2);
      const { bytesRead } = await handle.read(buf, 0, 2, 0);
      return bytesRead >= 2 && buf.toString('utf8') === '#!';
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

async function parseNpmCmdShim(cmdPath, platform = process.platform) {
  try {
    const content = await readFile(cmdPath, 'utf8');
    const match = content.match(/(?:"|')?((?:%~?dp0%?[/\\]|%CD%[/\\]|[A-Za-z]:[/\\]|[^\s"'\r\n]+[/\\])?node_modules[/\\][^\s"'\r\n]+?\.(?:js|mjs|cjs))(?:"|')?/i);
    if (!match) return null;
    let target = match[1].replace(/^["']|["']$/g, '');
    const baseDir = dirname(cmdPath);
    target = target.replace(/%~?dp0%?/gi, baseDir).replace(/%CD%/gi, baseDir);
    const resolvedPath = resolve(baseDir, target);
    if (await isExecutable(resolvedPath, platform)) {
      return resolvedPath;
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function resolveMuseWindowsBinary(cmdPath, platform = process.platform) {
  if (platform !== 'win32') return null;
  try {
    const entries = await readdir(dirname(cmdPath), { withFileTypes: true });
    const binaries = entries
      .filter((entry) => entry.isFile() && /^muse-bin-.*\.exe$/i.test(entry.name))
      .map((entry) => join(dirname(cmdPath), entry.name))
      .sort();
    for (const binary of binaries) {
      if (await isExecutable(binary, platform)) return binary;
    }
  } catch {
    /* a missing sibling binary leaves ordinary launcher resolution in place */
  }
  return null;
}

export async function resolveHarnessExecutable(definition, options = {}) {
  const platform = options.platform || process.platform;
  const configured = String(options.configuredPath || '').trim();
  const override = String(options.env?.[definition.envOverride] || process.env[definition.envOverride] || '').trim();

  for (const candidate of harnessExecutableCandidates(definition, options)) {
    if (platform === 'win32' && extname(candidate) === '') {
      if (await isShebangScript(candidate)) continue;
    }
    if (await isExecutable(candidate, platform)) {
      const source = configured && resolve(candidate) === resolve(configured)
        ? 'User configuration'
        : override && resolve(candidate) === resolve(override)
          ? 'Configured override'
          : candidate === defaultCodewhaleBinaryPath(platform)
            ? 'Orbit managed'
            : 'System or user installation';

      if (platform === 'win32' && ['.cmd', '.bat'].includes(extname(candidate).toLowerCase())) {
        if (definition.id === 'muse') {
          const museBinary = await resolveMuseWindowsBinary(candidate, platform);
          if (museBinary) return { executable: museBinary, command: museBinary, args: [], installationSource: source };
        }
        const entryPath = await parseNpmCmdShim(candidate, platform);
        if (entryPath) {
          return {
            executable: candidate,
            command: process.execPath,
            args: [entryPath],
            installationSource: source,
          };
        }
      }

      return { executable: candidate, command: candidate, args: [], installationSource: source };
    }
  }
  return { executable: null, command: null, args: [], installationSource: null };
}

export function runBoundedProbe(command, args, {
  cwd = undefined,
  env = process.env,
  timeoutMs = 4_000,
  maxOutputBytes = 64 * 1024,
  spawnImpl = spawn,
} = {}) {
  return new Promise((resolveProbe) => {
    let child;
    try {
      child = spawnImpl(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolveProbe({ ok: false, code: null, signal: null, stdout: '', stderr: '', error: error.message, timedOut: false });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const append = (current, chunk) => (current + String(chunk || '')).slice(-maxOutputBytes);
    child.stdout?.on('data', (chunk) => { stdout = append(stdout, chunk); });
    child.stderr?.on('data', (chunk) => { stderr = append(stderr, chunk); });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveProbe({ stdout, stderr, timedOut: false, ...result });
    };
    child.once('error', (error) => finish({ ok: false, code: null, signal: null, error: error.message }));
    child.once('exit', (code, signal) => finish({ ok: code === 0, code, signal, error: code === 0 ? null : `probe exited ${code ?? signal ?? 'unknown'}` }));
    timer = setTimeout(() => {
      if (settled) return;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      settled = true;
      resolveProbe({ ok: false, code: null, signal: 'SIGKILL', stdout, stderr, error: 'probe timed out', timedOut: true });
    }, Math.max(250, Number(timeoutMs) || 4_000));
    timer.unref?.();
  });
}

export function parseHarnessVersion(text) {
  const match = String(text || '').match(/(?:^|\s|v)(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?:\s|$)/);
  return match ? match[1] : null;
}

export function compareVersions(left, right) {
  const a = String(left || '').split(/[.-]/).slice(0, 3).map((part) => Number(part) || 0);
  const b = String(right || '').split(/[.-]/).slice(0, 3).map((part) => Number(part) || 0);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function parseOpenCodeAuthenticatedProviders(text) {
  const providers = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    // #7628 — `opencode auth list` prints provider names for a human, and the
    // separator between the words of one name is not stable: the Go subscription is
    // the same credential whether it is written `OpenCode Go api` or `opencode-go`.
    // Collapsing every non-alphanumeric run to a single '-' makes both one token.
    // Every pre-existing hit (a provider name sitting between spaces, dashes or
    // punctuation) is unchanged by this: the boundary characters only ever become
    // '-' instead of whatever they were.
    const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
    for (const provider of ['opencode-go', 'anthropic', 'openai', 'google', 'deepseek', 'xai', 'minimax', 'zhipu', 'opencode']) {
      if (new RegExp(`(^|[^a-z0-9])${provider}([^a-z0-9]|$)`, 'i').test(clean)) providers.add(provider);
    }
  }
  return [...providers];
}

/**
 * The ONE reading of a harness authentication probe, shared by every harness and by
 * both callers that probe (inspectHarness here, and the pre-claim permission preflight
 * in runner-permission-preflight.js).
 *
 * A probe that did not run to a clean exit — it timed out, could not be spawned, was
 * killed by a signal, or exited non-zero — has said nothing about the credential. On
 * 2026-10-01 a ~15 s Orbit freeze made `opencode auth list` (normally ~0.9 s) miss its
 * 4 s bound, and two OpenCode Go rows (q12590, q12594) were failed terminally as "no
 * OpenCode Go subscription credential" while the credential was on disk. So:
 *
 *   'unknown'         — no answer. Callers report readiness as unknown (ERROR): the
 *                       launch path retries it and nothing caches it.
 *   'unauthenticated' — the probe exited 0 and did not show the credential.
 *   'authenticated'   — the probe exited 0 and showed it.
 *
 * `probe` is a runBoundedProbe result ({ code, timedOut, error, signal }) or a
 * spawnSync result ({ status, signal, error }, ETIMEDOUT on timeout).
 */
export function classifyAuthProbe(probe, credentialShown) {
  if (probe?.timedOut === true || probe?.error?.code === 'ETIMEDOUT') {
    return { verdict: 'unknown', detail: 'the authentication probe timed out' };
  }
  const code = probe && ('code' in probe ? probe.code : probe.status);
  if (code !== 0) {
    const error = typeof probe?.error === 'string' ? probe.error : probe?.error?.message;
    const cause = error || (probe?.signal ? `signal ${probe.signal}` : `exit ${code ?? 'unknown'}`);
    return { verdict: 'unknown', detail: `the authentication probe did not complete (${cause})` };
  }
  return { verdict: credentialShown ? 'authenticated' : 'unauthenticated', detail: null };
}

function actionForStatus(definition, status) {
  if (status === HARNESS_STATUSES.READY) return { label: 'Configure', kind: 'configure' };
  if (status === HARNESS_STATUSES.NEEDS_AUTH) return { label: 'Authenticate', kind: 'authenticate' };
  if (status === HARNESS_STATUSES.INCOMPATIBLE) return { label: 'Repair', kind: 'repair' };
  if (status === HARNESS_STATUSES.NOT_INSTALLED) {
    return { label: definition.managed ? 'Install' : 'Setup', kind: definition.managed ? 'install' : 'setup' };
  }
  return { label: 'Repair', kind: 'repair' };
}

function publicDefinition(definition) {
  return {
    id: definition.id,
    label: definition.label,
    managed: definition.managed === true,
    supportedProviders: [...(definition.providers || [])],
    supportedModels: [...(definition.supportedModels || [])],
    capabilities: { ...(definition.capabilities || {}) },
    permissionPosture: definition.permissionPosture || 'Harness-managed',
    authMethod: definition.authMethod || 'Harness-managed authentication',
    installUrl: definition.installUrl || null,
  };
}

export async function inspectHarness(harnessId, {
  provider = null,
  cwd = undefined,
  force = false,
  credentialHints = {},
  configuredPath = null,
  env = process.env,
  platform = process.platform,
  home = homedir(),
  spawnImpl = spawn,
  timeoutMs = 4_000,
  providerCliAction = null,
  // Test seam: production leaves this undefined so config.js is authoritative.
  sandboxDataDir = undefined,
} = {}) {
  const definition = getCodingRunnerDefinition(harnessId);
  if (!definition || definition.settingsVisible !== true) {
    return { id: harnessId, status: HARNESS_STATUSES.ERROR, reason: 'Unknown harness.' };
  }
  const normalizedProvider = String(provider || '').trim().toLowerCase() || null;
  const cacheKey = `${definition.id}:${normalizedProvider || '*'}:${cwd || ''}`;
  const cached = _probeCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.checkedAtMs < CACHE_MS) return cached.value;

  const base = publicDefinition(definition);
  const providerCheck = providerCliCheckAdmission({
    provider: normalizedProvider || definition.id,
    action: providerCliAction,
    ...(sandboxDataDir === undefined ? {} : { sandbox: sandboxDataDir }),
  });
  if (!providerCheck.allowed) {
    return {
      ...base,
      status: HARNESS_STATUSES.PAUSED,
      reason: providerCheck.reason,
      version: null,
      executable: null,
      installationSource: null,
      action: null,
    };
  }
  if (normalizedProvider && !harnessSupportsProvider(definition.id, normalizedProvider)) {
    const value = {
      ...base, status: HARNESS_STATUSES.INCOMPATIBLE,
      reason: `${definition.label} does not support provider ${normalizedProvider}.`,
      version: null, executable: null, installationSource: null,
    };
    value.action = actionForStatus(definition, value.status);
    return value;
  }
  if (definition.builtIn) {
    const value = {
      ...base, status: HARNESS_STATUSES.READY, reason: null,
      version: 'Built in', executable: 'Orbit process', installationSource: 'Orbit managed',
    };
    value.action = actionForStatus(definition, value.status);
    _probeCache.set(cacheKey, { checkedAtMs: Date.now(), value });
    return value;
  }

  const found = await resolveHarnessExecutable(definition, { env, platform, home, configuredPath });
  if (!found.executable) {
    const value = {
      ...base, status: HARNESS_STATUSES.NOT_INSTALLED,
      reason: `${definition.label} executable was not found in managed, PATH, or normal user locations.`,
      version: null, executable: null, installationSource: null,
    };
    value.action = actionForStatus(definition, value.status);
    _probeCache.set(cacheKey, { checkedAtMs: Date.now(), value });
    return value;
  }
  if (platform === 'win32' && ['.cmd', '.bat'].includes(extname(found.executable).toLowerCase()) && !found.args?.length) {
    const value = {
      ...base, status: HARNESS_STATUSES.INCOMPATIBLE,
      reason: 'A command wrapper was found, but queued prompt delivery requires the native executable to preserve argv boundaries.',
      version: null, executable: found.executable, installationSource: found.installationSource,
    };
    value.action = actionForStatus(definition, value.status);
    return value;
  }

  const probeCommand = found.command || found.executable;
  const probeVersionArgs = [...(found.args || []), ...(definition.versionArgs || ['--version'])];
  const versionProbe = await runBoundedProbe(probeCommand, probeVersionArgs, {
    cwd, env, timeoutMs, spawnImpl,
  });
  const version = parseHarnessVersion(`${versionProbe.stdout}\n${versionProbe.stderr}`);
  if (!versionProbe.ok || !version) {
    const value = {
      ...base, status: HARNESS_STATUSES.ERROR,
      reason: versionProbe.timedOut ? 'Version probe timed out.' : 'The executable did not return a parseable version.',
      version: null, executable: found.executable, installationSource: found.installationSource,
    };
    value.action = actionForStatus(definition, value.status);
    return value;
  }
  if ((definition.exactVersion && version !== definition.exactVersion)
      || (definition.minimumVersion && compareVersions(version, definition.minimumVersion) < 0)) {
    const required = definition.exactVersion ? `version ${definition.exactVersion}` : `version ${definition.minimumVersion} or newer`;
    const value = {
      ...base, status: HARNESS_STATUSES.INCOMPATIBLE,
      reason: `${definition.label} ${version} is incompatible; ${required} is required.`,
      version, executable: found.executable, installationSource: found.installationSource,
    };
    value.action = actionForStatus(definition, value.status);
    return value;
  }

  let status = HARNESS_STATUSES.READY;
  let reason = null;
  let authenticatedProviders = [];
  // Each harness says only how to READ its probe output and what to tell the operator
  // when the credential is missing; classifyAuthProbe decides what the probe means.
  let auth = null;
  if (definition.id === 'opencode') {
    const probe = await runBoundedProbe(probeCommand, [...(found.args || []), ...definition.authProbeArgs], { cwd, env, timeoutMs, spawnImpl });
    authenticatedProviders = parseOpenCodeAuthenticatedProviders(`${probe.stdout}\n${probe.stderr}`);
    // A custom provider route carries its own credentials; OpenCode's store is not consulted.
    if (normalizedProvider !== 'custom') {
      auth = {
        probe,
        shown: normalizedProvider
          ? authenticatedProviders.includes(normalizedProvider)
          : authenticatedProviders.length > 0,
        // #7628 — the Go subscription is not a per-token key, so its refusal has to say
        // which credential is missing rather than naming a provider key the operator does
        // not have. Subscription (OpenCode) is the tier's authentication label.
        missing: normalizedProvider === OPENCODE_GO_PROVIDER_ID
          ? 'OpenCode has no OpenCode Go subscription credential. Run `opencode auth login` and choose OpenCode Go.'
          : normalizedProvider
            ? `OpenCode has no stored authentication for ${normalizedProvider}. Run opencode auth login for that provider.`
            : 'OpenCode has no stored provider authentication. Run opencode auth login.',
      };
    }
  } else if (definition.id === 'codewhale' && credentialHints.deepseek !== true) {
    status = HARNESS_STATUSES.NEEDS_AUTH;
    reason = 'DeepSeek API key is not configured in Orbit Vault.';
  } else if (definition.id === 'commandcode') {
    const probe = await runBoundedProbe(probeCommand, [...(found.args || []), ...definition.authProbeArgs], { cwd, env, timeoutMs, spawnImpl });
    auth = {
      probe,
      shown: /(?:authentication\s+verified|authenticated\s+as|logged\s+in\s+as)/i.test(`${probe.stdout}\n${probe.stderr}`),
      missing: 'Command Code account authentication is unavailable. Run `commandcode login`.',
    };
  }
  if (auth) {
    const { verdict, detail } = classifyAuthProbe(auth.probe, auth.shown);
    if (verdict === 'unknown') {
      status = HARNESS_STATUSES.ERROR;
      reason = `${definition.label} authentication could not be checked: ${detail}.`;
    } else if (verdict === 'unauthenticated') {
      status = HARNESS_STATUSES.NEEDS_AUTH;
      reason = auth.missing;
    }
  }
  const value = {
    ...base, status, reason, version,
    executable: found.executable,
    installationSource: found.installationSource,
    // Provider names are safe diagnostics; probe output and credentials are never returned.
    authenticatedProviders,
  };
  value.action = actionForStatus(definition, status);
  // ERROR here is a probe that did not answer (the version-probe ERROR above already
  // returns uncached). Caching it would replay a non-answer as this harness's state to
  // every launch for CACHE_MS, so only answers are cached.
  if (status !== HARNESS_STATUSES.ERROR) _probeCache.set(cacheKey, { checkedAtMs: Date.now(), value });
  return value;
}

export async function inspectAllHarnesses(options = {}) {
  const configuredPaths = options.configuredPaths || {};
  const harnesses = await Promise.all(listAgentHarnessDefinitions().map((definition) => {
    const configuredPath = configuredPaths[definition.id] || options.configuredPath || null;
    return inspectHarness(definition.id, { ...options, configuredPath });
  }));
  return {
    harnesses,
    // #7628 — `opencode-go` is included so the tier card's "Automatic" label resolves
    // to OpenCode by the same rule every other provider uses, rather than falling back
    // to a placeholder.
    defaults: Object.fromEntries(['anthropic', 'openai', 'google', 'deepseek', 'xai', 'meta', 'minimax', 'zhipu', 'custom', OPENCODE_GO_PROVIDER_ID, 'commandcode']
      .map((provider) => [provider, defaultHarnessForProvider(provider)])),
  };
}

// "OpenCode (Needs authentication) — <reason>". The status values are labels
// ("Needs authentication", "Error"), so they are quoted, never spliced into
// "is <status>" — which is how "OpenCode is needs authentication" was produced.
function describeHarnessStatus(name, inspected) {
  return `${inspected.label || name} (${inspected.status || 'Unavailable'})${inspected.reason ? ` — ${inspected.reason}` : ''}`;
}

// A refused route is one of two things. If any harness it consulted returned ERROR,
// a probe did not answer and readiness is unknown: `retryable` sends the row down the
// launch path's existing pre-registration retry (bounded backoff and attempt budget).
// Otherwise every harness answered, and the refusal is Setup Required as before.
function routeRefusal(consulted, status) {
  const described = consulted.map(([name, inspected]) => describeHarnessStatus(name, inspected)).join('; fallback ');
  if (consulted.some(([, inspected]) => inspected.status === HARNESS_STATUSES.ERROR)) {
    return { ok: false, retryable: true, reason: `Harness readiness could not be determined: ${described}`, status };
  }
  return { ok: false, reason: `Setup Required: ${described}`, status };
}

export async function resolveHarnessRoute({
  requestedHarness = 'automatic',
  fallbackHarness = null,
  provider,
  model = null,
  cwd = undefined,
  inspect = inspectHarness,
  inspectOptions = {},
} = {}) {
  const normalizedProvider = String(provider || '').trim().toLowerCase();
  const requested = String(requestedHarness || 'automatic').trim().toLowerCase();
  const automatic = defaultHarnessForProvider(normalizedProvider);
  const primary = requested === 'automatic' ? automatic : requested;
  if (!primary) {
    return { ok: false, reason: `Setup Required: no automatic harness is registered for provider ${normalizedProvider || 'unknown'}.` };
  }
  if (!harnessSupportsProvider(primary, normalizedProvider)) {
    return { ok: false, reason: `Setup Required: ${primary} is incompatible with provider ${normalizedProvider}.` };
  }
  const primaryStatus = await inspect(primary, { ...inspectOptions, provider: normalizedProvider, cwd });
  if (primaryStatus.status === HARNESS_STATUSES.READY) {
    return { ok: true, harnessId: primary, requestedHarness: requested, usedFallback: false, model, status: primaryStatus };
  }

  const fallback = String(fallbackHarness || '').trim().toLowerCase();
  if (!fallback) return routeRefusal([[primary, primaryStatus]], primaryStatus);
  if (!harnessSupportsProvider(fallback, normalizedProvider)) {
    return { ok: false, reason: `Setup Required: fallback harness ${fallback} is incompatible with provider ${normalizedProvider}.`, status: primaryStatus };
  }
  const fallbackStatus = await inspect(fallback, { ...inspectOptions, provider: normalizedProvider, cwd });
  if (fallbackStatus.status !== HARNESS_STATUSES.READY) {
    return routeRefusal([[primary, primaryStatus], [fallback, fallbackStatus]], fallbackStatus);
  }
  return { ok: true, harnessId: fallback, requestedHarness: requested, usedFallback: true, model, status: fallbackStatus };
}

export function clearHarnessProbeCache() {
  _probeCache.clear();
}
