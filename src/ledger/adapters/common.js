import { safeMinor, toMinor } from '../money.js';
import { validDay } from '../subscriptions.js';
import { INTERNAL_SOURCE_POLICY } from './policy.js';

export function monetary(row, fields, currency) {
  if (row.amount_minor != null) return { amount_minor: safeMinor(row.amount_minor), amount_field: 'amount_minor' };
  for (const field of fields) if (row[field] != null) {
    return { amount_minor: field.endsWith('_cents') ? safeMinor(row[field]) : toMinor(row[field],currency), amount_field: field };
  }
  // Credit quantities and balances are not money. Their conversion needs a
  // declared monetary field; no guessed credits-per-dollar rate is permitted.
  throw new Error('Source record has no monetary amount field');
}

export function normalizedEntry(source, row, options = {}) {
  const policy = INTERNAL_SOURCE_POLICY[source];
  const id = row.id ?? row.external_id;
  if (id == null || id === '') throw new Error('Source record requires a stable event identity');
  const currency = row.currency || 'USD';
  const when = row.period_start || row.date || row.created_at || row.createdAt || row.timestamp || row.at || (row.ts != null ? new Date(row.ts).toISOString().slice(0,10) : null);
  const start = validDay(when?.slice(0,10));
  const next = new Date(`${start}T00:00:00Z`); next.setUTCDate(next.getUTCDate()+1);
  const project = options.project ?? row[policy.project] ?? row.orbit_project;
  const event = row.event_id != null ? `internal:${row.event_id}`
    : row.generation_log_id != null ? `generation:${row.generation_log_id}`
      : row.transaction_id != null ? `credit-transaction:${row.transaction_id}`
        : source === 'sivants_credits' || (source === 'image_studio' && row.billing_source !== 'byok')
          ? `credit-transaction:${id}` : `source:${source}:${id}`;
  const money = monetary(row, options.amountFields || policy.amount, currency);
  const amount = options.negative ? -Math.abs(money.amount_minor) : Math.abs(money.amount_minor);
  return {
    external_id: String(id), kind: options.kind || 'charge', against_kind: options.againstKind || null,
    ...money, amount_minor: amount, currency, basis: options.basis, monetary_evidence: options.monetaryEvidence || null,
    amount_fidelity: options.fidelity || policy.fidelity, finality: options.finality || 'unknown',
    rate_version: options.rateVersion || null, period_start: start, period_end: row.period_end || next.toISOString().slice(0,10),
    service: row.model || row.service || '', category: row.category || source,
    event_id: event, overlap_rank: options.priority ?? policy.priority,
    usage_source:['reported','estimated','estimate','unsupported_estimation'].includes(row.usage_source)?row.usage_source:null,
    billing_source:row.billing_source || null,call_type:row.call_type || null,
    generation_log_id:row.generation_log_id==null?null:String(row.generation_log_id),
    transaction_id:row.transaction_id==null?null:String(row.transaction_id),
    allocation: project ? { basis: 'vendor', projects: [project] } : null,
  };
}
