import {
  PROJECT_OPERATION_CAPABILITIES,
  PROJECT_OPERATION_TYPES,
} from './project-operation-types.js';

let productionHandlers = null;

function completeHandlerMap(handlers) {
  return !!handlers
    && typeof handlers === 'object'
    && PROJECT_OPERATION_TYPES.every((type) => typeof handlers[type] === 'function');
}

export function registerProductionProjectOperationHandlers(handlers) {
  if (!completeHandlerMap(handlers)) {
    const missing = PROJECT_OPERATION_TYPES.filter((type) => typeof handlers?.[type] !== 'function');
    const error = new Error(`Project operation handlers are incomplete: ${missing.join(', ')}`);
    error.code = 'project_operation_handlers_incomplete';
    error.missing = missing;
    throw error;
  }
  productionHandlers = Object.freeze({ ...handlers });
  return productionHandlers;
}

export function getProductionProjectOperationHandlers() {
  return productionHandlers;
}

export function getProductionProjectOperationReadiness() {
  const registered = productionHandlers
    ? PROJECT_OPERATION_TYPES.filter((type) => typeof productionHandlers[type] === 'function')
    : [];
  const missing = PROJECT_OPERATION_TYPES.filter((type) => !registered.includes(type));
  return Object.freeze({
    ready: missing.length === 0,
    registered: Object.freeze(registered),
    missing: Object.freeze(missing),
  });
}

export function getReadyProjectOperationCapabilities() {
  const readiness = getProductionProjectOperationReadiness();
  if (!readiness.ready) return [];
  return [...new Set(PROJECT_OPERATION_TYPES.map((type) => PROJECT_OPERATION_CAPABILITIES[type]))];
}

export function clearProductionProjectOperationHandlersForTests() {
  productionHandlers = null;
}

