export const PTY_UNAVAILABLE_USER_MESSAGE = ptyUnavailableUserMessage('agent');

export function ptyUnavailableUserMessage(runner, diagnosticReason = null) {
  const normalized = String(runner || '').trim().toLowerCase();
  const agent = normalized === 'antigravity' || normalized === 'agy'
    ? 'Google agent'
    : normalized === 'claude'
      ? 'Claude'
      : normalized === 'codex'
        ? 'Codex'
        : 'agent';
  const detail = String(diagnosticReason || 'The terminal/PTY component is unavailable. Reinstall Orbit dependencies and try again.')
    .replace(/^pty-(?:load|spawn)-failed:/, '').split('\n')[0];
  const fix = /install|try again/i.test(detail) ? '' : ' Reinstall Orbit dependencies and try again.';
  return `Orbit couldn't start the agent on this PC: ${detail}${fix} The ${agent} run stopped because the terminal/PTY component is unavailable for this launch. No work ran, and Orbit did not switch to paid headless mode.`;
}

function rawErrorMessage(error) {
  if (!error) return 'unknown native error';
  return String(error?.stack || error?.message || error);
}

export function ptyUnavailableReason(phase, error) {
  const normalizedPhase = phase === 'load' ? 'load' : 'spawn';
  return `pty-${normalizedPhase}-failed:${rawErrorMessage(error)}`;
}

export function markPtyUnavailableRow({
  rowId,
  diagnosticReason,
  userReason = null,
  runner,
  outputFormat,
  markLaunchNotAccepted,
}) {
  const userMessage = ptyUnavailableUserMessage(runner, userReason || diagnosticReason);
  const terminalReason = {
    state: 'PTY_UNAVAILABLE',
    headline: userMessage,
    retryable: false,
    evidence: {
      spawnMode: null,
      ptyFallbackReason: diagnosticReason,
      runner,
      outputFormat,
    },
  };
  markLaunchNotAccepted(rowId, userMessage, {
    terminalReason,
    retryable: false,
    launchAccepted: false,
  });
  return terminalReason;
}

/**
 * Enforce the cost boundary for CLI launches. A PTY-requested run either
 * returns a PTY child or stops through onUnavailable; it can never invoke the
 * headless callback after a PTY load/spawn failure. Explicit headless runs
 * remain valid when ptyRequested is false.
 */
export async function launchCliWithPtyPolicy({
  ptyRequested,
  ptyModule,
  ptyLoadError = null,
  spawnPty,
  spawnHeadless,
  onUnavailable,
}) {
  if (!ptyRequested) {
    return {
      child: await spawnHeadless(),
      spawnMode: 'headless',
      ptyFallbackReason: null,
      stopped: false,
    };
  }

  if (!ptyModule) {
    const reason = ptyUnavailableReason('load', ptyLoadError);
    await onUnavailable({ phase: 'load', error: ptyLoadError, reason });
    return { child: null, spawnMode: null, ptyFallbackReason: reason, stopped: true };
  }

  try {
    return {
      child: await spawnPty(),
      spawnMode: 'pty',
      ptyFallbackReason: null,
      stopped: false,
    };
  } catch (error) {
    const reason = ptyUnavailableReason('spawn', error);
    await onUnavailable({ phase: 'spawn', error, reason });
    return { child: null, spawnMode: null, ptyFallbackReason: reason, stopped: true };
  }
}
