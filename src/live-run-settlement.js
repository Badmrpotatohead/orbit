// PTY output signatures and recorded integration facts.
// Integration is observed here, never settled: the ended-run verdict belongs to
// the process-exit authority (#7849).

const ANSI_RE = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -\/]*[@-~])/g;

export function integratedLiveRunEvidence(row = {}) {
  const integratedCommit = String(row.integrated_commit_hash || '').trim();
  const attributedCommit = String(row.run_commit_hash || row.commit_verified_hash || row.reported_commit_hash || '').trim();
  const integrationMethod = String(row.integration_method || '').trim();
  if (!/^[a-f0-9]{7,64}$/i.test(integratedCommit)) return null;
  if (!/^[a-f0-9]{7,64}$/i.test(attributedCommit)) return null;
  if (!integrationMethod) return null;
  return { integratedCommit, attributedCommit, integrationMethod };
}

/**
 * Tracks the last time a PTY chunk added NEW CONTENT, as opposed to redrawing
 * content that was already on screen (Stage C2, q10754 Scenario L).
 *
 * A parked TUI is not silent. It repaints — `\r\x1b[K| working 41` every fifteen
 * seconds, or a whole-screen redraw of a screen that has not changed — and every
 * one of those chunks refreshes last_stream_activity, which is what disarmed the
 * stalled-run sweep for forty minutes on q10754. Raw chunk arrival therefore
 * cannot be the idle clock for evidence evaluation.
 *
 * The signature normalises away exactly what a repaint varies and nothing else:
 * ANSI escapes, C0 noise, carriage returns, spinner glyphs, and digits (a
 * counter ticking 41 -> 42 is the same line redrawn, not a new one). A chunk
 * whose signature is empty, or which matches one of the last `memory`
 * signatures, added no new content. Real agent output — new prose, new tool
 * lines, a completion report — never collapses onto a recent signature.
 */
export function createPtyMeaningfulOutputTracker({ memory = 8 } = {}) {
  const depth = Math.max(1, Number(memory) || 8);
  const recent = [];
  return {
    /** @returns {boolean} true when this chunk added content not recently seen. */
    observe(chunk) {
      const text = String(chunk ?? '')
        .replace(ANSI_RE, '')
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
      const signature = text
        .replace(/\r/g, '\n')
        .replace(/[⠀-⣿|/\\_—–-]+/gu, ' ')
        .replace(/\d+/g, '#')
        .replace(/\s+/g, ' ')
        .trim();
      if (!signature) return false;
      if (recent.includes(signature)) return false;
      recent.push(signature);
      while (recent.length > depth) recent.shift();
      return true;
    },
  };
}

export function contextExhaustionEvidence(raw = '') {
  const text = String(raw).replace(ANSI_RE, '');
  if (!/\b100%\s+context\s+used\b/i.test(text)) return null;
  return {
    state: 'CONTEXT_EXHAUSTED',
    headline: 'Agent stopped — context limit reached',
    detail: 'The agent used all available context and cannot continue. Review the landed work before re-running.',
  };
}
