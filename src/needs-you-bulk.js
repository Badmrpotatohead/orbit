// Confirmation is based on what an action does, never how many rows it affects.
// Dismissal only suppresses an auditable alarm, so a boolean confirmation is
// sufficient. Work-moving and destructive actions retain typed confirmation.
export const NEEDS_YOU_CONFIRMATION_TIERS = Object.freeze({
  dismiss: 'confirm',
  approve: 'typed',
  cancel: 'typed',
  'push-branch': 'typed',
  'park-overlay': 'typed',
  reverify: 'typed',
  'land-salvage': 'typed',
  'discard-salvage': 'typed',
});

export function needsYouConfirmationTier(action) {
  return NEEDS_YOU_CONFIRMATION_TIERS[String(action || '')] || null;
}

export const NEEDS_YOU_BULK_REPAIRS = Object.freeze({
  'default-branch-ahead': Object.freeze({ action: 'push-branch', label: 'Push' }),
  'canonical-worktree-dirty': Object.freeze({ action: 'park-overlay', label: 'Park' }),
  'verification-unreported': Object.freeze({ action: 'reverify', label: 'Re-verify' }),
  'evidence-incomplete': Object.freeze({ action: 'reverify', label: 'Re-verify' }),
});

export function needsYouBulkRepair(conditionId, action) {
  const repair = NEEDS_YOU_BULK_REPAIRS[String(conditionId || '')];
  return repair?.action === action ? repair : null;
}

export function needsYouBulkConfirmation({ kind, conditionId = null, action = null, count }) {
  const total = Number(count);
  if (!Number.isInteger(total) || total <= 0) throw new Error('Bulk actions require at least one selected item.');
  if (kind === 'dismiss') return null;
  if (kind === 'pending_approval') {
    if (action === 'approve') return `APPROVE ALL ${total} PROMPTS`;
    if (action === 'cancel') return `CANCEL ALL ${total} PROMPTS`;
    throw new Error('Unsupported pending approval bulk action.');
  }
  if (kind === 'salvage_ref') {
    if (action === 'land-salvage') return `LAND ALL ${total} SALVAGE REFS`;
    if (action === 'discard-salvage') return `DISCARD ALL ${total} SALVAGE REFS`;
    throw new Error('Unsupported salvage ref bulk action.');
  }
  const repair = needsYouBulkRepair(conditionId, action);
  if (!repair) throw new Error('Unsupported Needs You bulk repair.');
  if (action === 'push-branch') return `PUSH ALL ${total} DEFAULT BRANCHES`;
  if (action === 'park-overlay') return `PARK ALL ${total} DIRTY WORKTREES`;
  return `REVERIFY ALL ${total}`;
}

export async function runNeedsYouBulk(items, runItem) {
  const results = [];
  for (const item of Array.isArray(items) ? items : []) {
    const identity = {
      incidentId: Number(item?.id || item?.incidentId) || null,
      project: item?.project || null,
      entity: item?.entity || item?.title || 'Unknown entity',
      conditionId: item?.condition_id || item?.conditionId || null,
    };
    try {
      const value = await runItem(item);
      results.push({ ...identity, ok: true, value: value ?? null });
    } catch (error) {
      results.push({
        ...identity,
        ok: false,
        error: error?.message || String(error),
        code: error?.code || null,
      });
    }
  }
  return {
    ok: results.every(result => result.ok),
    attempted: results.length,
    succeeded: results.filter(result => result.ok).length,
    failed: results.filter(result => !result.ok).length,
    results,
  };
}
