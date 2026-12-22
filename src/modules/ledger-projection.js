// Shared read projections over the accounting authority's financial_class DTO.
// Browser-loadable under /modules; never infer monetary eligibility here.
export const LEDGER_PROJECTIONS = Object.freeze(['source', 'actual', 'expense', 'income', 'non_actual']);
export function inLedgerProjection(row, projection = 'source') {
  if (projection === 'source') return true;
  if (projection === 'non_actual') return row.financial_class !== 'actual';
  if (row.financial_class !== 'actual') return false;
  const income = (row.against_kind || row.kind) === 'revenue';
  return projection === 'actual' || (projection === 'income' ? income : projection === 'expense' && !income);
}
