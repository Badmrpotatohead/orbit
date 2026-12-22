// This version covers both inspection and explicit release-test operations.
import { normalizeCapabilityVersions } from './linux-node-compatibility.js';

export const DISPATCH_READINESS_CAPABILITY = 'dispatch-readiness-v1';

export function supportsDispatchReadiness(node) {
  const explicitVersions = normalizeCapabilityVersions(node?.capabilityVersions);
  const capabilityVersions = Object.keys(explicitVersions).length
    ? explicitVersions
    : normalizeCapabilityVersions(node?.capabilities);
  return Number(capabilityVersions['dispatch-readiness']) >= 1;
}

export function dispatchReadinessUnsupported(node) {
  const version = node?.applicationVersion || 'unknown';
  return `Orbit ${version}: dispatch readiness is not supported by this node's version. Update Orbit on ${node?.nodeLabel || node?.nodeId || 'the node'}.`;
}
