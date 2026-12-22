// Canonical declaration for the dependency-pool owner marker. Provisioning and
// cleanup consumers import this declaration so Orbit-authored slot files cannot
// drift into a second hand-maintained filename list.

import { processStartIdentity } from './process-identity-authority.js';

export const POOL_OWNER_MARKER = '.orbit-pool-owner.json';
export const ORBIT_POOL_OWNER_WRITTEN_PATHS = Object.freeze([POOL_OWNER_MARKER]);

export function isCurrentProvisionerMarker(marker) {
  return Number(marker?.ownerPid) === process.pid && marker.ownerRole !== 'agent'
    && (!marker.ownerProcessStartedAt || marker.ownerProcessStartedAt === processStartIdentity());
}
