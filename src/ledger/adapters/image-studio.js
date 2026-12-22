import { normalizedEntry } from './common.js';
import { INTERNAL_SOURCE_POLICY } from './policy.js';

// Accept a read-only transaction snapshot supplied by the Image Studio reader;
// no generation, credit mutation, or payment endpoint is called here.
export function normalizeImageStudio(transactions, { rateVersion = 'image-studio-recorded-charge-v1' } = {}) {
  const policy = INTERNAL_SOURCE_POLICY.image_studio;
  return transactions.filter(r => !['failed','cancelled','pending','reserved','released'].includes(r.status)
    && !['purchase','topup','grant','reservation','release'].includes(r.type))
    .map(row => normalizedEntry('image_studio',row,{ fidelity: policy.fidelity, rateVersion,
      priority: row.billing_source === 'byok' ? policy.byok_priority : policy.priority,
      monetaryEvidence: row.billing_source === 'byok' ? 'usage_value' : 'covered_usage',
      kind: row.type === 'refund' ? 'refund' : 'charge', negative: row.type === 'refund',
      againstKind: row.type === 'refund' ? 'charge' : null,
      basis: row.billing_source === 'byok' ? policy.byok_basis : policy.covered_basis }));
}
