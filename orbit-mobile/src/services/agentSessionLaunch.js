export const MOBILE_AGENT_LAUNCH_TERMINAL_STATES = Object.freeze(new Set(['succeeded', 'refused', 'failed']));

// Measured 2026-09-10 in two phone-route fixtures: authoritative launch completion
// was deliberately held for 1,600ms and 15,050ms. Both POSTs returned an operation
// identity before the 1,500ms report and the general 15,000ms PWA request deadline.
// This is only a progress refresh cadence; Agent Session startup has no browser deadline.
export const MOBILE_AGENT_LAUNCH_POLL_INTERVAL_MS = 500;

export class MobileAgentLaunchOutcomeError extends Error {
  constructor(state, message, operation) {
    super(message);
    this.name = 'MobileAgentLaunchOutcomeError';
    this.state = state;
    this.operation = operation;
  }
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('Launch status check cancelled.'));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('Launch status check cancelled.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createMobileAgentLaunchRequestId() {
  return globalThis.crypto?.randomUUID?.()
    || `mobile-launch-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export function describeMobileAgentLaunchProgress(operation) {
  if (operation?.state === 'accepted') return 'Launch accepted. Orbit is checking the agent and preparing the Session…';
  if (operation?.state === 'starting') return `Starting the Agent Session… ${Math.max(0, Number(operation.elapsedMs) || 0)}ms elapsed`;
  if (operation?.state === 'succeeded') return 'Session started. Opening the terminal…';
  if (operation?.state === 'refused') return `Launch refused: ${operation.message || operation.reason || 'The desktop declined this Session.'}`;
  if (operation?.state === 'failed') return `Launch failed: ${operation.message || operation.reason || 'Startup stopped before the Session was registered.'}`;
  return 'Waiting for the desktop to accept the launch…';
}

/** Follow one operation identity until the authoritative launcher settles it. */
export async function waitForMobileAgentLaunch(initialOperation, readOperation, {
  pollIntervalMs = MOBILE_AGENT_LAUNCH_POLL_INTERVAL_MS,
  signal,
  onProgress = () => {},
} = {}) {
  let operation = initialOperation;
  while (operation) {
    onProgress(operation);
    if (operation.state === 'succeeded' && operation.sessionId) return operation;
    if (operation.state === 'refused' || operation.state === 'failed') {
      throw new MobileAgentLaunchOutcomeError(
        operation.state,
        describeMobileAgentLaunchProgress(operation),
        operation,
      );
    }
    if (!operation.operationId) {
      throw new MobileAgentLaunchOutcomeError(
        'failed',
        'Launch failed: Orbit did not return an operation identity the phone can follow.',
        operation,
      );
    }
    await wait(pollIntervalMs, signal);
    operation = await readOperation(operation.operationId);
  }
  throw new MobileAgentLaunchOutcomeError('failed', 'Launch failed: Orbit returned no launch state.', operation);
}
