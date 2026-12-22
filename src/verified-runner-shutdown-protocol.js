import { timingSafeEqual } from 'node:crypto';

export const VERIFIED_RUNNER_CLEANUP_PATH = '/api/internal/verified-runner-cleanup';
// A Windows process-identity probe can take more than a second under load, and
// verified termination performs one before and one after the graceful signal.
// Keep the HTTP boundary long enough for both probes and the bounded grace
// period so Electron does not kill the server before it records final evidence.
export const VERIFIED_RUNNER_CLEANUP_TIMEOUT_MS = 8_000;

function safeTokenEqual(actual, expected) {
  const actualBuffer = Buffer.from(String(actual || ''));
  const expectedBuffer = Buffer.from(String(expected || ''));
  return actualBuffer.length > 0
    && actualBuffer.length === expectedBuffer.length
    && timingSafeEqual(actualBuffer, expectedBuffer);
}

export function createVerifiedRunnerCleanupHandler({
  cleanup,
  shutdownToken = process.env.ORBIT_SERVER_SHUTDOWN_TOKEN,
  serverPid = process.pid,
  log = () => {},
} = {}) {
  if (typeof cleanup !== 'function') throw new TypeError('verified runner cleanup handler requires cleanup');
  return async function verifiedRunnerCleanupHandler(req, res) {
    const suppliedToken = req.get?.('x-orbit-shutdown-token') || req.headers?.['x-orbit-shutdown-token'];
    const expectedPid = Number(req.body?.expectedServerPid);
    if (!safeTokenEqual(suppliedToken, shutdownToken) || expectedPid !== Number(serverPid)) {
      const refusal = {
        ok: false,
        protocol: 'verified-runner-cleanup-v1',
        serverPid: Number(serverPid),
        reason: 'shutdown-client-identity-refused',
      };
      log(`[verified-ownership] shutdown-protocol-refused ${JSON.stringify(refusal)}`);
      res.status(403).json(refusal);
      return;
    }

    const label = String(req.body?.label || 'shutdown').slice(0, 80);
    try {
      const aggregate = await cleanup(label);
      const response = {
        ok: true,
        protocol: 'verified-runner-cleanup-v1',
        serverPid: Number(serverPid),
        aggregate,
      };
      log(`[verified-ownership] shutdown-protocol-response ${JSON.stringify(response)}`);
      res.status(200).json(response);
    } catch (error) {
      const failure = {
        ok: false,
        protocol: 'verified-runner-cleanup-v1',
        serverPid: Number(serverPid),
        reason: 'cleanup-handler-failed',
        error: error?.message || String(error),
      };
      log(`[verified-ownership] shutdown-protocol-failed ${JSON.stringify(failure)}`);
      res.status(500).json(failure);
    }
  };
}

export async function requestVerifiedRunnerCleanup({
  origin,
  serverPid,
  shutdownToken,
  label = 'shutdown',
  timeoutMs = VERIFIED_RUNNER_CLEANUP_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const pid = Number(serverPid);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { ok: false, protocol: 'verified-runner-cleanup-v1', reason: 'invalid-server-pid' };
  }
  if (!String(shutdownToken || '')) {
    return { ok: false, protocol: 'verified-runner-cleanup-v1', serverPid: pid, reason: 'shutdown-token-unavailable' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, protocol: 'verified-runner-cleanup-v1', serverPid: pid, reason: 'shutdown-fetch-unavailable' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, Number(timeoutMs) || VERIFIED_RUNNER_CLEANUP_TIMEOUT_MS));
  timer.unref?.();
  try {
    const response = await fetchImpl(`${origin}${VERIFIED_RUNNER_CLEANUP_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-orbit-shutdown-token': String(shutdownToken),
      },
      body: JSON.stringify({ expectedServerPid: pid, label }),
      signal: controller.signal,
    });
    let payload = null;
    try { payload = await response.json(); } catch { /* classified below */ }
    if (!response.ok || payload?.serverPid !== pid || payload?.protocol !== 'verified-runner-cleanup-v1') {
      return {
        ok: false,
        protocol: 'verified-runner-cleanup-v1',
        serverPid: pid,
        reason: payload?.reason || `cleanup-http-${response.status}`,
        response: payload,
      };
    }
    return payload;
  } catch (error) {
    return {
      ok: false,
      protocol: 'verified-runner-cleanup-v1',
      serverPid: pid,
      reason: error?.name === 'AbortError' ? 'cleanup-request-timeout' : 'cleanup-server-unreachable',
      error: error?.message || String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}
