// ============================================================
// Orbit — shared vs isolated agent configuration, ONE rule
// ============================================================
//
// WHY THIS FILE EXISTS AT ALL.
//
// The queue runner (`getSpawnEnv` in src/server.js), the Claude usage meter and Agent
// Sessions all decide the same thing — does this Claude CLI get its own configuration
// directory? — and two copies of that rule had already drifted once (#7059). It lives here.
//
// THE RULE (#8429). Queued Claude runs, the usage meter and Agent Sessions all use the
// default ~/.claude configuration and the same login as a normal terminal, on Windows,
// Linux and macOS. Orbit clears inherited config overrides and OAuth env tokens. It never
// opens, copies or changes the operator's credentials file. The Claude CLI owns renewal.
//
// WHY A COPY WAS THE BUG. #3880 mirrored the operator's credentials file into the isolated
// directory before every spawn. A Claude refresh token is single-use and rotates, so two
// FILES holding one token chain cannot both stay valid: whichever renews first strands the
// other. Measured 2026-10-02 (Claude Code 2.1.281, Windows): 31 processes sharing ONE
// credentials file, all forced to renew at once, produced 0 auth failures, and a running
// process rereads the file and renews from the latest token on disk. Processes sharing one
// file coordinate safely; two files holding one chain caused the logouts. #7936's separate
// Orbit login replaced the mirror but left three independent sign-ins. Sharing the default
// configuration removes that split without copying credentials. Existing Orbit config
// directories are left untouched. Shared launches also load the operator's settings,
// global CLAUDE.md, plugins and MCP servers; launch arguments must name the routed model.

import { existsSync, readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mcpPreallowableReadToolNames } from './mcp-tool-effects.js';

/** Legacy directory, used only by the explicit isolation debug override. */
export const ORBIT_CLAUDE_CONFIG_DIR_NAME = 'claude-spawn-config';

/** The debug override, kept at its historical name so existing muscle memory still works. */
export const FORCE_ISOLATED_ENV_VAR = 'ORBIT_CLAUDE_FORCE_ISOLATED_CONFIG';

/**
 * Where each runner keeps its credential, and whether a directory override can move it.
 *
 * `credentialKind` is the load-bearing field, and it is the lesson audit-038 paid for: a
 * file-based isolation proof is only valid for a CLI that keeps its credential in a FILE.
 * AGY does not — its credential is in the OS keyring and survived HOME, USERPROFILE,
 * APPDATA and LOCALAPPDATA all being redirected — so for AGY isolation is not a weak
 * mechanism, it is the wrong kind of mechanism.
 *
 * Paths are the ones each audit-038 probe watched the CLI actually consult, not paths read
 * out of documentation.
 */
export const RUNNER_CREDENTIAL_MODEL = Object.freeze({
  claude: Object.freeze({
    label: 'Claude Code', vendor: 'Anthropic',
    credentialKind: 'file',
    // Claude Code 2.1+ stores OAuth in the default config path / OS keychain rather than
    // here. Absence therefore does NOT mean "signed out"; it means the credential is
    // somewhere an isolated directory would not see, which is exactly the case where
    // isolating produces a logged-out Session beside a logged-in terminal.
    credentialFile: ['.claude', '.credentials.json'],
    // Where the CLI keeps this computer's configuration when NOTHING is overridden. Needed
    // because a shared Session's capture-admission gate and conversation capture must read
    // the directory the child will actually use, not an isolated one it was never given.
    configDirRoot: ['.claude'],
    // Variables that can BE this runner's credential. Not the same list as the
    // neutralisation list: that one is about who pays, this one is about whether the
    // Session has any login at all once the neutralisation has run.
    envCredentialVars: Object.freeze(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']),
    configDirEnv: Object.freeze(['CLAUDE_CONFIG_DIR']),
    alsoClearWhenShared: Object.freeze(['CLAUDE_CODE_OAUTH_TOKEN']),
    evidence: 'in operation (CLAUDE_CONFIG_DIR); queue-runner path in src/server.js',
  }),
  codex: Object.freeze({
    label: 'Codex CLI', vendor: 'OpenAI',
    credentialKind: 'file',
    credentialFile: ['.codex', 'auth.json'],
    configDirRoot: ['.codex'],
    envCredentialVars: Object.freeze(['OPENAI_API_KEY', 'OPENAI_CODEX_ACCESS_TOKEN', 'CODEX_ACCESS_TOKEN']),
    configDirEnv: Object.freeze(['CODEX_HOME']),
    alsoClearWhenShared: Object.freeze([]),
    evidence: 'audit-038-codex: `codex doctor` names the isolated auth.json and reports no credential',
  }),
  grok: Object.freeze({
    label: 'Grok CLI', vendor: 'xAI',
    credentialKind: 'file',
    credentialFile: ['.grok', 'auth.json'],
    configDirRoot: ['.grok'],
    envCredentialVars: Object.freeze(['XAI_API_KEY', 'GROK_API_KEY']),
    configDirEnv: Object.freeze(['GROK_HOME']),
    alsoClearWhenShared: Object.freeze([]),
    evidence: 'audit-038-grok: `grok du` reports the isolated tree and auth.json lives inside it',
  }),
  opencode: Object.freeze({
    label: 'OpenCode', vendor: 'multiple (user-configured provider)',
    credentialKind: 'file',
    credentialFile: ['.local', 'share', 'opencode', 'auth.json'],
    configDirRoot: ['.local', 'share', 'opencode'],
    // OpenCode reads a provider key straight from the environment and lists it beside its
    // stored credentials, so any of these alone is a working login for it.
    envCredentialVars: Object.freeze(['OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']),
    // OpenCode is the one runner whose isolation needs four variables, because it follows
    // the XDG base directories rather than a single home override.
    configDirEnv: Object.freeze(['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']),
    alsoClearWhenShared: Object.freeze([]),
    evidence: 'audit-038-opencode: `opencode auth list` names the isolated auth.json; 1 credential real, 0 isolated',
  }),
  codewhale: Object.freeze({
    label: 'CodeWhale', vendor: 'DeepSeek',
    credentialKind: 'file',
    // MEASURED #7059. audit-038-codewhale left the `store` layer as an open question,
    // because it is keyring-shaped and was empty on the probe machine. It is not a keyring:
    // `codewhale auth status` calls it "file-based", and a key written under an isolated
    // CODEWHALE_HOME landed at <isolated>/secrets/secrets.json while the real home
    // continued to report the same provider `missing` and grew no secrets directory.
    credentialFile: ['.codewhale', 'secrets', 'secrets.json'],
    configDirRoot: ['.codewhale'],
    // MEASURED: on the probe machine CodeWhale's ONLY credential is DEEPSEEK_API_KEY,
    // routed through `env`. `codewhale auth list` with it cleared reports every provider
    // `missing`. That is why credential availability cannot be read off the model alone.
    envCredentialVars: Object.freeze(['DEEPSEEK_API_KEY', 'NVIDIA_API_KEY', 'NVIDIA_NIM_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'XAI_API_KEY', 'ANTHROPIC_API_KEY']),
    configDirEnv: Object.freeze(['CODEWHALE_HOME']),
    alsoClearWhenShared: Object.freeze([]),
    evidence: 'audit-039 §4: store layer is file-based and follows CODEWHALE_HOME (positive and negative control)',
  }),
  antigravity: Object.freeze({
    label: 'AGY', vendor: 'Google',
    // DISPROVED, not unknown. See audit-038-antigravity: an isolated home with HOME,
    // USERPROFILE, APPDATA and LOCALAPPDATA all redirected still logged
    // "ChainedAuth: authenticated via keyring" as the operator's real account.
    credentialKind: 'os-keyring',
    credentialFile: null,
    // The credential is not here, but conversation state is. Keeping the shared data root
    // in the same per-runner model lets launch and post-launch capture make one isolation
    // decision instead of teaching capture a second, drifting home-directory table.
    configDirRoot: ['.gemini', 'antigravity-cli'],
    // None: the keyring is not reachable from, or removable by, the environment.
    envCredentialVars: Object.freeze([]),
    configDirEnv: Object.freeze([]),
    // MEASURED #7081, and deliberately NOT in `configDirEnv` above.
    //
    // audit-038 disproved relocating AGY's CREDENTIAL, which is in the OS keyring. That
    // finding was then read as "no configuration-home variable exists", and the parity
    // row for normal CLI configuration was recorded UNSUPPORTED_UPSTREAM on it. Those are
    // different places for this runner: its CONFIGURATION is on disk at ~/.gemini (shared
    // with the Gemini CLI), and redirecting HOME and USERPROFILE moves it — measured at 53
    // entries seeded into a fresh home while the operator's real ~/.gemini was unchanged.
    // None of GEMINI_CONFIG_DIR, GEMINI_HOME, GEMINI_DIR, ANTIGRAVITY_HOME or
    // ANTIGRAVITY_CONFIG_DIR does anything at all.
    //
    // WHY IT CANNOT GO IN `configDirEnv`: that field is not documentation. A SHARED
    // Session runs `applyConfigIsolationEnv`, which DELETES every name in it from the
    // child's environment — deleting HOME and USERPROFILE would hand the CLI a process
    // with no home directory. The field is only safe for variables that exist to point at
    // a config directory and nothing else, and HOME is not one of those.
    configHomeRedirect: Object.freeze(['HOME', 'USERPROFILE']),
    alsoClearWhenShared: Object.freeze([]),
    evidence: 'audit-038-antigravity: CREDENTIAL relocation DISPROVED (OS keyring). #7081: CONFIGURATION at ~/.gemini does follow HOME/USERPROFILE — 53 entries seeded, real store unchanged',
  }),
});

/**
 * Runner ids reach this module from three directions and one of them uses a different
 * spelling: the recorded sets say `claude`, the launch path and the agent picker say
 * `claude-code`. Normalising here rather than at each call site is deliberate — a caller
 * that forgot would silently get the unknown-runner branch, which shares the login and
 * says the account is unknown. That fails safe, but it fails quietly, and quiet is the
 * property this whole file exists to remove.
 */
export function normaliseRunnerId(runnerId) {
  const id = String(runnerId || '').trim().toLowerCase();
  if (id === 'claude-code') return 'claude';
  if (id === 'agy') return 'antigravity';
  return id;
}

export function runnerCredentialModel(runnerId) {
  return RUNNER_CREDENTIAL_MODEL[normaliseRunnerId(runnerId)] || null;
}

/** Sign in through the same interactive CLI the operator uses in a normal terminal. */
export const CLAUDE_SIGN_IN_MESSAGE = 'Claude Code is logged out. Open a normal terminal, run claude, then /login. Orbit uses the same login as your terminal.';

/**
 * THE decision. One rule, both callers.
 *
 * @returns {{
 *   runnerId: string, label: string, vendor: string,
 *   credentialKind: string, isolationPossible: boolean, isolationMechanism: string|null,
 *   credentialPath: string|null, credentialPresent: boolean,
 *   forced: boolean, isolate: boolean, mode: string, reason: string,
 *   expectSignIn: boolean, reusesExistingLogin: boolean
 * }}
 */
export function resolveConfigIsolation({
  runnerId = 'claude',
  homeDir = homedir(),
  env = {},
  fs = { existsSync },
  platform = process.platform,
} = {}) {
  const id = normaliseRunnerId(runnerId);
  const model = runnerCredentialModel(id);
  if (!model) {
    // An unrecorded runner gets the conservative answer, and it is conservative in the
    // direction that cannot damage anything: do not isolate on a guess, do not copy
    // anything, and say the account is unknown so nothing above this claims otherwise.
    return Object.freeze({
      runnerId: id, label: id || '(unknown)', vendor: 'unknown',
      credentialKind: 'unknown', isolationPossible: false, isolationMechanism: null,
      credentialPath: null, credentialPresent: false, sharedConfigDir: null,
      // Present and empty rather than absent: `applyConfigIsolationEnv` iterates these, and
      // a missing field would turn "Orbit does not know this agent" into a crash at launch.
      configDirEnv: Object.freeze([]), alsoClearWhenShared: Object.freeze([]),
      forced: false, isolate: false,
      mode: 'shared-unknown-runner',
      reason: 'Orbit has no recorded credential model for this agent, so it cannot claim an isolated configuration.',
      expectSignIn: false, reusesExistingLogin: true,
    });
  }

  const isolationPossible = model.credentialKind === 'file' && model.configDirEnv.length > 0;
  const credentialPath = model.credentialFile ? join(homeDir, ...model.credentialFile) : null;
  const sharedConfigDir = model.configDirRoot ? join(homeDir, ...model.configDirRoot) : null;
  // Existence only. The operator's file is never opened here.
  let credentialPresent = false;
  try { credentialPresent = Boolean(credentialPath) && fs.existsSync(credentialPath); } catch { credentialPresent = false; }

  const forced = env?.[FORCE_ISOLATED_ENV_VAR] === '1';

  // Production Claude launches share the terminal configuration on every platform.
  let isolate;
  let mode;
  let reason;
  if (!isolationPossible) {
    isolate = false;
    mode = 'shared-isolation-impossible';
    reason = model.credentialKind === 'os-keyring'
      ? `${model.label} keeps its credential in the operating system keyring, which no environment variable relocates. A Session runs on the login already on this computer; claiming otherwise would be false.`
      : `Orbit has no proved way to give ${model.label} its own configuration, so a Session runs on the login already on this computer.`;
  } else if (forced) {
    // Deliberately AFTER the impossibility check: the override forces isolation, it cannot
    // conjure a mechanism that does not exist.
    isolate = true;
    mode = 'isolated-debug-override';
    reason = `${FORCE_ISOLATED_ENV_VAR}=1 is set, so this Session is isolated for debugging regardless of what the credential state would otherwise choose.`;
  } else if (id === 'claude') {
    isolate = false;
    mode = 'shared-existing-login';
    reason = 'Claude Code uses the default configuration and the same login as your terminal. Sign in with claude in a normal terminal (/login).';
  } else if (!credentialPresent) {
    // The macOS keychain rule. The credential is somewhere an isolated directory will not
    // see — the OS keychain, or the CLI's default config — so isolating would produce a
    // signed-out runner beside a signed-in terminal.
    isolate = false;
    mode = 'shared-existing-login';
    reason = `${model.label} keeps this computer's login somewhere an isolated directory would not see it. The Session reuses that login rather than starting signed out.`;
  } else {
    // File credential present, schema unknown to Orbit. Reuse the store the terminal uses;
    // nothing is copied.
    isolate = false;
    mode = 'shared-existing-login';
    reason = `The Session reuses the ${model.label} login already on this computer. Orbit does not copy that credential, so nothing it does can sign your terminal out.`;
  }

  return Object.freeze({
    runnerId: id,
    label: model.label,
    vendor: model.vendor,
    credentialKind: model.credentialKind,
    isolationPossible,
    isolationMechanism: isolationPossible ? model.configDirEnv.map((n) => `env:${n}`).join(',') : null,
    configDirEnv: model.configDirEnv,
    alsoClearWhenShared: model.alsoClearWhenShared,
    credentialPath,
    credentialPresent,
    sharedConfigDir,
    forced,
    isolate,
    mode,
    reason,
    // Debug isolation is not an operator sign-in workflow.
    expectSignIn: isolate && id !== 'claude',
    reusesExistingLogin: !isolate,
  });
}

/**
 * The Claude half of every Orbit-launched subscription environment: queued runs
 * (`getSpawnEnv`) and the usage meter. Mutates `env` in place.
 *
 * Uses the default configuration without opening credentials or changing any files.
 * The historical debug override only redirects the child; it never seeds a directory.
 */
export function applyOrbitClaudeConfig(env, { orbitDir, homeDir = homedir(), isolationEnv = process.env, fs = null, platform = process.platform } = {}) {
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  const decision = resolveConfigIsolation({ runnerId: 'claude', homeDir, env: isolationEnv, fs: fs || { existsSync }, platform });
  const configDir = decision.isolate ? join(orbitDir, ORBIT_CLAUDE_CONFIG_DIR_NAME) : null;
  applyConfigIsolationEnv(env, decision, configDir);
  return { isolated: decision.isolate, configDir };
}

function validMcpConnectorName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value);
}

function claudeAllowRules(connectorName) {
  if (!validMcpConnectorName(connectorName)) return [];
  return mcpPreallowableReadToolNames()
    .map((toolName) => `mcp__${connectorName}__${toolName}`)
    .sort();
}

function writeIsolatedJson(filePath, value, nodeFs) {
  const temporary = `${filePath}.${process.pid}.tmp`;
  nodeFs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  nodeFs.renameSync(temporary, filePath);
}

/**
 * Merge only the derived Orbit read rules into the agent-owned isolated Claude
 * settings. No connector name means no write: callers must discover the name
 * from the MCP configuration the Session actually launches with.
 */
export function mergeClaudeOrbitReadPermissions(isolatedDir, orbitMcpConnectorName, { fs = null } = {}) {
  const nodeFs = fs || { existsSync, readFileSync, mkdirSync, renameSync, writeFileSync, join };
  const rules = claudeAllowRules(orbitMcpConnectorName);
  if (!isolatedDir || rules.length === 0) return { changed: false, reason: 'orbit-mcp-connector-unavailable', count: 0 };
  const path = nodeFs.join(isolatedDir, 'settings.json');
  try {
    const text = nodeFs.existsSync(path) ? nodeFs.readFileSync(path, 'utf8') : '';
    const settings = text.trim() ? JSON.parse(text) : {};
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings root must be an object');
    const permissions = settings.permissions == null ? {} : settings.permissions;
    if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) throw new Error('permissions must be an object');
    const allow = permissions.allow == null ? [] : permissions.allow;
    if (!Array.isArray(allow) || !allow.every((rule) => typeof rule === 'string')) throw new Error('permissions.allow must be an array of strings');
    const merged = [...new Set([...allow, ...rules])];
    const changed = merged.length !== allow.length;
    if (changed || !nodeFs.existsSync(path)) {
      nodeFs.mkdirSync(isolatedDir, { recursive: true });
      writeIsolatedJson(path, { ...settings, permissions: { ...permissions, allow: merged } }, nodeFs);
    }
    return { changed, reason: changed ? 'orbit-read-rules-merged' : 'orbit-read-rules-current', count: rules.length, path };
  } catch (error) {
    return { changed: false, reason: `permission-seed-failed:${error?.code || 'invalid-settings'}`, count: 0 };
  }
}

/** Add exactly one Claude Code allow rule after the human chose that action. */
export function addClaudeIsolatedAllowRule(isolatedDir, toolName, { fs = null } = {}) {
  const nodeFs = fs || { existsSync, readFileSync, mkdirSync, renameSync, writeFileSync, join };
  const rule = String(toolName || '').trim();
  if (!isolatedDir || !/^mcp__[A-Za-z0-9_-]+__orbit_[A-Za-z0-9_]+$/.test(rule)) {
    return { ok: false, reason: 'not-an-orbit-mcp-tool' };
  }
  const path = nodeFs.join(isolatedDir, 'settings.json');
  try {
    const text = nodeFs.existsSync(path) ? nodeFs.readFileSync(path, 'utf8') : '';
    const settings = text.trim() ? JSON.parse(text) : {};
    const permissions = settings.permissions == null ? {} : settings.permissions;
    const allow = permissions.allow == null ? [] : permissions.allow;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)
      || !permissions || typeof permissions !== 'object' || Array.isArray(permissions)
      || !Array.isArray(allow) || !allow.every((entry) => typeof entry === 'string')) throw new Error('settings permissions are invalid');
    if (!allow.includes(rule)) {
      nodeFs.mkdirSync(isolatedDir, { recursive: true });
      writeIsolatedJson(path, { ...settings, permissions: { ...permissions, allow: [...allow, rule] } }, nodeFs);
    }
    return { ok: true, path, rule };
  } catch (error) {
    return { ok: false, reason: `permission-rule-write-failed:${error?.code || 'invalid-settings'}` };
  }
}

/**
 * Will this Session actually HAVE a login once the environment has been cleaned?
 *
 * FOUND IN REVIEW OF #7059, and it is the failure condition of this very prompt in its
 * converse form. `resolveConfigIsolation` answers a question about the credential MODEL —
 * where this CLI keeps its credential, and whether a directory override moves it. The
 * launch screen reports the credential STATE. Those came apart on the probe machine:
 *
 *   - CodeWhale's model is correctly "file-based", and `CODEWHALE_HOME` correctly
 *     relocates it. But this operator has no CodeWhale file credential at all —
 *     `~/.codewhale/` has no `secrets/` directory. Its ONLY credential is
 *     `DEEPSEEK_API_KEY`, from the shell.
 *   - `NEUTRALISED_SESSION_ENV` strips `DEEPSEEK_API_KEY`, correctly, because an inherited
 *     provider key is the silent-billing and silent-vendor-switch hole.
 *   - So the Session removed the only credential that login consisted of, and then told
 *     the user "no separate sign-in is needed". Measured: `DEEPSEEK_API_KEY= codewhale
 *     auth list` reports every provider `missing`. The Session would have started with
 *     zero providers behind a screen promising a working login.
 *
 * Both halves were right on their own, which is exactly why this needed a check that sees
 * both. The stripping is NOT the thing to fix — it stays. What has to change is that a
 * credential satisfied only by a variable that is about to be removed does not count as a
 * credential, and the disclosure has to say so, including which key was removed and why.
 * Silently stripping it and then claiming no sign-in is needed is worse than either alone.
 */
export function credentialAvailability({ decision, envBefore = {}, envAfter = {} } = {}) {
  const empty = Object.freeze({
    hasCredential: false, sources: Object.freeze([]),
    neutralisedCredentialVars: Object.freeze([]), reason: 'no-decision',
  });
  if (!decision) return empty;
  const model = runnerCredentialModel(decision.runnerId);
  const envVars = model?.envCredentialVars || [];
  const set = (env, name) => env?.[name] !== undefined && env?.[name] !== '';

  const sources = [];
  // A keyring credential is not reachable from the environment, so nothing Orbit strips
  // can take it away. AGY's Session really does have the operator's login.
  if (decision.credentialKind === 'os-keyring') sources.push('os-keyring');
  if (decision.credentialPresent) sources.push('file');
  for (const name of envVars) if (set(envAfter, name)) sources.push(`env:${name}`);

  // Only report a removal that MATTERED — a key the operator had, that is a credential for
  // THIS runner, and that Orbit took away.
  const neutralisedCredentialVars = envVars.filter((name) => set(envBefore, name) && !set(envAfter, name));

  const hasCredential = sources.length > 0;
  return Object.freeze({
    hasCredential,
    sources: Object.freeze(sources),
    neutralisedCredentialVars: Object.freeze(neutralisedCredentialVars),
    reason: hasCredential
      ? `satisfied-by:${sources.join(',')}`
      : (neutralisedCredentialVars.length ? 'only-credential-was-neutralised' : 'no-credential-on-this-computer'),
  });
}

/**
 * Apply the decision to an environment object, in place.
 *
 * Sharing means DELETING the override rather than leaving whatever the operator's shell
 * happened to hold: a stray CLAUDE_CONFIG_DIR inherited from the shell would point the
 * Session at a third directory that is neither the isolated one nor the real login, which
 * is the worst of the three outcomes and the hardest to notice.
 */
export function applyConfigIsolationEnv(env, decision, isolatedDir) {
  if (!decision) return env;
  if (decision.isolate && isolatedDir) {
    for (const name of decision.configDirEnv) {
      // OpenCode's four XDG roots each get their own subdirectory, exactly as the
      // audit-038 probe drove them; a single shared value would collide caches with data.
      env[name] = name.startsWith('XDG_')
        ? `${isolatedDir}/${name.replace(/^XDG_/, '').replace(/_HOME$/, '').toLowerCase()}`
        : isolatedDir;
    }
  } else {
    for (const name of [...decision.configDirEnv, ...decision.alsoClearWhenShared]) delete env[name];
  }
  return env;
}
