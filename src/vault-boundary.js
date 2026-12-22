import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logsDir } from './paths.js';
import { getVaultRedactionEntries, setVaultRedactionEntries } from './vault-redaction.js';

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
let redactionCacheInitialized = false;

export function vaultRedactionEntriesFromData(data) {
  return Object.entries(data?.secrets || {}).map(([entryKey, entry]) => ({
    service: String(entry?.service || entryKey.split('::project::')[0] || entryKey).toLowerCase(),
    value: typeof entry?.key === 'string' ? entry.key : '',
  }));
}

export function refreshVaultRedactionCache(loadVault, { force = false } = {}) {
  if (!force && redactionCacheInitialized) return getVaultRedactionEntries().length;
  if (typeof loadVault !== 'function') return getVaultRedactionEntries().length;
  const data = loadVault();
  const count = setVaultRedactionEntries(vaultRedactionEntriesFromData(data));
  redactionCacheInitialized = true;
  return count;
}

export function maskVaultValue(value) {
  const text = String(value ?? '');
  return `${text.slice(0, 4)}…${text.length}`;
}

// #8057 — deploy-host env listings (Vercel, Railway) follow the vault_get rule:
// names and metadata are returned, values are masked unless the caller asked
// to unmask and was audited for it. Masking happens at every boundary that
// leaves the server (dashboard routes, MCP, Apollo); deploy.js keeps raw values
// for its own upsert lookups.
export function maskDeployEnvList(envs) {
  return (Array.isArray(envs) ? envs : []).map((env) => {
    if (!env || typeof env !== 'object') return env;
    const raw = env.value;
    if (raw === null || raw === undefined) return { ...env, value: null, masked: true };
    const text = String(raw);
    return { ...env, value: maskVaultValue(text), length: text.length, masked: true };
  });
}

export function buildVaultGetResult({ service, value, maskByDefault = true, unmask = false } = {}) {
  const raw = String(value ?? '');
  const shouldUnmask = unmask === true || maskByDefault === false;
  if (shouldUnmask) {
    return {
      text: raw,
      unmasked: true,
      auditReason: unmask === true ? 'unmask_parameter' : 'config_disabled',
    };
  }
  return {
    text: JSON.stringify({
      service: String(service || ''),
      value: maskVaultValue(raw),
      length: raw.length,
      masked: true,
      guidance: 'Use vaultEnv on orbit_exec_shell or orbit_run_script so Orbit injects the secret without returning it over MCP. Legacy full-value retrieval requires unmask:true and is audit-logged.',
    }, null, 2),
    unmasked: false,
    auditReason: null,
  };
}

export function resolveVaultEnv(vaultEnv, { getSecret, projectSlug = null } = {}) {
  if (vaultEnv === undefined || vaultEnv === null) return { env: {}, services: [] };
  if (!vaultEnv || typeof vaultEnv !== 'object' || Array.isArray(vaultEnv)) {
    return { error: '"vaultEnv" must be an object mapping environment variable names to vault service names.' };
  }
  if (typeof getSecret !== 'function') return { error: 'Vault resolver is unavailable.' };

  const env = {};
  const services = [];
  for (const [rawEnvName, rawService] of Object.entries(vaultEnv)) {
    const envName = String(rawEnvName || '').trim();
    const service = String(rawService || '').trim();
    if (!ENV_NAME_RE.test(envName)) {
      return { error: `Invalid vaultEnv variable name '${envName}'.` };
    }
    if (!service) return { error: `vaultEnv service for '${envName}' must be a non-empty string.` };
    const value = getSecret(service, projectSlug);
    if (value === null) return { error: `Vault service '${service}' was not found.` };
    env[envName] = value;
    services.push(service.toLowerCase());
  }
  return { env, services };
}

export function auditVaultAccess({
  service,
  callerContext = {},
  reason = 'unmask_parameter',
  auditPath = join(logsDir, 'vault-access.jsonl'),
  timestamp = new Date().toISOString(),
} = {}) {
  mkdirSync(dirname(auditPath), { recursive: true });
  const safeContext = {};
  for (const [key, value] of Object.entries(callerContext || {})) {
    if (value === undefined || value === null) continue;
    safeContext[String(key)] = typeof value === 'string' ? value.slice(0, 300) : value;
  }
  const row = {
    timestamp,
    service: String(service || '').trim().toLowerCase(),
    reason: String(reason || 'unmask_parameter'),
    callerContext: safeContext,
  };
  appendFileSync(auditPath, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
  return row;
}
