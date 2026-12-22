function stripAnsi(value) {
  return String(value ?? '')
    .replace(/\x1B\][\s\S]*?(?:\x07|\x1B\\)/g, '')
    .replace(/\x1B[PX^_][\s\S]*?\x1B\\/g, '')
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B[@-Z\\-_]/g, '')
    .replace(/\r/g, '');
}

function truncate(value, max = 100) {
  const text = stripAnsi(value).replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 3))}...`;
}

function usageSummary(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const total = usage.total && typeof usage.total === 'object' ? usage.total : usage;
  const input = total.input_tokens ?? usage.input_tokens;
  const output = total.output_tokens ?? usage.output_tokens;
  const thinking = total.output_tokens_details?.thinking_tokens
    ?? usage.output_tokens_details?.thinking_tokens
    ?? total.thinking_tokens
    ?? usage.thinking_tokens;
  const parts = [];
  if (input != null) parts.push(`${input} input`);
  if (output != null) parts.push(`${output} output`);
  if (thinking != null) parts.push(`${thinking} thinking`);
  return parts.length ? ` (${parts.join(' / ')})` : '';
}

// Structural scaffolding from a completion report, and the timestamped bookkeeping lines
// around it. None of these describe a failure, so none may become a failure headline.
//
// Observed on BLC 2026-07-26: #1035 exited 0 having written a well-formed report that
// said "Orbit blocked the commit because another active run owns www/app.js. Staged task
// changes were left intact." Its verdict headline became the report's own closing tag —
// "Failed: [15:16:38] </completion_report>" — because the classifier takes the LAST line
// of output. #1034's became a PASSING contrast measurement for the same reason.
// NOTES and SUMMARY are deliberately ABSENT: they are the fields that carry prose, and
// #1035's whole explanation lived in NOTES. Only label/value bookkeeping is filtered.
const REPORT_SCAFFOLD_LINE = /^(?:<\/?completion_report>|(?:STATUS|COMMIT|FILES(?:\s+CHANGED)?|TOKENS|MODEL|RUNNER|PROMPT|QUEUE\s+ROW\s+ID|DATE)\s*:)/i;

/**
 * True when a line is completion-report scaffolding or an empty/punctuation-only
 * fragment — something that can never explain why a run failed.
 */
export function isNonExplanatoryHeadlineLine(line) {
  const clean = stripAnsi(line).trim();
  if (!clean) return true;
  // \s* not \s+: a line that is only a timestamp trims to "[15:16:38]" with nothing
  // after it, and must still be recognised as carrying no explanation.
  const prefixed = clean.match(/^\[\d{2}:\d{2}:\d{2}\]\s*(?:\[[^\]]+\]\s*)?(.*)$/);
  const candidate = (prefixed ? prefixed[1] : clean).trim();
  if (!candidate) return true;
  if (REPORT_SCAFFOLD_LINE.test(candidate)) return true;
  // A bare bullet, rule, or bracket carries no explanation either.
  if (/^[-–—*=_.\s]+$/.test(candidate)) return true;
  return false;
}

/**
 * Walk backwards for the last line that could actually explain a failure, skipping
 * report scaffolding. Returns '' when the tail contains no such line — the caller then
 * falls back to the exit code or signal, which is honest, rather than quoting a tag.
 */
export function lastExplanatoryLine(tail) {
  const lines = String(tail ?? '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!isNonExplanatoryHeadlineLine(lines[i])) return lines[i];
  }
  return '';
}

export function sanitizeTerminalHeadlineLine(line) {
  const clean = stripAnsi(line).trim();
  const prefixed = clean.match(/^\[\d{2}:\d{2}:\d{2}\]\s+(?:\[[^\]]+\]\s*)?(.+)$/);
  const candidate = prefixed ? prefixed[1].trim() : clean;
  // Fall back to the de-prefixed candidate, not the raw line: a leading "[15:16:38]"
  // is log furniture and spends the headline's budget without explaining anything.
  if (!candidate || !/^[{[]/.test(candidate)) return truncate(candidate || clean, 100);
  try {
    const parsed = JSON.parse(candidate);
    const type = parsed?.type || parsed?.event?.type || '';
    if (type === 'turn.completed') return `Codex turn completed${usageSummary(parsed.usage || parsed.token_usage)}`;
    if (type === 'turn.failed') return truncate(`Codex turn failed: ${parsed.error?.message || parsed.error || parsed.message || ''}`, 100);
    if (type === 'result') return truncate(`Result: ${parsed.result || parsed.subtype || parsed.message || usageSummary(parsed.usage) || 'completed'}`, 100);
    if (type === 'message_delta') return truncate(`Claude message delta${usageSummary(parsed.usage)}`, 100);
    if (type === 'message_stop') return 'Claude message completed';
    if (type === 'stream_event' && parsed.event?.type) return sanitizeTerminalHeadlineLine(JSON.stringify(parsed.event));
    if (type === 'assistant' && Array.isArray(parsed.message?.content)) {
      const text = parsed.message.content.filter((b) => b?.type === 'text').map((b) => b.text || '').join(' ').trim();
      if (text) return truncate(`Assistant: ${text}`, 100);
      const tool = parsed.message.content.find((b) => b?.type === 'tool_use');
      if (tool) return truncate(`Assistant tool call: ${tool.name || 'tool'}`, 100);
    }
    if (type) return truncate(`${type}${usageSummary(parsed.usage || parsed.message?.usage)}`, 100);
  } catch {
    // Existing behavior for non-JSON and malformed lines is plain truncation.
  }
  return truncate(clean, 100);
}
