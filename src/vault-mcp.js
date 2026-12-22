import { getSecret, getSecretStatus, listSecrets, setSecret } from './vault.js';
import { log } from './logger.js';

function requiredString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function normalizeProject(project) {
  if (project === undefined || project === null) return null;
  const value = String(project).trim();
  return value || null;
}

export function vaultEntryServiceId(service, key) {
  return `${String(service).trim()}:${String(key).trim()}`.toLowerCase();
}

function matchesVaultQuery(entry, query) {
  const service = String(entry?.service || '').toLowerCase();
  const label = String(entry?.label || '').toLowerCase();
  return service.includes(query) || label.includes(query);
}

export function createVaultSetHandler(deps = {}) {
  const listSecretsFn = deps.listSecrets || listSecrets;
  const setSecretFn = deps.setSecret || setSecret;
  const logFn = deps.log || log;

  return async function orbitVaultSet(args = {}) {
    if (!requiredString(args.service) || !requiredString(args.key) || !requiredString(args.value)) {
      return {
        error: 'missing_required_params',
        message: '"service", "key", and "value" parameters are required.',
      };
    }

    const service = String(args.service).trim();
    const key = String(args.key).trim();
    const value = String(args.value);
    const project = normalizeProject(args.project);
    const label = args.label === undefined || args.label === null ? undefined : String(args.label);
    const vaultService = vaultEntryServiceId(service, key);
    const conflict = listSecretsFn().some(entry => {
      const entryProject = normalizeProject(entry.project_id);
      return String(entry.service || '').toLowerCase() === vaultService && entryProject === project;
    });

    if (conflict) {
      return {
        error: 'entry_exists',
        message: 'Use the Orbit vault UI to edit existing entries.',
      };
    }

    const result = await setSecretFn(vaultService, value, label || `${service} ${key}`, project);
    if (result?.ok === false) {
      return { error: result.error || 'vault_write_failed' };
    }

    logFn(`[vault] MCP created secret service=${service} key=${key} project=${project || 'GLOBAL'} label=${label || ''}`);
    return { success: true, service, key, project: project || 'GLOBAL', label };
  };
}

export function createVaultSearchHandler(deps = {}) {
  const listSecretsFn = deps.listSecrets || listSecrets;
  const getSecretFn = deps.getSecret || getSecret;
  const getSecretStatusFn = deps.getSecretStatus || (deps.getSecret
    ? ((service, project) => {
        const value = getSecretFn(service, project);
        return value === null ? { status: 'not_found' } : { status: 'ok', value };
      })
    : getSecretStatus);

  return function orbitVaultSearch(args = {}) {
    if (!requiredString(args.query)) {
      return {
        error: 'missing_required_params',
        message: '"query" parameter is required.',
      };
    }

    const query = String(args.query).trim().toLowerCase();
    const matches = listSecretsFn().filter(entry => matchesVaultQuery(entry, query));
    if (matches.length !== 1) {
      return { matches };
    }

    const match = matches[0];
    const status = getSecretStatusFn(match.service, match.project_id || null);
    if (status.status === 'ok') {
      return {
        matches,
        value: status.value,
      };
    }
    if (status.status === 'disabled') {
      return {
        matches,
        value: null,
        reason: 'disabled',
        error: true,
        code: 'VAULT_DISABLED',
        message: 'Key exists but is disabled.',
      };
    }
    if (status.status === 'wrong_project_scope') {
      return {
        matches,
        value: null,
        reason: 'wrong_project_scope',
        error: true,
        code: 'VAULT_WRONG_SCOPE',
        message: 'Key exists in a different project scope.',
      };
    }
    return {
      matches,
      value: null,
      reason: 'not_found',
      error: true,
      code: 'VAULT_NOT_FOUND',
      message: 'Key not found.',
    };
  };
}

export const orbitVaultSet = createVaultSetHandler();
export const orbitVaultSearch = createVaultSearchHandler();
