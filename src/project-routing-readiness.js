export const PROJECT_ROUTING_CAPABILITY = 'project-routing-v1';

let productionParticipant = null;

export function registerProductionProjectRoutingParticipant(participant) {
  const required = ['handle', 'inspect'];
  if (!participant || required.some((name) => typeof participant[name] !== 'function')) {
    productionParticipant = null;
    const error = new Error('The project routing participant is incomplete.');
    error.code = 'routing_capability_incomplete';
    throw error;
  }
  productionParticipant = participant;
  return participant;
}

export function getProductionProjectRoutingParticipant() {
  return productionParticipant;
}

export function getProjectRoutingReadiness() {
  return Object.freeze({
    ready: productionParticipant !== null,
    capability: PROJECT_ROUTING_CAPABILITY,
  });
}

export function getReadyProjectRoutingCapabilities() {
  return productionParticipant ? [PROJECT_ROUTING_CAPABILITY] : [];
}

export function clearProductionProjectRoutingParticipantForTests() {
  productionParticipant = null;
}
