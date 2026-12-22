// ============================================================
// Orbit — Journey Logger + Network Event Client
// ============================================================
// journeyLog() — append-only local log at the journey log file
// fireEvent()  — fire-and-forget POST to api.sivants.com/journey/event
//
// fireEvent requires SIVANTS_API_KEY in vault. No-ops silently
// when key is absent or vault is unavailable.

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { logsDir } from './paths.js';
import { loadConfig, saveConfig } from './config.js';
import { getSecret, isVaultInitialized } from './vault.js';

export const journeyLogPath = join(logsDir, 'journey.log');

// Explicit whitelist — unknown categories are silently dropped.
const VALID_CATEGORIES = new Set([
  'boot',
  'sivants',
  'relay',
  'mcp',
  'onboarding',
  'action',
  'image-studio',
  'diagnostic',
  'tunnel',
  'vault',
  'dom-watchdog',
]);

/**
 * Append one journey event to the journey log file.
 *
 * @param {string} category  - Whitelisted category.
 * @param {string} message   - Human-readable description with optional key=value fields.
 * @param {object} [data]    - Additional key=value pairs appended after message.
 */
export function journeyLog(category, message, data = {}) {
  if (!VALID_CATEGORIES.has(category)) return;
  try {
    const ts = new Date().toISOString();
    let line = `${ts} [${category}] ${message}`;
    if (data && typeof data === 'object') {
      const pairs = Object.entries(data)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ');
      if (pairs) line += ' ' + pairs;
    }
    mkdirSync(logsDir, { recursive: true });
    appendFileSync(journeyLogPath, line + '\n', 'utf8');
  } catch {
    // Never crash the calling code path due to a logging failure
  }
}

// ── Network event client ──────────────────────────────────────────────────────

const SIVANTS_JOURNEY_API = 'https://api.sivants.com';

function _getApiKey() {
  try {
    if (!isVaultInitialized()) return null;
    return getSecret('sivants-api-key') || null;
  } catch { return null; }
}

/**
 * Get or create the journey session ID. Stored in config.settings.journey_session_id.
 * Generated once (at first fireEvent call) and persisted forever.
 */
export function getOrCreateSessionId() {
  try {
    const cfg = loadConfig();
    if (cfg.settings?.journey_session_id) return cfg.settings.journey_session_id;
    const id = randomUUID();
    const disk = loadConfig();
    if (!disk.settings) disk.settings = {};
    disk.settings.journey_session_id = id;
    saveConfig(disk);
    return id;
  } catch { return null; }
}

/**
 * Fire a journey event to api.sivants.com. Fire-and-forget — never throws.
 * No-ops silently when SIVANTS_API_KEY is absent from vault.
 *
 * @param {string} phase  - e.g. 'pre-onboarding', 'step-1', 'path-selection'
 * @param {string} event  - e.g. 'orbit_boot', 'welcome_modal_shown'
 * @param {string} [value] - optional string value
 */
export function fireEvent(phase, event, value) {
  try {
    const apiKey = _getApiKey();
    if (!apiKey) return;
    const sessionId = getOrCreateSessionId();
    if (!sessionId) return;
    const body = JSON.stringify({
      session_id: sessionId,
      phase,
      event,
      ...(value !== undefined && value !== null && { value }),
      ts: new Date().toISOString(),
    });
    fetch(`${SIVANTS_JOURNEY_API}/journey/event`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body,
    }).catch(() => {});
  } catch { /* swallow all errors — never crash the caller */ }
}
