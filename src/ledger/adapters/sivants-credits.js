import { normalizedEntry } from './common.js';
import { INTERNAL_SOURCE_POLICY } from './policy.js';

export function normalizeSivantsCredits(transactions) {
  const policy = INTERNAL_SOURCE_POLICY.sivants_credits;
  return transactions.flatMap(row => {
    if(['reserved','released','failed','cancelled','pending'].includes(row.status))return [];
    // The legacy credit_transactions shape has no type: negative `amount`
    // means use, while raw_cost_usd supplies money. Amount itself is credits.
    const type=row.type || (row.status==='settled'?'settlement':Number(row.amount)<0?'usage':null);
    const purchase = ['purchase','topup','top_up'].includes(type);
    const use = ['usage','spend','debit','settlement'].includes(type);
    const refund = type === 'refund';
    if (!purchase && !use && !refund) return []; // grants, reservations and releases are not spend
    return [normalizedEntry('sivants_credits',row,{ amountFields: use ? ['raw_cost_usd','amount_usd'] : policy.amount,
      basis: use ? policy.use_basis : policy.purchase_basis, project: use ? row.project : policy.purchase_project,
      monetaryEvidence: use ? 'prepaid_use' : 'prepaid_purchase',
      fidelity: use ? 'metered' : policy.fidelity, rateVersion: use ? 'sivants-recorded-use-v1' : null,
      finality: use ? 'unknown' : 'final', kind: refund ? 'refund' : 'charge', negative: refund,
      againstKind: refund ? 'charge' : null })];
  });
}
