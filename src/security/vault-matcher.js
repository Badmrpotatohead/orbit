import { createHash } from 'node:crypto';
import { scrubSecurity } from './safety.js';
import { isRedactableSecretValue } from '../vault-redaction.js';
import { vaultCoverageState } from '../modules/security-coverage.js';

export async function loadSecurityKnownSecrets(getKnownSecrets, project) {
  let input;
  try { input = typeof getKnownSecrets === 'function' ? await getKnownSecrets({ project }) : null; }
  catch { input = null; }
  const coverage = vaultCoverageState(input);
  return { ...coverage, entries: Array.isArray(input?.entries) ? input.entries : [] };
}

export function createSecurityKnownValueRedactor(entries = []) {
  // The Vault provider filters non-secret application state before this point.
  // Explicit scanner callers already classified their entries as secrets;
  // redact every value supported by known-value matching's existing bound.
  const values = [...new Set(entries.map(entry => typeof entry === 'string' ? entry : entry?.value)
    .filter(value => typeof value === 'string' && value.length >= 8))]
    .sort((left, right) => right.length - left.length);
  const visit = value => {
    if (typeof value === 'string') {
      let out = value;
      for (const secret of values) out = out.split(secret).join('[REDACTED:Vault]');
      return out;
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [visit(key), visit(item)]));
    return value;
  };
  return value => scrubSecurity(visit(value));
}

// This adapter is called only for a requested background scan. Its result stays
// inside that scanner; it must never be a route DTO, notification, or model input.
// Cold Vault decryption uses the existing async loader, without access telemetry
// writes or credential rotation. Disabled entries still need exposure detection:
// disabling an Orbit entry does not prove its provider revoked the credential.
export function createSecurityVaultProvider({ loadSnapshot, maxEntries = 256, maxValueBytes = 32768 } = {}) {
  return async function getKnownSecrets({ project } = {}) {
    if (typeof project !== 'string' || !project || typeof loadSnapshot !== 'function') {
      return { status: 'unavailable', entries: [], reason: 'Vault matching is unavailable for this project.' };
    }
    let snapshot;
    try { snapshot = await loadSnapshot(); }
    catch { return { status: 'unavailable', entries: [], reason: 'Vault could not be unlocked; known-value matching was not performed.' }; }
    if (!snapshot?.secrets || typeof snapshot.secrets !== 'object' || Array.isArray(snapshot.secrets)) {
      return { status: 'unavailable', entries: [], reason: 'Vault returned no usable credential inventory.' };
    }
    const entries = [];
    let omitted = 0;
    for (const [id, entry] of Object.entries(snapshot.secrets)) {
      if (!entry || typeof entry !== 'object') continue;
      const scope = entry.project_id || (id.includes('::project::') ? id.split('::project::').slice(1).join('::project::') : null);
      if (scope && scope !== project) continue;
      if (Array.isArray(entry.projects) && entry.projects.length && !entry.projects.includes(project)) continue;
      const value = entry.key;
      // Orbit's Vault also stores ordinary application state (usernames,
      // booleans, selected plugin ids). Apply the shared Vault redaction
      // classifier before treating a value as credential coverage; otherwise
      // those non-secret records can incorrectly block every Deep audit.
      if (!isRedactableSecretValue(value)) continue;
      if (Buffer.byteLength(value, 'utf8') > maxValueBytes || entries.length >= maxEntries) { omitted += 1; continue; }
      const service = String(entry.service || id.split('::project::')[0]).toLowerCase();
      const provider = /anthropic|claude/.test(service) ? 'Anthropic' : /openai/.test(service) ? 'OpenAI'
        : /github/.test(service) ? 'GitHub' : /stripe/.test(service) ? 'Stripe'
          : /aws|amazon/.test(service) ? 'AWS' : /google|gemini/.test(service) ? 'Google' : 'Vault';
      entries.push({ id: createHash('sha256').update(id).digest('hex'), value, provider });
    }
    return { status: omitted ? 'limited' : 'ready', entries,
      reason: omitted ? `${omitted} scoped Vault entries were outside the supported value/count limits; those entries were not checked.` : null };
  };
}
