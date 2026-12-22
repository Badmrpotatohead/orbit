// ============================================================
// Orbit — Agent Sessions availability (the kill switch)
// ============================================================
// WHAT THIS IS, AND WHAT IT IS NOT.
//
// This is a ROLLOUT control: should this process expose Agent Sessions at all? It is not
// an authority control and it is not a recorded decision. `recorded-outcomes.js` and the
// outcome matrix answer "is this agent, on this surface, proved enough to launch"; this
// module answers only whether the feature is switched on. A release toggle must never be
// able to grant authority the recorded set withholds, and it cannot: it feeds the matrix
// through `newSessionsDisabled`, which only ever subtracts.
//
// HISTORY. #6912 made this a ship switch that withheld Sessions from every packaged build
// (a missing `ORBIT_IS_PACKAGED` counted as packaged) unless `ORBIT_AGENT_SESSIONS=1` was
// set, because the feature was unfinished when audit-015 opened the launch gate. A later
// change opted the packaged server child in from server-manager's spawn env, but every
// other process — the Electron main process deciding what a WSL helper is installed with,
// a node host, a server started any other way — still resolved to OFF. #8056 made
// Sessions a released feature: available by default in every build, packaged or not.
//
// THE KILL SWITCH. `ORBIT_AGENT_SESSIONS` set to an explicit "no" value (0, false, no,
// off) withholds the feature for that process. Anything else — unset, empty, "1", or an
// unrecognised value — leaves it available. Withheld means the same three layers as
// before, all reading this one answer:
//
//   1. `mountAgentSessionRoutes` does not mount at all — there is no HTTP surface to
//      reach, so nothing can start a Session even by crafting a request.
//   2. `startAgentSession` passes `newSessionsDisabled` into the outcome matrix, so a
//      direct in-process call still refuses, with a truthful reason.
//   3. The renderer hides its entry points when the surface is absent.

/** Env values that mean an explicit "no". */
function isExplicitlyOff(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return text === '0' || text === 'false' || text === 'no' || text === 'off';
}

export const AGENT_SESSIONS_ENV_FLAG = 'ORBIT_AGENT_SESSIONS';

/**
 * Is this process allowed to expose Agent Sessions?
 *
 * @param {object}  [options]
 * @param {object}  [options.env]  environment to read; defaults to process.env
 * @returns {{ available: boolean, reason: string }}
 */
export function agentSessionsAvailability({ env = process.env } = {}) {
  if (isExplicitlyOff(env[AGENT_SESSIONS_ENV_FLAG])) {
    return { available: false, reason: `disabled-by-env:${AGENT_SESSIONS_ENV_FLAG}` };
  }
  return { available: true, reason: 'enabled' };
}

/** Convenience for call sites that only need the boolean. */
export function agentSessionsAvailable(options) {
  return agentSessionsAvailability(options).available;
}

/**
 * The line a developer sees in the server log when the feature is withheld.
 *
 * A developer whose process unexpectedly has no Agent Sessions needs to know it was the
 * kill switch rather than a broken import, and how to turn it back on.
 */
export function agentSessionsWithheldMessage(availability) {
  return `[agent-sessions] not exposed in this process (${availability.reason}). `
    + `Unset ${AGENT_SESSIONS_ENV_FLAG} to enable it.`;
}
