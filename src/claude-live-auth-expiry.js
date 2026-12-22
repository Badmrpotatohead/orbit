// One-shot live PTY observer for the exact Claude logout frame.
//
// This intentionally delegates matching to claude-auth-recovery.js so the
// live runner and the /usage probe cannot drift into separate regex lists.

import { isClaudeAuthFailureFrame } from './claude-auth-recovery.js';
import { stripClaudeUsageText } from './claude-usage-panel.js';

export const CLAUDE_AUTH_EXPIRED_MID_RUN = 'CLAUDE_AUTH_EXPIRED_MID_RUN';

export function createClaudeLiveAuthExpiryObserver({ onDetected = () => {} } = {}) {
  let pending = '';
  let detected = false;

  function observe(chunk) {
    if (detected) return null;
    // Keep raw escape sequences until a whole physical line is available, so
    // OSC titles split between PTY chunks are removed before classification.
    pending += String(chunk || '');
    const lines = pending.split(/\r\n|\r|\n/);
    pending = lines.pop() || '';
    for (const rawLine of [...lines, pending]) {
      const line = stripClaudeUsageText(rawLine).trim();
      if (!isClaudeAuthFailureFrame(line)) continue;
      detected = true;
      const observation = { state: CLAUDE_AUTH_EXPIRED_MID_RUN, line };
      onDetected(observation);
      return observation;
    }
    pending = pending.slice(-8192);
    return null;
  }

  return {
    observe,
    reset() { pending = ''; detected = false; },
    get detected() { return detected; },
  };
}

export function buildClaudeAuthExpiredMidRunTerminalReason({ line, observedAt = new Date().toISOString() } = {}) {
  return {
    state: CLAUDE_AUTH_EXPIRED_MID_RUN,
    headline: 'Claude login expired mid-run',
    observedAt,
    evidence: {
      observedAt,
      line: String(line || '').slice(-2048),
    },
  };
}
