// ============================================================
// Orbit — What each MCP client said at initialize, kept across restarts
// ============================================================
// Orbit's MCP session table lives in memory. After a restart a client keeps
// using its old session id and Orbit re-admits it without a new initialize, so
// it no longer knows which client is on the other end or whether that client
// can show an approval form (#8566). This store keeps the two facts a later
// call needs: the client's name and version, and its elicitation capability.
//
// It holds nothing that grants anything. Internal-session status is never
// stored; it is decided from the request's own header every time. A restored
// capability only lets Orbit offer a form, which the dashboard card backs up.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export const MCP_CLIENT_SESSION_MAX_ENTRIES = 300;
export const MCP_CLIENT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const WRITE_DELAY_MS = 1000;

function cleanClientInfo(clientInfo) {
  if (!clientInfo || typeof clientInfo !== 'object') return null;
  const name = typeof clientInfo.name === 'string' ? clientInfo.name.slice(0, 200) : null;
  if (!name) return null;
  const version = typeof clientInfo.version === 'string' ? clientInfo.version.slice(0, 100) : null;
  return version ? { name, version } : { name };
}

function cleanElicitation(capabilities) {
  const elicitation = capabilities?.elicitation;
  if (!elicitation || typeof elicitation !== 'object' || Array.isArray(elicitation)) return null;
  // Only the mode names matter (form / url); their settings are not needed.
  const modes = {};
  for (const key of Object.keys(elicitation).slice(0, 10)) modes[String(key).slice(0, 40)] = {};
  return modes;
}

export function createMcpClientSessionStore({ path, now = () => Date.now(), log = () => {}, writeDelayMs = WRITE_DELAY_MS } = {}) {
  let entries = null;
  let writeTimer = null;

  function load() {
    if (entries) return entries;
    entries = new Map();
    if (!path || !existsSync(path)) return entries;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      const cutoff = now() - MCP_CLIENT_SESSION_TTL_MS;
      for (const [id, entry] of Object.entries(raw?.sessions || {})) {
        if (!entry || typeof entry !== 'object' || !(entry.savedAt > cutoff)) continue;
        entries.set(id, entry);
      }
    } catch (error) {
      log(`[client-approval] saved client details unreadable (${error?.message || error}); starting empty`);
    }
    return entries;
  }

  function writeNow() {
    writeTimer = null;
    if (!path || !entries) return;
    const sessions = {};
    for (const [id, entry] of entries) sessions[id] = entry;
    const tmp = `${path}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, sessions }), 'utf8');
      renameSync(tmp, path);
    } catch (error) {
      log(`[client-approval] could not save client details: ${error?.message || error}`);
    }
  }

  function scheduleWrite() {
    if (writeTimer || !path) return;
    writeTimer = setTimeout(writeNow, writeDelayMs);
    writeTimer.unref?.();
  }

  function remember(sessionId, { clientInfo, capabilities } = {}) {
    if (!sessionId) return;
    const map = load();
    map.delete(sessionId);
    map.set(String(sessionId), {
      clientInfo: cleanClientInfo(clientInfo),
      elicitation: cleanElicitation(capabilities),
      savedAt: now(),
    });
    // Oldest first in insertion order, so trimming from the front drops the oldest.
    while (map.size > MCP_CLIENT_SESSION_MAX_ENTRIES) map.delete(map.keys().next().value);
    scheduleWrite();
  }

  function recall(sessionId) {
    if (!sessionId) return null;
    const entry = load().get(String(sessionId));
    if (!entry || !(entry.savedAt > now() - MCP_CLIENT_SESSION_TTL_MS)) return null;
    return {
      clientInfo: entry.clientInfo || null,
      clientCapabilities: entry.elicitation ? { elicitation: entry.elicitation } : {},
    };
  }

  function flush() {
    if (writeTimer) { clearTimeout(writeTimer); writeNow(); }
  }

  return { remember, recall, flush };
}
