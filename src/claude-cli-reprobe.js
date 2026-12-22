// Re-look for the Claude Code CLI while Orbit is running.
//
// Orbit resolved the CLI exactly once, at server startup. Installing Claude Code
// afterwards -- the normal order on a fresh Linux desktop: install Orbit, open
// it, then run Claude's native installer into ~/.local/bin -- left Orbit
// reporting "Claude Code not installed" (builder status, onboarding, Apollo
// fallback) until a restart, even though a queued prompt could already spawn it.
//
// While the CLI is missing this polls the async resolver (no main-thread spawn),
// stops as soon as it is found, and never runs two probes at once.
export const CLAUDE_CLI_REPROBE_INTERVAL_MS = 60_000;

export function startClaudeCliReprobe({
  resolve,
  isFound,
  onFound,
  log = () => {},
  intervalMs = CLAUDE_CLI_REPROBE_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  if (typeof resolve !== 'function' || typeof isFound !== 'function' || typeof onFound !== 'function') {
    throw new TypeError('startClaudeCliReprobe needs resolve, isFound and onFound');
  }
  let timer = null;
  let inFlight = false;
  let stopped = false;
  const stop = () => {
    stopped = true;
    if (timer !== null) { clearIntervalFn(timer); timer = null; }
  };
  const tick = async () => {
    if (stopped || inFlight) return;
    if (isFound()) { stop(); return; }
    inFlight = true;
    try {
      const path = await resolve();
      if (!stopped && path && !isFound()) {
        stop();
        await onFound(path);
        log(`[claude-cli] found Claude Code at ${path} after startup`);
      }
    } catch (err) {
      log(`[claude-cli] re-probe failed: ${err?.message || err}`);
    } finally {
      inFlight = false;
    }
  };
  timer = setIntervalFn(tick, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return { stop, tick };
}
