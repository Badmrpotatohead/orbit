// Accounting authority. Renderers consume financial_class; they never infer it
// from a provider, cost field, amount, billing source, or attribution fidelity.
export const MONETARY_EVIDENCE = Object.freeze(['invoice','provider_charge','manual_expense','prepaid_purchase','prepaid_use','covered_usage','usage_value']);

export function classifyActual(entry) {
  const exclude = reason => ({financial_class:'non_actual', exclusion_reason:reason});
  if (entry.is_fixture || entry.source_mode === 'test') return exclude('practice_data');
  // The published Marketing contract supplies provisional incurred costs, no
  // invoices or settlement matches. Keep overlapping representations out of
  // actual totals until authoritative monetary evidence can resolve them.
  if(entry.vendor==='marketing')return exclude('advertising_reconciliation');
  if (entry.amount_fidelity === 'expected') return exclude('expected_renewal');
  if (['prepaid_use','covered_usage','usage_value'].includes(entry.monetary_evidence)) return exclude(entry.monetary_evidence);
  if (entry.basis !== 'billed') return exclude('usage_value');
  if (!entry.amount_field) return exclude('unsupported_evidence');
  // Retained legacy evidence is accepted only for these documented import
  // contracts. Arbitrary legacy invoice/manual fidelity is not confirmation.
  const legacy = entry.monetary_evidence == null && entry.amount_fidelity === 'invoice' && (
    (entry.vendor === 'github' && !String(entry.source_id).startsWith('internal:') && entry.amount_field === 'netAmount') ||
    (entry.vendor === 'stripe' && !String(entry.source_id).startsWith('internal:') && ['balance_transaction.amount','balance_transaction.fee'].includes(entry.amount_field)));
  const evidenced = (entry.amount_fidelity === 'invoice' && ['invoice','provider_charge','prepaid_purchase'].includes(entry.monetary_evidence)) ||
    (entry.amount_fidelity === 'manual' && entry.monetary_evidence === 'manual_expense');
  if (!evidenced && !legacy) return exclude(['metered','estimated'].includes(entry.amount_fidelity) ? 'amount_estimate' : 'unsupported_evidence');
  // Finality is separate: an incurred invoice is actual even before payment.
  // Transfers and payouts move money; they are not income or expenses.
  if (!['charge','fee','revenue','credit','refund','dispute','reversal','adjustment'].includes(entry.kind)) return exclude('money_movement');
  return {financial_class:'actual', exclusion_reason:null};
}

export const actualRows = rows => rows.filter(row=>row.financial_class === 'actual');

// Browser and service use the same projections over this classification.
export { inLedgerProjection, LEDGER_PROJECTIONS } from '../modules/ledger-projection.js';

// Cloudflare history classification contracts proven by sanitized recorded
// provider evidence. Empty: the published contract documents no event
// vocabulary (#8561), so readable history never proves financial coverage.
export const CLOUDFLARE_FINANCIAL_CONTRACTS = Object.freeze([]);

// A successful usage/quantity probe is not billing coverage, even when its
// complete window happens to be empty. Use the retained capability contract.
export function hasMonetaryCoverage(source) {
  if (!source.billing_ok || source.is_fixture || source.source_mode==='test' ||
      /^(internal:|subscription:)/.test(source.id)) return false;
  let billing;
  try {billing=(typeof source.test_result==='string'?JSON.parse(source.test_result):source.test_result)?.billing;}
  catch {return false;}
  return billing?.available===true && (
    (source.vendor==='github' && billing.amount_field==='netAmount') ||
    (source.vendor==='stripe' && billing.amount_field==='balance_transaction.amount') ||
    (source.vendor==='cloudflare' && billing.amount_field==='billing_history.amount' && billing.status==='history' &&
      CLOUDFLARE_FINANCIAL_CONTRACTS.includes(billing.contract)));
}
