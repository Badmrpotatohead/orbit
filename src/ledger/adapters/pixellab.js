import { normalizedEntry } from './common.js';
import { INTERNAL_SOURCE_POLICY } from './policy.js';

export function normalizePixelLab(events) {
  const policy = INTERNAL_SOURCE_POLICY.pixellab;
  return events.flatMap(row => {
    const type = row.type || row.event_type;
    const purchase = ['purchase','topup','top_up','fund','funding'].includes(type);
    const use = ['usage','use','debit','spend','job'].includes(type);
    const refund = type === 'refund';
    if (!purchase && !use && !refund) return []; // baseline/observations are balances, not transactions
    return [normalizedEntry('pixellab',row,{ amountFields: ['amount_usd','amount'], basis: use ? policy.use_basis : policy.purchase_basis,
      monetaryEvidence: use ? 'prepaid_use' : 'prepaid_purchase',
      fidelity: use ? 'metered' : policy.fidelity, rateVersion: use ? 'pixellab-recorded-debit-v1' : null,
      finality: use ? 'unknown' : 'final', kind: refund ? 'refund' : 'charge', negative: refund,
      againstKind: refund ? 'charge' : null })];
  });
}
