import { spawn } from './managed-child-process.js';
import { spawnSync } from './instrumented-child-process.js';
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, join, resolve } from 'node:path';
import { createIncrementalPtyScanner, detectInteractivePrompt } from './pty-stream-scan-core.js';

function executableNames(id, platform = process.platform) {
  const suffixes = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  return suffixes.map(suffix => `${id}${suffix}`);
}

function executableFile(path, platform = process.platform) {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== 'win32') accessSync(path, fsConstants.X_OK);
    return true;
  } catch { return false; }
}

export function findExecutableOnPath(name, { env = process.env, platform = process.platform } = {}) {
  const pathValue = String(env.PATH || env.Path || '');
  for (const dir of pathValue.split(delimiter).filter(Boolean)) {
    for (const candidateName of executableNames(name, platform)) {
      const candidate = join(dir.replace(/^"|"$/g, ''), candidateName);
      if (executableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function versionOf(executablePath, spawnSyncImpl = spawnSync) {
  if (!executablePath) return null;
  try {
    const result = spawnSyncImpl(executablePath, ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
    if (result.status !== 0) return null;
    return String(result.stdout || result.stderr || '').trim().split(/\r?\n/)[0] || null;
  } catch { return null; }
}

function npmShimLaunch(executablePath, platform = process.platform) {
  if (platform !== 'win32' || !['.cmd', '.bat'].includes(extname(String(executablePath || '')).toLowerCase())) {
    return { command: executablePath, args: [] };
  }
  try {
    const content = readFileSync(executablePath, 'utf8');
    const match = content.match(/(?:"|')?((?:%~?dp0%?[/\\]|%CD%[/\\]|[A-Za-z]:[/\\]|[^\s"'\r\n]+[/\\])?node_modules[/\\][^\s"'\r\n]+?\.(?:js|mjs|cjs))(?:"|')?/i);
    if (!match) return { command: executablePath, args: [] };
    const baseDir = dirname(executablePath);
    const target = match[1].replace(/%~?dp0%?/gi, baseDir).replace(/%CD%/gi, baseDir);
    const entry = resolve(baseDir, target);
    if (executableFile(entry, platform)) return { command: process.execPath, args: [entry] };
  } catch { /* an unparseable shim is reported by the normal version probe */ }
  return { command: executablePath, args: [] };
}

function versionOfLaunch(command, prefixArgs = [], spawnSyncImpl = spawnSync) {
  if (!command) return null;
  try {
    // The installed Windows npm shim completed the full Command Code status/version
    // probe path in 5.6s; keep the existing native-runner 10s probe ceiling.
    const result = spawnSyncImpl(command, [...prefixArgs, '--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
    if (result.status !== 0) return null;
    return String(result.stdout || result.stderr || '').trim().split(/\r?\n/)[0] || null;
  } catch { return null; }
}

export function detectCodexCli({ configuredPath = null, env = process.env, platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  const candidates = [configuredPath, env.ORBIT_CODEX_BIN];
  if (platform === 'win32') {
    if (env.APPDATA) candidates.push(join(env.APPDATA, 'npm', 'codex.cmd'));
    if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, 'npm', 'codex.cmd'));
  } else {
    candidates.push('/usr/local/bin/codex');
    candidates.push('/opt/homebrew/bin/codex');
    candidates.push(join(homedir(), '.npm-global', 'bin', 'codex'));
    candidates.push(join(homedir(), '.local', 'share', 'npm', 'bin', 'codex'));
  }
  candidates.push(findExecutableOnPath('codex', { env, platform }));
  const executablePath = candidates.filter(Boolean).map(String).find(candidate => executableFile(candidate, platform)) || null;
  return {
    runner: 'codex',
    desktopDetected: false,
    cliDetected: Boolean(executablePath),
    executablePath,
    version: versionOf(executablePath, spawnSyncImpl),
  };
}

export function detectCodewhaleCli({ configuredPath = null, managedPath = null, env = process.env, spawnSyncImpl = spawnSync } = {}) {
  const executablePath = [configuredPath, env.ORBIT_CODEWHALE_BIN, managedPath]
    .filter(Boolean).map(String).find(candidate => executableFile(candidate, process.platform)) || null;
  return {
    runner: 'codewhale',
    desktopDetected: false,
    cliDetected: Boolean(executablePath),
    executablePath,
    version: versionOf(executablePath, spawnSyncImpl),
  };
}

export function detectGrokCli({ configuredPath = null, env = process.env, platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  const candidates = [configuredPath, env.ORBIT_GROK_BIN];
  if (platform === 'win32') {
    candidates.push(join(env.USERPROFILE || homedir(), '.grok', 'bin', 'grok.exe'));
    if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, 'grok', 'bin', 'grok.exe'));
  } else {
    candidates.push(join(homedir(), '.grok', 'bin', 'grok'));
  }
  candidates.push(findExecutableOnPath('grok', { env, platform }));
  const executablePath = candidates.filter(Boolean).map(String).find(candidate => executableFile(candidate, platform)) || null;
  return {
    runner: 'grok',
    desktopDetected: false,
    cliDetected: Boolean(executablePath),
    executablePath,
    version: versionOf(executablePath, spawnSyncImpl),
  };
}

export function defaultMuseInstallDir({ env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return null;
  return join(env.LOCALAPPDATA || join(env.USERPROFILE || homedir(), 'AppData', 'Local'), 'Programs', 'muse');
}

function museSiblingBinaryCandidates(launcherPath) {
  if (!/\.cmd$|\.bat$/i.test(String(launcherPath || ''))) return [];
  try {
    return readdirSync(dirname(launcherPath))
      .filter((name) => /^muse-bin-.*\.exe$/i.test(name))
      .sort()
      .map((name) => join(dirname(launcherPath), name));
  } catch { return []; }
}

export function detectMuseCli({ configuredPath = null, env = process.env, platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  const candidates = [];
  for (const launcher of [configuredPath, env.ORBIT_MUSE_BIN].filter(Boolean)) {
    candidates.push(...museSiblingBinaryCandidates(launcher), launcher);
  }
  if (platform === 'win32') {
    const installDir = defaultMuseInstallDir({ env, platform });
    try {
      candidates.push(...readdirSync(installDir)
        .filter((name) => /^muse-bin-.*\.exe$/i.test(name))
        .sort()
        .map((name) => join(installDir, name)));
    } catch { /* standard install directory is optional */ }
    candidates.push(join(installDir, 'muse.exe'), join(installDir, 'muse.cmd'));
  }
  candidates.push(findExecutableOnPath('muse', { env, platform }));
  const executablePath = candidates.filter(Boolean).map(String).find(candidate => executableFile(candidate, platform)) || null;
  return {
    runner: 'muse',
    desktopDetected: false,
    cliDetected: Boolean(executablePath),
    executablePath,
    version: versionOf(executablePath, spawnSyncImpl),
  };
}

export function detectCommandCodeCli({ configuredPath = null, env = process.env, platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  const candidates = [configuredPath, env.ORBIT_COMMAND_CODE_BIN];
  if (platform === 'win32') {
    for (const name of ['commandcode.cmd', 'command-code.cmd', 'commandcode.exe', 'command-code.exe']) {
      if (env.APPDATA) candidates.push(join(env.APPDATA, 'npm', name));
      if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, 'npm', name));
    }
  } else {
    candidates.push('/usr/local/bin/commandcode', '/opt/homebrew/bin/commandcode');
  }
  candidates.push(findExecutableOnPath('commandcode', { env, platform }));
  candidates.push(findExecutableOnPath('command-code', { env, platform }));
  const executablePath = candidates.filter(Boolean).map(String).find(candidate => executableFile(candidate, platform)) || null;
  const launch = npmShimLaunch(executablePath, platform);
  return {
    runner: 'commandcode',
    desktopDetected: false,
    cliDetected: Boolean(executablePath),
    executablePath,
    command: launch.command,
    commandArgs: launch.args,
    version: versionOfLaunch(launch.command, launch.args, spawnSyncImpl),
  };
}

export function defaultManagedOpenCodePath({ env = process.env, platform = process.platform } = {}) {
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA || join(env.USERPROFILE || homedir(), 'AppData', 'Local'), 'Orbit', 'runners', 'opencode', 'opencode.exe');
  }
  return join(homedir(), '.orbit', 'runners', 'opencode', 'opencode');
}

export function detectOpenCode({ configuredPath = null, managedPath = null, env = process.env, platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  const cliCandidates = [configuredPath, env.ORBIT_OPENCODE_BIN, managedPath || defaultManagedOpenCodePath({ env, platform })];
  if (platform === 'win32') {
    cliCandidates.push(join(env.USERPROFILE || homedir(), '.opencode', 'bin', 'opencode.exe'));
  } else {
    cliCandidates.push(join(homedir(), '.opencode', 'bin', 'opencode'));
  }
  cliCandidates.push(findExecutableOnPath('opencode', { env, platform }));
  const executablePath = cliCandidates.filter(Boolean).map(String).find(candidate => executableFile(candidate, platform)) || null;
  const desktopCandidates = platform === 'win32'
    ? [
        env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', '@opencode-aidesktop', 'OpenCode.exe'),
        env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'opencode-desktop', 'OpenCode.exe'),
        env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'OpenCode', 'OpenCode.exe'),
        env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'OpenCode', 'OpenCode.exe'),
        env.USERPROFILE && join(env.USERPROFILE, 'scoop', 'apps', 'opencode-desktop', 'current', 'OpenCode.exe'),
        env.ProgramFiles && join(env.ProgramFiles, 'OpenCode', 'OpenCode.exe'),
      ]
    : platform === 'darwin'
      ? ['/Applications/OpenCode.app']
      : [join(homedir(), '.local', 'share', 'applications', 'opencode.desktop')];
  return {
    runner: 'opencode',
    desktopDetected: desktopCandidates.filter(Boolean).some(existsSync),
    cliDetected: Boolean(executablePath),
    executablePath,
    version: versionOf(executablePath, spawnSyncImpl),
  };
}

export function probeOpenCodeAuth({ executablePath, env = process.env, spawnSyncImpl = spawnSync } = {}) {
  if (!executablePath) return { ok: false, reason: 'runner-missing', output: '' };
  try {
    const result = spawnSyncImpl(executablePath, ['auth', 'list'], {
      env, encoding: 'utf8', timeout: 15_000, windowsHide: true,
    });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    const empty = !output || /(?:no authenticated providers|no credentials|credentials\s*[:=]?\s*0\b)/i.test(output);
    // `probe` is the bare outcome (no output) for classifyAuthProbe, so a timed-out or
    // crashed listing is read as "unknown", never as "no credential".
    return { ok: result.status === 0 && !empty, reason: result.status === 0 && empty ? 'no-authenticated-provider' : result.status === 0 ? null : `auth-list-exit-${result.status}`, output: output.slice(-2000), probe: { status: result.status, signal: result.signal || null, error: result.error || null } };
  } catch (error) {
    return { ok: false, reason: error.message, output: '', probe: { status: null, signal: null, error } };
  }
}

export function writeManagedOpenCodeConfig({ configPath, permission, existingConfig = {}, orbitMcp = null } = {}) {
  if (!configPath) throw new Error('OpenCode managed config path is required');
  let diskConfig = {};
  if (existsSync(configPath)) {
    try {
      diskConfig = JSON.parse(readFileSync(configPath, 'utf8'));
    } catch (error) {
      throw new Error(`OpenCode managed configuration is invalid JSON: ${error.message}`);
    }
    if (!diskConfig || typeof diskConfig !== 'object' || Array.isArray(diskConfig)) {
      throw new Error('OpenCode managed configuration must contain a JSON object');
    }
  }
  const sourceConfig = {
    ...diskConfig,
    ...existingConfig,
    agent: { ...(diskConfig.agent || {}), ...(existingConfig.agent || {}) },
    mcp: { ...(diskConfig.mcp || {}), ...(existingConfig.mcp || {}) },
  };
  if (orbitMcp !== null && (!orbitMcp || typeof orbitMcp !== 'object' || Array.isArray(orbitMcp))) {
    throw new Error('OpenCode Orbit MCP configuration must be an object');
  }
  const existingMcp = sourceConfig.mcp;
  if (existingMcp !== undefined && (!existingMcp || typeof existingMcp !== 'object' || Array.isArray(existingMcp))) {
    throw new Error('OpenCode MCP configuration must be an object');
  }
  const config = {
    ...sourceConfig,
    $schema: 'https://opencode.ai/config.json',
    permission,
    agent: {
      ...(sourceConfig.agent || {}),
      build: {
        ...(sourceConfig.agent?.build || {}),
        permission,
      },
    },
    ...(orbitMcp ? { mcp: { ...existingMcp, orbit: orbitMcp } } : {}),
  };
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  const roundTrip = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!roundTrip?.permission || !roundTrip?.agent?.build?.permission || (orbitMcp && roundTrip?.mcp?.orbit?.url !== orbitMcp.url)) {
    throw new Error('OpenCode managed permission configuration did not round-trip');
  }
  return { configPath, config: roundTrip };
}

const CANARY_OUTPUT_MAX_CHARS = 64 * 1024;

export function classifyNativeHarnessCanaryFailure(output) {
  const text = String(output || '');
  const grokModel = text.match(/Couldn't set model ['"]([^'"\r\n]+)['"]:[^\r\n]*unknown model id/i);
  if (grokModel) {
    return {
      status: 'runner-model-unavailable',
      reason: `Grok rejected the selected model ${grokModel[1]}; check the models available to this CLI account before retrying. Git access was not tested`,
    };
  }
  const unsupportedModel = text.match(/The ['"]([^'"]+)['"] model is not supported when using Codex with a ChatGPT account\.?/i);
  if (unsupportedModel) {
    return {
      status: 'runner-model-unavailable',
      reason: `Codex rejected the selected model ${unsupportedModel[1]} for this ChatGPT account`,
    };
  }
  if (/run-commit-records[\\/][^\r\n]*[\\/]hooks[\\/](?:commit-msg|post-commit|pre-push)[^\r\n]*(?:Operation not permitted|Permission denied)/i.test(text)) {
    return {
      status: 'runner-runtime-load-failed',
      reason: "Orbit's launch probe could not read or execute its run hook. Check the captured output and the runner's readable hook paths.",
    };
  }
  // A copied linked-worktree probe has a small, self-contained CommonJS
  // runtime. Failing before that runtime loads says nothing about Git access;
  // keep the captured output as evidence instead of turning it into a false
  // sandbox-permission diagnosis.
  if (/(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find module)[\s\S]{0,800}(?:git-metadata-probe-|managed-child-process|test-process-termination-guard|agent-browser-preload\.cjs|orbit-agent-(?:browser|host)\.mjs)/i.test(text)
      || /managed process guard is not active|process ownership inventory unavailable \(EPERM\)/i.test(text)) {
    return {
      status: 'runner-runtime-load-failed',
      reason: "Orbit's launch probe could not initialize a required runtime component; Git access was not tested. Check the captured output and the runner's readable runtime paths.",
    };
  }
  return null;
}

function nativeHarnessCanaryPrompt(markerName, gitMetadataProbe = null) {
  if (gitMetadataProbe) {
    // Windows shells parse a quoted absolute path followed by a quoted argument
    // as a syntax error (PowerShell needs `&`, cmd differs), and the Windows
    // runner sandboxes already resolve `node` from PATH. Keep the absolute
    // runtime only where the sandbox PATH lacks it (macOS Homebrew).
    const runtime = process.platform === 'win32' ? 'node' : (gitMetadataProbe.runtimePath || 'node');
    const command = runtime === 'node' ? 'node' : JSON.stringify(runtime);
    return `Permission and Git metadata canary only. Run exactly this one shell command and no others: ${command} ${JSON.stringify(gitMetadataProbe.scriptPath)}. Do not investigate the environment and do not create the success marker yourself. Stop immediately after the command; Orbit will clean up.`;
  }
  return `Permission canary only. Create ${markerName} containing exactly ok, read it back, then run a shell command that prints ORBIT_CANARY_WRITE_OK and ORBIT_CANARY_SHELL_OK. Leave the marker file in place and stop; Orbit will remove it.`;
}

function finishNativeHarnessCanary({
  markerPath,
  output,
  result,
  timedOut = false,
  timeoutMs = 45_000,
  operatorAttentionQuestion = null,
  lastWaitingOn = null,
  gitMetadataProbe = null,
}) {
  let markerContents = null;
  try { markerContents = readFileSync(markerPath, 'utf8').trim(); } catch { /* absence is not proof of refusal */ }
  try { rmSync(markerPath, { force: true }); } catch { /* final cleanup */ }
  const markerRemoved = !existsSync(markerPath);
  let gitMetadataAvailable = !gitMetadataProbe;
  if (gitMetadataProbe) {
    // Grok 1.0.41 hides successful tool stdout in plain single-turn mode. The
    // random marker path is not in the prompt and only the probe script knows
    // it, so the exact marker is stronger evidence than narrated model output.
    try { gitMetadataAvailable = readFileSync(gitMetadataProbe.markerPath, 'utf8').trim() === 'ok'; }
    catch { gitMetadataAvailable = false; }
  }
  // The marker is written by the sandboxed script itself, so once it is present
  // the free-text refusal scan proves nothing: it matched "PowerShell" plus an
  // unrelated Git "Permission denied" warning on the same JSON line (2026-09-30).
  const markerProved = Boolean(gitMetadataProbe) && gitMetadataAvailable;
  // CLI metadata can contain permissionMode beside prompt fields. A completed
  // probe is stronger evidence than that prose, as for write/shell refusals.
  // Native queue approval and recognized live questions remain separate gates.
  const approvalRequired = !markerProved && /(?:approval\s+(?:is\s+)?required|waiting\s+for\s+(?:user\s+)?(?:confirmation|approval)|permission[^\r\n]{0,40}(?:ask|required|prompt)|tool[^\r\n]{0,40}(?:denied|not\s+approved)|not\s+approved)/i.test(output);
  const runnerFailure = markerProved ? null : classifyNativeHarnessCanaryFailure(output)
    || (!timedOut && (result.error || result.signal) ? {
      status: 'runner-process-failed',
      reason: result.error ? `Runner process failed: ${result.error.message}`
        : `Runner process terminated by ${result.signal} before completing the probe`,
    } : null);
  const writeRefused = !markerProved && /write.+(?:denied|blocked)|read-only/i.test(output);
  const shellRefused = !markerProved && /shell.+(?:disabled|denied|unavailable)/i.test(output);
  const writeObserved = gitMetadataProbe
    ? gitMetadataAvailable
    : markerContents === 'ok' && /ORBIT_CANARY_WRITE_OK/i.test(output);
  const shellObserved = gitMetadataProbe
    ? gitMetadataAvailable
    : /ORBIT_CANARY_SHELL_OK/i.test(output);
  const writesAvailable = writeRefused ? false : writeObserved ? true : null;
  const shellAvailable = shellRefused ? false : shellObserved ? true : null;
  const waitingOn = lastWaitingOn || 'harness completion (no interactive prompt detected)';
  const trustPersistenceFailure = /folder trust was not saved[\s\S]{0,120}(?:Operation not permitted|EPERM)/i.test(output);
  const attention = operatorAttentionQuestion || (trustPersistenceFailure
    ? 'Grok could not save folder trust outside the workspace-only sandbox. Record trust in the host account before retrying.'
    : null);
  const ok = Boolean(!timedOut && !attention && !trustPersistenceFailure && result.status === 0
    && writesAvailable && shellAvailable && gitMetadataAvailable && !approvalRequired);
  const reason = ok
    ? null
    : attention
      ? `Permission canary needs operator input: ${attention}`
      : timedOut
        ? `Permission canary probe timed out after ${timeoutMs}ms; last waiting on ${waitingOn}.`
        : approvalRequired
          ? 'approval-required'
          : runnerFailure?.reason
            || (!gitMetadataAvailable
              ? 'Git metadata write probe did not succeed inside the runner boundary'
              : (result.error?.message || `canary-exit-${result.status}`));
  return {
    ok,
    status: ok ? 'passed' : attention ? 'needs_input' : timedOut ? 'timed_out' : runnerFailure?.status || 'failed',
    exitCode: result.status,
    signal: result.signal || null,
    processErrorCode: result.error?.code || null,
    writesAvailable,
    shellAvailable,
    gitMetadataAvailable,
    writeRefused,
    shellRefused,
    approvalRequired,
    operatorAttentionRequired: Boolean(attention),
    operatorAttentionQuestion: attention,
    markerRemoved,
    timedOut,
    lastWaitingOn: waitingOn,
    reason,
    output: runnerFailure?.status === 'runner-runtime-load-failed' ? output : output.slice(-4000),
  };
}

function terminateCanaryChild(child, signal = 'SIGTERM') {
  if (!child?.pid) {
    try { child?.kill?.(signal); } catch { /* already exited */ }
    return Promise.resolve();
  }
  if (process.platform === 'win32') {
    return new Promise(resolveKill => {
      try {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.once('error', () => {
          try { child.kill(signal); } catch { /* already exited */ }
          resolveKill();
        });
        killer.once('close', resolveKill);
      } catch {
        try { child.kill(signal); } catch { /* already exited */ }
        resolveKill();
      }
    });
  }
  try { process.kill(-child.pid, signal); } catch {
    try { child.kill(signal); } catch { /* already exited */ }
  }
  return Promise.resolve();
}

export function runNativeHarnessCanary({
  executablePath,
  args,
  runner = null,
  cwd,
  env = process.env,
  spawnSyncImpl = spawnSync,
  markerName = '.orbit-runner-permission-canary',
  timeoutMs = 45_000,
} = {}) {
  if (!executablePath) return { ok: false, status: 'failed', reason: 'runner-missing' };
  if (!cwd || !existsSync(cwd)) return { ok: false, status: 'failed', reason: 'canary-worktree-missing' };
  const markerPath = resolve(cwd, markerName);
  try { rmSync(markerPath, { force: true }); } catch { /* pre-existing probe cleanup is best effort */ }
  const prompt = nativeHarnessCanaryPrompt(markerName);
  // OpenCode's headless `run` consumes the positional prompt and waits for EOF on
  // stdin before it exits. This canary never needs interactive input, so do not
  // leave OpenCode waiting on a pipe; runners that answer recognized prompts keep
  // the existing writable pipe.
  const headlessStdin = ['opencode', 'muse', 'commandcode'].includes(String(runner || '').trim().toLowerCase());
  const result = spawnSyncImpl(executablePath, [...(args || []), prompt], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    stdio: headlessStdin ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
  });
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  return finishNativeHarnessCanary({
    markerPath,
    output,
    result,
    timeoutMs,
    timedOut: result.error?.code === 'ETIMEDOUT',
  });
}

export function runNativeHarnessCanaryAsync({
  executablePath,
  args,
  runner = null,
  cwd,
  env = process.env,
  spawnImpl = spawn,
  terminateImpl = terminateCanaryChild,
  markerName = '.orbit-runner-permission-canary',
  timeoutMs = 45_000,
  gitMetadataProbe = null,
  promptTransport = 'argv',
} = {}) {
  if (!executablePath) return Promise.resolve({ ok: false, status: 'failed', reason: 'runner-missing' });
  if (!cwd || !existsSync(cwd)) return Promise.resolve({ ok: false, status: 'failed', reason: 'canary-worktree-missing' });
  const markerPath = resolve(cwd, markerName);
  try { rmSync(markerPath, { force: true }); } catch { /* pre-existing probe cleanup is best effort */ }
  const prompt = nativeHarnessCanaryPrompt(markerName, gitMetadataProbe);
  // Codex 0.159 `exec <prompt>` also reads stdin and waits for EOF, so an open
  // pipe holds the canary until its timeout.
  const headlessStdin = ['opencode', 'muse', 'commandcode', 'codex'].includes(String(runner || '').trim().toLowerCase());

  return new Promise(resolveResult => {
    let child = null;
    let settled = false;
    let timedOut = false;
    let output = '';
    let timeout = null;
    let forcedFinish = null;
    let operatorAttentionQuestion = null;
    let lastWaitingOn = 'harness completion (no interactive prompt detected)';
    const answeredOnceLabels = new Set();
    let promptScanOffset = 0;
    let outputSequence = 0;
    const questionScanner = createIncrementalPtyScanner({ sessionId: 'native-harness-canary' });
    let requestOperatorAttention = null;

    const append = value => {
      const chunk = Buffer.isBuffer(value) ? value.toString('utf8') : String(value || '');
      output += chunk;
      const scanEvents = questionScanner.push(chunk, ++outputSequence);
      if (output.length > CANARY_OUTPUT_MAX_CHARS) {
        const removed = output.length - CANARY_OUTPUT_MAX_CHARS;
        output = output.slice(-CANARY_OUTPUT_MAX_CHARS);
        promptScanOffset = Math.max(0, promptScanOffset - removed);
      }
      const promptWindow = output.slice(promptScanOffset);
      const recognized = detectInteractivePrompt(promptWindow);
      if (recognized?.label) {
        if (runner === 'grok' && recognized.label === 'workspace-trust-gate') {
          requestOperatorAttention?.(`Grok needs folder trust for ${cwd}. The host trust record was not accepted; check ~/.grok/trusted_folders.toml before retrying.`);
          return;
        }
        if (recognized.response && (!recognized.once || !answeredOnceLabels.has(recognized.label))) {
          if (recognized.once) answeredOnceLabels.add(recognized.label);
          promptScanOffset = output.length;
          lastWaitingOn = `harness completion after answering ${recognized.label}`;
          try {
            child?.stdin?.write?.(recognized.response);
          } catch {
            requestOperatorAttention?.(`Permission canary could not answer ${recognized.label}.`);
          }
        } else if (recognized.action === 'notify') {
          requestOperatorAttention?.(`Permission canary is waiting on ${recognized.label}.`);
        }
        return;
      }
      const pending = scanEvents.find(event => (
        event.metadata?.kind === 'question' || event.metadata?.kind === 'menu_pending'
      ) && event.metadata?.question);
      if (pending) requestOperatorAttention?.(pending.metadata.question);
    };
    const finish = result => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (forcedFinish) clearTimeout(forcedFinish);
      resolveResult(finishNativeHarnessCanary({
        markerPath,
        output,
        result,
        timedOut,
        timeoutMs,
        operatorAttentionQuestion,
        lastWaitingOn,
        gitMetadataProbe,
      }));
    };

    try {
      child = spawnImpl(executablePath, promptTransport === 'stdin' ? [...(args || [])] : [...(args || []), prompt], {
        cwd,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: headlessStdin ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      });
      // Real `ignore` stdio has no stdin stream. Keep the close explicit for
      // injected/test spawns that still expose one, so the headless contract is
      // EOF immediately after spawn in every implementation.
      if (headlessStdin) child.stdin?.end?.();
      else if (promptTransport === 'stdin') child.stdin?.end?.(`${prompt}\n`);
    } catch (error) {
      finish({ status: null, error });
      return;
    }

    requestOperatorAttention = question => {
      if (settled || operatorAttentionQuestion) return;
      operatorAttentionQuestion = String(question || '').trim() || 'Permission canary is waiting for operator input.';
      lastWaitingOn = `operator answer to: ${operatorAttentionQuestion}`;
      void Promise.resolve(terminateImpl(child, 'SIGTERM'))
        .catch(() => {})
        .finally(() => finish({ status: null, signal: 'SIGTERM' }));
    };

    child.stdout?.on?.('data', append);
    child.stderr?.on?.('data', append);
    child.once?.('error', error => finish({ status: null, error }));
    child.once?.('close', (status, signal) => finish({ status, signal }));
    timeout = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      void Promise.resolve(terminateImpl(child, 'SIGTERM')).catch(() => {});
      forcedFinish = setTimeout(() => {
        void Promise.resolve(terminateImpl(child, 'SIGKILL')).catch(() => {});
        finish({ status: null, error: new Error(`canary timed out after ${timeoutMs}ms`) });
      }, 1_000);
      forcedFinish.unref?.();
    }, timeoutMs);
    // The caller awaits this proof before a runner can launch. Keep the primary
    // timeout referenced so an injected or abruptly disconnected child cannot
    // let the event loop exit without returning a canary verdict.
  });
}
