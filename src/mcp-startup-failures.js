// MCP clients write this warning to the raw CLI stream before the first model turn.
// Keep detection independent of a particular server name: a degraded toolset is
// observable evidence, not a reason to block the queue.
const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const MCP_STARTUP_FAILURE_RE = /^\s*\u26a0\ufe0f?\s*MCP client for `([^`\r\n]+)` failed to start:\s*(.+?)\s*$/u;

function stripTerminalControl(text) {
  return String(text || '')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r(?!\n)/g, '\n');
}

export function findMcpStartupFailures(text) {
  const failures = [];
  for (const line of stripTerminalControl(text).split('\n')) {
    const match = line.match(MCP_STARTUP_FAILURE_RE);
    if (!match) continue;
    failures.push({ server: match[1].trim(), reason: match[2].trim() });
  }
  return failures;
}

export function createMcpStartupFailureScanner() {
  let remainder = '';
  return {
    push(chunk) {
      const lines = (remainder + stripTerminalControl(chunk)).split('\n');
      remainder = lines.pop() || '';
      return findMcpStartupFailures(lines.join('\n'));
    },
    flush() {
      const failures = findMcpStartupFailures(remainder);
      remainder = '';
      return failures;
    },
  };
}

export const MCP_STARTUP_FALLBACK_NOTE = 'MCP startup failures are detected after launch, so this run could not receive a pre-turn fallback. On this machine, Orbit REST is available without auth at http://localhost:<port>: GET /vault, GET /vault/:service, and GET /queue/:project.';
