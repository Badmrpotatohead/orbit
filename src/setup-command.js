// ============================================================================
// Orbit — `orbit setup`: one-shot plain-Node setup (#8519)
// ----------------------------------------------------------------------------
// For someone running Orbit's server without the desktop app. In order:
//   1. report the runtime (plain Node or Electron, version, module ABI);
//   2. under plain Node, place the plain-Node better-sqlite3 addon when it is
//      missing, by calling the #8516 script's exported preparePlainNodeSqlite
//      (the only network access this command can make, and only when needed);
//   3. run the same read-only checks `orbit doctor` runs (#8509);
//   4. print the exact command that starts the server and the MCP URL to give
//      an agent.
//
// It never creates accounts, never writes config or credentials, and never
// starts a server. Under Electron it only reports. `--dry-run` makes no
// download and no write at all. Every effect is injectable for tests.
// ============================================================================

import { resolveBetterSqlite3NativeBinding } from './db-driver.js';
import { DEFAULT_ORBIT_PORT, normalizeOrbitPort } from './orbit-port.js';
import { resolveProjectOrbitMcpEndpoint } from './orbit-session-bootstrap.js';
import { readRawOrbitConfig, runDoctorCli } from './setup-status.js';

export const SETUP_STEP_IDS = Object.freeze(['runtime', 'sqlite', 'status', 'next']);
export const PLAIN_NODE_START_COMMAND_BASE = 'node src/index.js start --foreground';

async function defaultPrepareSqlite(options) {
  const { preparePlainNodeSqlite } = await import('../scripts/prepare-plain-node-sqlite.mjs');
  return preparePlainNodeSqlite(options);
}

export function describeRuntime(versions = process.versions) {
  const electron = versions?.electron || null;
  const abi = String(versions?.modules || '').trim() || null;
  const node = versions?.node || null;
  return {
    kind: electron ? 'electron' : 'node',
    electron,
    node,
    abi,
    text: electron
      ? `Electron ${electron} (its Node v${node || '?'}, module ABI ${abi || '?'})`
      : `plain Node v${node || '?'} (module ABI ${abi || '?'})`,
  };
}

/** Port the start command should use: --port, then ORBIT_PORT, then the configured port, then the default. */
export function resolveSetupPort({ portOption = null, env = process.env, rawConfig = null } = {}) {
  return normalizeOrbitPort(portOption)
    || normalizeOrbitPort(env?.ORBIT_PORT)
    || normalizeOrbitPort(rawConfig?.port)
    || DEFAULT_ORBIT_PORT;
}

export function buildNextSteps({ runtime, port, rawConfig = null, serverUp = false }) {
  const startCommand = runtime.kind === 'electron' ? 'npm start' : `${PLAIN_NODE_START_COMMAND_BASE} --port ${port}`;
  // The loopback endpoint, from the same helper `orbit doctor` matches entries against.
  const mcpUrl = resolveProjectOrbitMcpEndpoint({ _port: port });
  const configured = rawConfig ? resolveProjectOrbitMcpEndpoint({ ...rawConfig, _port: port }) : null;
  return {
    port,
    startCommand,
    mcpUrl,
    remoteMcpUrl: configured && configured !== mcpUrl ? configured : null,
    connectCommand: runtime.kind === 'electron' ? 'npm run orbit -- connect' : 'node src/index.js connect',
    serverAlreadyUp: Boolean(serverUp),
  };
}

function step(id, status, detail, extra = {}) {
  return { id, status, detail, ...extra };
}

/**
 * @returns {Promise<{ ok: boolean, exitCode: number, dryRun: boolean, reason: string|null,
 *   runtime: object, steps: object[], status: object|null, next: object|null }>}
 */
export async function runSetup({
  versions = process.versions,
  env = process.env,
  dryRun = false,
  configPath = null,
  portOption = null,
  pidInfo = null,
  isProcessAlive = () => false,
  readConfig = readRawOrbitConfig,
  resolveBinding = resolveBetterSqlite3NativeBinding,
  prepareSqlite = defaultPrepareSqlite,
  prepareOptions = {},
  sqlitePackageDir = undefined,
  runDoctor = runDoctorCli,
  doctorOptions = {},
  log = () => {},
} = {}) {
  const steps = [];
  const record = (item) => { steps.push(item); log(item); return item; };

  // 1. Runtime
  const runtime = describeRuntime(versions);
  const finish = (fields) => ({
    dryRun: Boolean(dryRun), runtime, steps, status: null, next: null, reason: null, ...fields, ok: fields.exitCode === 0,
  });
  record(step('runtime', 'ok', `Running on ${runtime.text}.`, { runtime: runtime.kind }));

  // 2. Plain-Node database module
  const packageDirOption = sqlitePackageDir === undefined ? {} : { packageDir: sqlitePackageDir };
  if (runtime.kind === 'electron') {
    record(step('sqlite', 'skipped', 'Electron loads the desktop build of the database module; setup downloads nothing under Electron.'));
  } else {
    let resolution;
    try {
      resolution = resolveBinding({ versions, env, ...packageDirOption });
    } catch (error) {
      const reason = `The database module cannot be located: ${error?.message || error}`;
      record(step('sqlite', 'failed', reason));
      return finish({ exitCode: 1, reason });
    }
    if (resolution?.source === 'node-per-abi' || resolution?.source === 'env-override') {
      record(step('sqlite', 'skipped', `The plain-Node database module is already present: ${resolution.nativeBinding}.`));
    } else {
      let result;
      try {
        result = await prepareSqlite({ ...prepareOptions, ...packageDirOption, versions, dryRun: Boolean(dryRun) });
      } catch (error) {
        result = { ok: false, status: 'error', exitCode: 1, message: error?.message || String(error) };
      }
      if (!result?.ok) {
        const reason = `Could not prepare the plain-Node database module: ${result?.message || 'unknown error'}`;
        record(step('sqlite', 'failed', reason, { prepareStatus: result?.status || 'error' }));
        return finish({ exitCode: result?.exitCode || 1, reason });
      }
      const status = result.status === 'dry-run' ? 'would-prepare'
        : result.status === 'already-present' ? 'skipped'
          : 'prepared';
      const detail = status === 'would-prepare'
        ? `The plain-Node database module is missing; setup would place it (same steps as \`npm run sqlite:plain-node\`).`
        : result.message;
      record(step('sqlite', status, detail, { prepareStatus: result.status, prepareSteps: result.steps || [] }));
    }
  }

  // 3. The same checks `orbit doctor` runs (read-only)
  let rawConfig = null;
  try { rawConfig = readConfig(configPath); } catch { rawConfig = null; }
  const port = resolveSetupPort({ portOption, env, rawConfig });
  const doctor = await runDoctor({ configPath, portOption: port, pidInfo, isProcessAlive, readConfig, ...doctorOptions });
  const checks = doctor?.result?.checks || [];
  const configCheck = checks.find((item) => item.id === 'config');
  const serverCheck = checks.find((item) => item.id === 'server');
  record(step('status', doctor?.ok ? 'ok' : 'attention', doctor?.ok
    ? 'Every required check passes.'
    : `Not finished yet: ${(doctor?.result?.requiredMissing || []).join(', ') || 'see the checks'}.`, { lines: doctor?.lines || [] }));

  // 4. What to run next
  const next = buildNextSteps({ runtime, port, rawConfig, serverUp: serverCheck?.status === 'ok' });
  record(step('next', 'ok', next.serverAlreadyUp
    ? `A server is already answering on port ${port}; give an agent ${next.mcpUrl}.`
    : `Start the server with \`${next.startCommand}\`, then give an agent ${next.mcpUrl}.`, { next }));

  // Ready = this computer can start the server. A server that is not running
  // yet, or an agent not connected yet, is what the next step is for.
  if (!configCheck || configCheck.status !== 'ok') {
    const reason = `No usable Orbit config${configPath ? ` at ${configPath}` : ''}. Run \`${runtime.kind === 'electron' ? 'npm run orbit -- init' : 'node src/index.js init'}\` first; setup does not create one.`;
    return finish({ exitCode: 1, reason, status: doctor?.result || null, next });
  }
  return finish({ exitCode: 0, status: doctor?.result || null, next });
}

const MARKS = Object.freeze({ ok: 'ok', skipped: 'skip', prepared: 'done', 'would-prepare': 'plan', attention: 'todo', failed: 'FAIL' });

export function formatSetupStep(item) {
  const lines = [`[${MARKS[item.status] || item.status}] ${item.id}: ${item.detail}`];
  if (item.id === 'sqlite' && Array.isArray(item.prepareSteps)) for (const line of item.prepareSteps) lines.push(`    ${line}`);
  if (item.id === 'status') for (const line of item.lines || []) lines.push(line ? `    ${line}` : '');
  return lines;
}

export function formatSetupSummary(outcome) {
  const lines = [''];
  if (outcome.dryRun) lines.push('Dry run: nothing was downloaded or written.');
  if (!outcome.ok) {
    lines.push(`Not ready: ${outcome.reason}`);
    return lines;
  }
  const next = outcome.next;
  const pending = outcome.steps?.some((item) => item.status === 'would-prepare');
  lines.push(pending ? 'Ready once setup runs without --dry-run.' : 'Ready.');
  if (next) {
    if (!next.serverAlreadyUp) lines.push(`Start the server:   ${next.startCommand}`);
    lines.push(`MCP URL for agents: ${next.mcpUrl}`);
    if (next.remoteMcpUrl) lines.push(`Configured remote:  ${next.remoteMcpUrl}`);
    lines.push(`Give agents access: ${next.connectCommand} (once the server is running)`);
  }
  return lines;
}

/** CLI wrapper: text lines as they happen, or one JSON document. Returns the exit code. */
export async function runSetupCli({ json = false, out = (line) => console.log(line), run = runSetup, ...options } = {}) {
  const outcome = await run({
    ...options,
    log: json ? () => {} : (item) => { for (const line of formatSetupStep(item)) out(line); },
  });
  if (json) {
    out(JSON.stringify(outcome, null, 2));
  } else {
    for (const line of formatSetupSummary(outcome)) out(line);
  }
  return outcome.exitCode;
}
