// #7657: observation only. File snapshots cannot prove which process rotated a
// token, or whether Claude reread it. Never promote either inference to fact.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

export function readClaudeCredentialObservation(path, { read = readFileSync } = {}) {
  try {
    const oauth = JSON.parse(read(path, 'utf8'))?.claudeAiOauth;
    const expiresAt = Number(oauth?.expiresAt);
    return {
      state: 'read',
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
      refreshIdentity: typeof oauth?.refreshToken === 'string' && oauth.refreshToken
        ? createHash('sha256').update(oauth.refreshToken).digest('hex') : null,
    };
  } catch {
    // Parse errors can contain credential bytes. Do not include their message.
    return { state: 'unavailable', expiresAt: null, refreshIdentity: null };
  }
}

export function logClaudeCredentialObservation(log, event, detail) {
  try { log(`[claude-credential-observation] ${JSON.stringify({ event, ...detail })}`); }
  catch { /* Diagnostics must not affect dispatch or recovery. */ }
}
