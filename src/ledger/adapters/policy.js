// Executable source-of-truth contract. Priority selects one source for a
// shared event, preserving that winner's bases rather than summing sources.
export const INTERNAL_SOURCE_POLICY = Object.freeze({
  api_usage: Object.freeze({ amount: ['cost_usd','imputed_usd'], fidelity: 'metered', project: 'project',
    overlaps: ['capture_proxy','image_studio','sivants_credits'], priority: 200, byok_priority: 1000, covered_basis: 'effective', byok_basis: 'billed' }),
  image_studio: Object.freeze({ amount: ['cost_usd','raw_cost_usd'], fidelity: 'metered', project: 'project',
    overlaps: ['api_usage','pixellab','sivants_credits'], priority: 300, byok_priority: 1100, covered_basis: 'effective', byok_basis: 'billed' }),
  pixellab: Object.freeze({ amount: ['amount_usd'], fidelity: 'invoice', project: 'project',
    overlaps: ['image_studio','api_usage','sivants_credits'], priority: 1200, purchase_basis: 'billed', use_basis: 'effective' }),
  sivants_credits: Object.freeze({ amount: ['price_cents','amount_usd'], fidelity: 'invoice', project: 'project',
    overlaps: ['api_usage','image_studio','pixellab'], priority: 100, purchase_project: 'Overhead', purchase_basis: 'billed', use_basis: 'effective' }),
});
