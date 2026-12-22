import {
  extractPrePushHookFailures,
  redactGitDiagnostic,
} from './git-publish-state.js';

function firstMeaningfulPushLine(text, gateName) {
  const gateLine = /^\s*\[pre-push\]\s+.+?\.{2,}\s*FAILED\s*$/i;
  const lines = String(text || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => !/^command:\s*/i.test(line))
    .filter(line => !/^hint:\s*/i.test(line))
    .filter(line => !/^git push\b/i.test(line))
    .filter(line => !/^to\s+.+\s+$/i.test(line))
    .filter(line => !(gateName && gateLine.test(line)));
  return lines[0] || 'git push failed without a diagnostic.';
}

/**
 * Turn the result of the manual integration push into the exact two-stage
 * outcome the dashboard needs. Hook output is deliberately reduced to a gate
 * name plus its first useful line so the response and the queue row stay
 * actionable without exposing a raw credential-bearing Git transcript.
 */
export function summarizeManualIntegrationPushFailure(push = {}) {
  const raw = [
    push?.fullStderr,
    push?.stderr,
    push?.push?.stderrSummary,
    push?.statusMessage,
    push?.reason,
  ].filter(value => String(value || '').trim()).join('\n');
  const diagnostic = redactGitDiagnostic(raw || 'git push failed without a diagnostic.');
  const hookChecks = extractPrePushHookFailures({ stdout: diagnostic, stderr: diagnostic });
  const category = String(push?.push?.category || push?.category || '').trim().toLowerCase();
  const gateName = hookChecks[0] || (category === 'hook-refused' ? 'pre-push hook' : null);
  const detail = firstMeaningfulPushLine(diagnostic, gateName);
  const message = gateName
    ? `Added to master locally; push blocked by ${gateName}: ${detail}`
    : `Added to master locally; push failed: ${detail}`;
  return { gateName, detail, message };
}
