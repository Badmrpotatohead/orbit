/**
 * Start shared compute inside the running Orbit (prompt #8622). Called once by
 * startOrbit after the app exists; a failure here degrades shared compute only.
 *
 * #8623 adds the signed-in account's grants client (sivants-api /compute), the
 * grant actions whose confirmations only the native dialog can answer, and the
 * standing-share notice.
 */
import { _relaySenderIdentity, getRelayStatus, onRelayEvents, sendRelayMessage } from '../relay-client.js';
import { getSivantsNodeId } from '../multi-node.js';
import { createLauncherClient } from './launcher/client.js';
import { createComputeTokenVerifier } from './compute-token.js';
import { notifyStandingJob, requestComputeApproval } from './approval.js';
import { createComputeRuntime, getComputeRuntime, setComputeGrantActions, setComputeRuntime } from './runtime.js';
import { createComputeGrantsClient } from './grants-client.js';
import { createGrantActions } from './grant-actions.js';

export function startSharedComputeRuntime({ log = () => {} } = {}) {
  if (getComputeRuntime()) return getComputeRuntime();
  const grantsClient = createComputeGrantsClient();
  const runtime = createComputeRuntime({
    sendRelay: sendRelayMessage,
    senderIdentity: _relaySenderIdentity,
    localNodeId: () => getSivantsNodeId() || '',
    roster: () => getRelayStatus().nodes || [],
    launcher: createLauncherClient(),
    verifyToken: createComputeTokenVerifier(),
    approve: requestComputeApproval,
    grantsClient,
    notifyStanding: summary => notifyStandingJob(summary, { log }),
    log,
  });
  setComputeRuntime(runtime);
  setComputeGrantActions(createGrantActions({
    client: grantsClient,
    localNodeId: () => getSivantsNodeId() || '',
    // A share change can turn a queued job's share off; recheck now rather than at the next tick.
    onChange: () => { void runtime.enforceSharing(); },
  }));
  onRelayEvents({ onComputeMessage: (kind, msg) => runtime.dispatch(kind, msg) });
  void runtime.start()
    .then(() => { if (getRelayStatus().connected) return runtime.dispatch('relay:connected', {}); return null; })
    .catch(error => log(`[compute] shared compute start degraded: ${error?.message || error}`));
  return runtime;
}
