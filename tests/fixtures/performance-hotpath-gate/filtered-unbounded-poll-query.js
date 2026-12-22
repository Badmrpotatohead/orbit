// Regression fixture for #7110: WHERE narrows semantics, but not cardinality.
const db = { prepare() { return { all() { return []; } }; } };

function refreshNeedsYouCanonicalEvidence() {
  return db.prepare(`
    SELECT id FROM prompts
     WHERE status IN ('partial', 'verification_failed')
        OR (integration_push_state = 'integrated-awaiting-push' AND push_confirmed_at IS NULL)
  `).all();
}

setInterval(refreshNeedsYouCanonicalEvidence, 60_000);
