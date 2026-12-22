const LEGACY_REMOTE_DEBUGGING_KEY = 'devtoolsRemoteDebugging';

// Boot authority is independent of mutable preferences and persisted probe
// results. Unknown standalone/server boots fail closed for manual confirmation.
export function readBootCdpState(env = process.env) {
  const port = Number(env.ORBIT_BOOT_CDP_PORT);
  return Object.freeze({ active: env.ORBIT_BOOT_CDP_ACTIVE !== '0',
    port: isValidPort(port) ? port : null });
}

export function captureMainBootCdpState(commandLine) {
  const active = commandLine.hasSwitch('remote-debugging-port') || commandLine.hasSwitch('remote-debugging-pipe');
  const port = Number(commandLine.getSwitchValue('remote-debugging-port'));
  return Object.freeze({ active, port: isValidPort(port) ? port : null });
}

export function validateDevToolsDiagnostic(args = {}) {
  if (args.action === 'evaluate' || Object.hasOwn(args, 'expression')) {
    throw new Error('Agent-facing JavaScript evaluation is disabled. Use a named non-executable diagnostic.');
  }
  if (!['dom_query', 'screenshot', 'console_logs', 'network_log'].includes(args.action)) throw new Error('Unknown named DevTools diagnostic.');
  if (Object.keys(args).some(key => !['action', 'selector', 'count'].includes(key))) throw new Error('Unsupported diagnostic argument.');
  if (args.action === 'dom_query' && (typeof args.selector !== 'string' || !args.selector.trim())) throw new Error('A CSS selector is required.');
  // Retain the existing diagnostic window of 20 entries; caller input may
  // narrow it but cannot expand it or interpolate executable source.
  if (args.count !== undefined && (!Number.isInteger(args.count) || args.count < 1 || args.count > 20)) throw new Error('count must be an integer from 1 to 20.');
  return args.action;
}

export async function runDevToolsDiagnostic(client, args) {
  const action = validateDevToolsDiagnostic(args);
  if (action === 'dom_query') {
    const { root } = await client.DOM.getDocument({ depth: 0, pierce: false });
    const { nodeId } = await client.DOM.querySelector({ nodeId: root.nodeId, selector: args.selector });
    if (!nodeId) return { error: 'No matching element.' };
    const { outerHTML } = await client.DOM.getOuterHTML({ nodeId });
    // Preserve the previous HTML response cap, now using DOM protocol reads.
    return { html: outerHTML.slice(0, 20000), truncated: outerHTML.length > 20000 };
  }
  if (action === 'screenshot') {
    const { data } = await client.Page.captureScreenshot({ format: 'png', captureBeyondViewport: false });
    return { format: 'png', encoding: 'base64', data };
  }
  // A fresh connection has no retroactive network/console history. Do not
  // consult renderer globals: getters/toJSON and interpolated counts execute
  // page code. Explicitly report unavailable history without evaluating it.
  return { entries: [], note: `${action === 'console_logs' ? 'Console' : 'Network'} history is unavailable on a fresh diagnostic connection. Use Orbit server logs for recorded history.` };
}

function isRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

export function remoteDebuggingPreferredPort(value) {
  return isValidPort(value) ? value : 9222;
}

function isValidPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * Normalize the pre-settings-v2 remote-debugging preference into the runtime
 * config block. The legacy settings field is a read-model compatibility name,
 * never a second persisted source of truth.
 */
export function normalizeRemoteDebuggingConfig(config) {
  if (!isRecord(config)) return false;
  let changed = false;
  const settings = isRecord(config.settings) ? config.settings : null;
  const legacyPresent = !!settings && Object.prototype.hasOwnProperty.call(settings, LEGACY_REMOTE_DEBUGGING_KEY);
  const hasDevtools = isRecord(config.devtools);
  if (!hasDevtools && !legacyPresent) return false;
  const devtools = hasDevtools ? config.devtools : {};
  if (!isRecord(config.devtools)) {
    config.devtools = devtools;
    changed = true;
  }
  if (!Object.prototype.hasOwnProperty.call(devtools, 'remoteDebugging')) {
    devtools.remoteDebugging = legacyPresent && settings[LEGACY_REMOTE_DEBUGGING_KEY] === true;
    changed = true;
  }
  if (legacyPresent) {
    delete settings[LEGACY_REMOTE_DEBUGGING_KEY];
    changed = true;
  }
  if (devtools.remoteDebugging !== true && Object.prototype.hasOwnProperty.call(devtools, 'remoteDebuggingPortActive')) {
    delete devtools.remoteDebuggingPortActive;
    changed = true;
  }
  return changed;
}

export function getRemoteDebuggingReadModel(config) {
  const enabled = config?.devtools?.remoteDebugging === true;
  const activePort = enabled && isValidPort(config?.devtools?.remoteDebuggingPortActive)
    ? config.devtools.remoteDebuggingPortActive
    : null;
  return {
    devtoolsRemoteDebugging: enabled,
    _devtoolsActivePort: activePort,
  };
}

export function setRemoteDebuggingPreference(config, enabled) {
  normalizeRemoteDebuggingConfig(config);
  if (!isRecord(config.devtools)) config.devtools = {};
  config.devtools.remoteDebugging = enabled === true;
  if (config.devtools.remoteDebugging !== true) delete config.devtools.remoteDebuggingPortActive;
  return config;
}

export function clearRemoteDebuggingActivePort(config) {
  normalizeRemoteDebuggingConfig(config);
  if (isRecord(config.devtools)) delete config.devtools.remoteDebuggingPortActive;
  return config;
}

/**
 * Persist the active port only after the runtime seam confirms that this
 * process actually bound it. A failed probe is fail-closed and clears a stale
 * value from an earlier launch.
 */
export function recordRemoteDebuggingPortAfterBind(config, port, { bound = false } = {}) {
  normalizeRemoteDebuggingConfig(config);
  if (config.devtools?.remoteDebugging !== true || bound !== true || !isValidPort(port)) {
    if (isRecord(config.devtools)) delete config.devtools.remoteDebuggingPortActive;
    return false;
  }
  config.devtools.remoteDebuggingPortActive = port;
  return true;
}
