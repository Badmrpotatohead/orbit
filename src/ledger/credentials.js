// Metadata only. Names suggest a service; only an explicit provider test proves access.
import { listSecrets } from '../vault.js';

const excluded = /(?:webhook|dsn|(?:database|db)[ _-]?(?:url|string|password)|connection[ _-]?(?:url|string)|postgres(?:ql)?:|[ _:-](?:url|uri)(?:\b|_)|public|publishable|sdk|r2|tunnel|passkit|wallet|mcp-oauth|oauth-jwt|facebook|\bmeta\b|google[ _:-]?ads|tiktok|reddit|advertis)/i;
export function ledgerCredentialCandidates(entries, projects = [], vendors = [], {strict = false} = {}) {
  entries ??= listSecrets({strict});
  const allowed = new Set(projects);
  const installed = vendors.filter(v => v.id !== 'marketing' && v.pollerInstalled === true);
  return entries.filter(entry => !entry.system && !entry.machineSpecific &&
    (!entry.project_id || allowed.has(entry.project_id)) &&
    !excluded.test(`${entry.service} ${entry.label}`)).map(entry => ({
      id: entry.id, service: entry.service, label: entry.label || entry.service,
      project_id: entry.project_id || null, disabled: entry.disabled === true,
      suggested_vendors: installed.filter(v => new RegExp(`(?:^|[^a-z])${v.id}(?:[^a-z]|$)`, 'i').test(`${entry.service} ${entry.label}`)).map(v => v.id),
    })).sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export function validateLedgerSelection(ref, entries) {
  if (!ref?.vault_entry_id) return; // Legacy name bindings retain their existing semantics.
  const entry = entries.find(e => e.id === ref.vault_entry_id && !e.disabled);
  if (!entry || entry.service !== ref.vault_key || (entry.project_id || null) !== (ref.vault_project || null))
    throw new Error('This Vault entry is unavailable. Refresh the key list and explicitly select another entry.');
}
