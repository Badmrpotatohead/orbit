import { getWindowsProcessIdentity } from './windows-process-inspector-client.js';
import {
  PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS,
  setProcessInspectionInvalidator,
} from './process-identity-authority.js';
import { invalidateWindowsProcessInspection } from './windows-process-inspector-client.js';

setProcessInspectionInvalidator(invalidateWindowsProcessInspection);

// The budget is resolved by the authority (resolveProcessIdentityProbeTimeoutMs)
// and passed in, so it widens under load. This default exists only for a direct
// call; it names the shared constant rather than a second literal 5_000, which
// is how the two platform modules drifted into owning the number in the first
// place.
//
// `forceRefresh` must be forwarded, not dropped. The caller that sets it is the
// four-attempt retry in verified-process-runtime, whose own comment says the
// retry exists so a failed probe is re-asked rather than re-read. Skipping only
// the authority's cache did not achieve that here: the inspector client keeps
// its OWN negative cache for 2s -- longer than the entire 750ms retry window --
// so attempts 2-4 were served the first failed answer without the inspector
// running again (measured: four attempts, one query served, three cache hits).
// A launch therefore had one chance, and a child that was alive and already
// working was refused on it.
export async function inspectWindowsProcessStart(pid, {
  timeoutMs = PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS,
  forceRefresh = false,
  inspectImpl = getWindowsProcessIdentity,
} = {}) {
  try {
    const row = await inspectImpl(pid, { timeoutMs, ...(forceRefresh ? { cache: false } : {}) });
    if (!row) return { ok: false, reason: 'not-found' };
    if (!row.startedAt) return { ok: false, reason: 'unreadable-identity' };
    return { ok: true, startedAt: row.startedAt, source: 'windows-process-inspector' };
  } catch (error) {
    // The code alone says a class of failure; the detail says which one actually
    // happened (e.g. the exact non-JSON line a malformed helper response carried).
    const code = error?.code || 'inspection-failure';
    return { ok: false, reason: error?.detail ? `${code}:${error.detail}` : code };
  }
}
