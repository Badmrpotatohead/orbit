// Swarm settings: wake-on-note, readable and changeable from any machine.
//
// Each machine owns its own settings.swarmWakeOnNote and
// settings.swarmWakeCapPerThread, and its note waker reads them live from its own
// config (installAgentSessionNoteWaker -> loadConfig()), so a write takes effect
// without a restart. This module is the one typed contract for those two keys:
//
//   * GET  /api/swarm-settings  -> the stored values on that machine
//   * PUT  /api/swarm-settings  -> a patch carrying ONLY those two keys
//
// The same routes serve the local Settings row (requireLocalhost) and other
// machines, which reach them through the existing node workspace transport
// (desktop-operator authorization on the controller, an operator relay
// delegation verified by the receiver; see routes/workspace-node-operations.js).
// A node that does not advertise NODE_SWARM_SETTINGS_CAPABILITY predates this
// contract and is reported as needing an update, never written blindly.

// No imports: node-capabilities.js advertises the capability from here, and
// note-wake.js reads the effective values through readSwarmSettings.

export const NODE_SWARM_SETTINGS_CAPABILITY = 'node-swarm-settings-v1';
export const SWARM_SETTINGS_PATH = '/api/swarm-settings';
export const SWARM_WAKE_CAP_MIN = 0;
export const SWARM_WAKE_CAP_MAX = 50;
export const SWARM_WAKE_DEFAULT_CAP_PER_THREAD = 6;
export const SWARM_SETTINGS_KEYS = Object.freeze(['swarmWakeOnNote', 'swarmWakeCapPerThread']);

function refusal(code, error) {
  return { ok: false, code, error };
}

/**
 * Validate a swarm settings patch. Unknown keys are refused outright (never
 * dropped and partially applied), so a remote caller cannot use this command to
 * reach any other setting.
 */
export function validateSwarmSettingsPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return refusal('swarm_settings_invalid', 'Swarm settings must be an object.');
  }
  const keys = Object.keys(body);
  if (!keys.length) return refusal('swarm_settings_invalid', 'Swarm settings must change at least one value.');
  const unknown = keys.filter((key) => !SWARM_SETTINGS_KEYS.includes(key));
  if (unknown.length) {
    return refusal('swarm_settings_unknown_key', `Only ${SWARM_SETTINGS_KEYS.join(' and ')} can be changed here; refused: ${unknown.join(', ')}.`);
  }
  const value = {};
  if ('swarmWakeOnNote' in body) {
    if (typeof body.swarmWakeOnNote !== 'boolean') {
      return refusal('swarm_settings_invalid_value', 'Wake sessions on Bridge notes must be true or false.');
    }
    value.swarmWakeOnNote = body.swarmWakeOnNote;
  }
  if ('swarmWakeCapPerThread' in body) {
    const cap = body.swarmWakeCapPerThread;
    if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < SWARM_WAKE_CAP_MIN || cap > SWARM_WAKE_CAP_MAX) {
      return refusal('swarm_settings_invalid_value', `Wake limit per thread must be a whole number from ${SWARM_WAKE_CAP_MIN} to ${SWARM_WAKE_CAP_MAX}.`);
    }
    value.swarmWakeCapPerThread = cap;
  }
  return { ok: true, value };
}

/** The values the waker actually uses, read from a settings object. */
export function readSwarmSettings(settings = {}) {
  const cap = Number(settings?.swarmWakeCapPerThread);
  return {
    swarmWakeOnNote: settings?.swarmWakeOnNote === true,
    swarmWakeCapPerThread: Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : SWARM_WAKE_DEFAULT_CAP_PER_THREAD,
  };
}

function describeChange(previous, next) {
  return SWARM_SETTINGS_KEYS
    .filter((key) => previous[key] !== next[key])
    .map((key) => `${key}: ${previous[key]} -> ${next[key]}`)
    .join(', ') || 'no change';
}

/**
 * The receiving machine's service. `loadSettings` reads its config fresh;
 * `persistSettings(patch)` writes the patch through its own settings save path
 * and resolves once it is on disk and applied to the live config.
 */
export function createSwarmSettingsService({ loadSettings, persistSettings, log = () => {} } = {}) {
  if (typeof loadSettings !== 'function' || typeof persistSettings !== 'function') {
    throw new TypeError('createSwarmSettingsService requires loadSettings and persistSettings');
  }
  function read() {
    return readSwarmSettings(loadSettings());
  }
  /**
   * `actor` says who asked: { origin: 'local' | 'remote', sourceNodeId?, sourceNodeLabel? }.
   * Remote changes are always logged with the requesting node and old -> new.
   */
  async function write(body, actor = {}) {
    const checked = validateSwarmSettingsPatch(body);
    const remote = actor?.origin === 'remote';
    const who = remote
      ? `desktop operator on node ${actor.sourceNodeId || 'unknown'}${actor.sourceNodeLabel ? ` (${actor.sourceNodeLabel})` : ''}`
      : 'operator on this machine';
    if (!checked.ok) {
      if (remote) log(`[swarm-settings] REFUSED remote change from ${who}: ${checked.code}`);
      return checked;
    }
    const previous = read();
    await persistSettings(checked.value);
    const settings = read();
    log(`[swarm-settings] ${remote ? 'REMOTE' : 'LOCAL'} change by ${who}: ${describeChange(previous, settings)}`);
    return { ok: true, capability: NODE_SWARM_SETTINGS_CAPABILITY, settings, previous };
  }
  return { read, write };
}
