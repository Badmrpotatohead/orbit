// ============================================================
// Orbit — Agent Session handoff protocol settings (#7219a)
// ============================================================
// The text Orbit sends the running agent as the HANDOFF WRITE PROTOCOL when a Session
// hands off (Preferences → Agent sessions → "Handoff protocol"). Seeded from Orbit's
// canonical context/core/handoff-default.md the first time it is read, then editable
// and stored per user in ~/.orbit/agent-sessions-settings.json.
//
// This is deliberately a SEPARATE setting from what orbit_handoff embeds into an
// assembled handoff file (src/handoff.js:readHandoffDefault) — that path keeps reading
// the project's own context/core/handoff-default.md exactly as it does today. The two
// share the same precedence rule, though: a project with its own
// handoffDefaultMode:'override' file wins over this per-user setting for that
// project's Agent Sessions, same as it already wins for the chat path.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { agentSessionsSettingsPath, orbitDir } from '../paths.js';
import { readHandoffDefault, resolveCanonicalHandoffDefaultPath } from '../handoff.js';

export const DEFAULT_HANDOFF_THRESHOLD_PCT = 80;

function canonicalDefaultText() {
  const path = resolveCanonicalHandoffDefaultPath();
  if (!path) return '';
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

function readRaw() {
  try {
    const parsed = JSON.parse(readFileSync(agentSessionsSettingsPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeRaw(data) {
  mkdirSync(orbitDir, { recursive: true });
  writeFileSync(agentSessionsSettingsPath, JSON.stringify(data, null, 2), 'utf8');
}

function normalizeThreshold(value, fallback = DEFAULT_HANDOFF_THRESHOLD_PCT) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 && number < 100 ? number : fallback;
}

/**
 * Read the user's Agent Session settings, seeding `handoffProtocol` from Orbit's
 * canonical default the first time it is read. `hasOwnProperty` (not truthiness) is
 * the seeding check, so a user who deliberately saved an empty protocol is never
 * silently reseeded on the next read.
 */
export function loadAgentSessionsSettings() {
  const raw = readRaw();
  const hasProtocol = Object.prototype.hasOwnProperty.call(raw, 'handoffProtocol');
  const handoffThresholdPct = normalizeThreshold(raw.handoffThresholdPct);
  if (hasProtocol) {
    return { handoffProtocol: String(raw.handoffProtocol ?? ''), handoffThresholdPct };
  }
  const seeded = canonicalDefaultText();
  writeRaw({ ...raw, handoffProtocol: seeded, handoffThresholdPct });
  return { handoffProtocol: seeded, handoffThresholdPct };
}

export function saveAgentSessionsSettings({ handoffProtocol, handoffThresholdPct } = {}) {
  const current = loadAgentSessionsSettings();
  const next = { ...current };
  if (handoffProtocol !== undefined) next.handoffProtocol = String(handoffProtocol);
  if (handoffThresholdPct !== undefined) {
    next.handoffThresholdPct = normalizeThreshold(handoffThresholdPct, current.handoffThresholdPct);
  }
  writeRaw(next);
  return next;
}

/** "Reset to Orbit default" — restores only the protocol text, never the threshold. */
export function resetHandoffProtocolToDefault() {
  const current = loadAgentSessionsSettings();
  const handoffProtocol = canonicalDefaultText();
  writeRaw({ ...current, handoffProtocol });
  return { ...current, handoffProtocol };
}

/**
 * Resolve the handoff-write-protocol text for one project's Agent Sessions.
 *
 * Precedence: the project's own context/core/handoff-default.md
 * (handoffDefaultMode:'override') wins, exactly like orbit_handoff's chat path
 * (src/handoff.js:readHandoffDefault). Otherwise the user's per-user setting is used;
 * if the user has never customised it, Orbit's shared canonical default is read fresh.
 */
export function resolveHandoffProtocolForProject(project) {
  if (project?.handoffDefaultMode === 'override') {
    const projectDefault = readHandoffDefault(project);
    if (!projectDefault.error) {
      return { protocol: projectDefault.content, source: 'project-override', path: projectDefault.path };
    }
  }
  const settings = loadAgentSessionsSettings();
  if (settings.handoffProtocol && settings.handoffProtocol.trim()) {
    return { protocol: settings.handoffProtocol, source: 'user-setting' };
  }
  return { protocol: canonicalDefaultText(), source: 'orbit-default' };
}

/**
 * Wrap the resolved protocol text into the ONE governed message Orbit sends the
 * running agent for an Agent Session handoff. The protocol text is written for a chat
 * that reads a whole default document; this instructs the agent to reply in THIS turn,
 * with the summary only — never to call a tool, since Orbit's own route (not the
 * agent) performs the assembly via src/handoff.js.
 */
export function buildHandoffWriteMessage(protocolText) {
  const protocol = String(protocolText || '').trim();
  const instruction = 'Orbit is handing this session off to a new one. Do not call any tool for '
    + 'this. Reply now, in this message, with the session summary only: what was discussed and '
    + 'decided this session, what shipped, what is still pending, and what the next session needs '
    + 'to pick up immediately. Do not include this protocol text or any previous session history '
    + 'in your reply.';
  return protocol ? `${protocol}\n\n---\n\n${instruction}` : instruction;
}
