export type MobileVerdict = 'shipped' | 'integrated_not_published' | 'partial' | 'failed';
export type MobileTerminalStatus = 'completed' | 'integrated_not_published' | 'partial' | 'failed' | 'not_merged';

type VerdictCarrier = Record<string, unknown>;

const STATUS_BY_VERDICT: Record<MobileVerdict, MobileTerminalStatus> = {
  shipped: 'completed',
  integrated_not_published: 'integrated_not_published',
  partial: 'partial',
  failed: 'failed',
};

const LABEL_BY_VERDICT: Record<MobileVerdict, string> = {
  shipped: 'Shipped',
  integrated_not_published: 'Integrated, not published',
  partial: 'Partial',
  failed: 'Failed',
};

// #6067 — the settlement window. A completion report latches while the row is
// still finalizing; the row is not terminal until the evidence gate, commit
// verification, worktree integration, slot return, and completion-log write have
// all landed. Resolving `report_status: "Shipped"` into a Shipped verdict during
// that window is what put "Shipped" on a mobile card while its dependent still
// read "waiting" — the report is evidence of intent, not proof of delivery.
// Every status a row can hold while a report has latched but delivery has not
// been proven. Used to WITHHOLD a terminal verdict, never to name one.
const NON_TERMINAL_STATUSES = new Set([
  'finalizing',
  'finalizing_blocked',
  'verifying',
  'evidence_incomplete',
  'pending_gate2',
  'pending_gate2_with_failures',
  'running',
  'launching',
  'coordinating',
  'awaiting_input',
  'needs_input',
  'stuck',
  'paused',
]);

// The narrower subset the settlement label actually describes: the report is in
// and Orbit is integrating. A merely running row is not "integrating".
const INTEGRATING_STATUSES = new Set([
  'finalizing',
  'finalizing_blocked',
  'verifying',
  'pending_gate2',
  'pending_gate2_with_failures',
]);

// #8640 — display only. Complete work pushed to a non-canonical branch awaits a
// merge; the server marks it, and the verdict stays failed until master has it.
export const NOT_MERGED_LABEL = 'Not merged';

export function resolveNotMerged(...values: unknown[]): { branch: string | null; prNumber: number | null; prUrl: string | null; detail: string | null } | null {
  for (const value of values) {
    const carrier = asCarrier(value);
    if (!carrier) continue;
    const outcome = asCarrier(carrier.pipelineOutcome);
    const detail = asCarrier(carrier.notMerged) ?? asCarrier(outcome?.notMerged);
    if (!detail && outcome?.kind !== 'not_merged') continue;
    const text = (key: string) => (typeof detail?.[key] === 'string' ? detail[key] as string : null);
    return {
      branch: text('branch'),
      prNumber: typeof detail?.prNumber === 'number' ? detail.prNumber : null,
      prUrl: text('prUrl'),
      detail: text('detail'),
    };
  }
  return null;
}

export const SETTLING_LABEL = 'Verified — integrating…';

function anyStatusIn(carriers: VerdictCarrier[], statuses: Set<string>): boolean {
  for (const carrier of carriers) {
    const status = carrier.status;
    if (typeof status !== 'string') continue;
    if (statuses.has(status.trim().toLowerCase())) return true;
  }
  return false;
}

function asCarrier(value: unknown): VerdictCarrier | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as VerdictCarrier
    : null;
}

function normalizeLegacyVerdict(value: unknown): MobileVerdict | null {
  if (typeof value !== 'string' || value.length > 32) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'shipped' || normalized === 'completed') return 'shipped';
  if (normalized === 'integrated_not_published' || normalized === 'integrated not published') return 'integrated_not_published';
  if (normalized === 'partial') return 'partial';
  if (normalized === 'failed') return 'failed';
  const stripped = normalized.replace(/^[\s\u2705\u274c\u26a0\ufe0f]+/u, '').trim();
  if (stripped === normalized) return null;
  return normalizeLegacyVerdict(stripped);
}

function canonicalCandidate(carriers: VerdictCarrier[]): unknown | null {
  for (const carrier of carriers) {
    const value = carrier.verdict ?? carrier.canonicalVerdict ?? carrier.resolvedVerdict ?? carrier.resolved_verdict;
    if (value != null && String(value).trim() !== '') return value;
  }

  return null;
}

function legacyCandidate(carriers: VerdictCarrier[]): MobileVerdict | null {
  for (const key of ['report_status', 'reportStatus', 'status']) {
    for (const carrier of carriers) {
      if (carrier[key] == null) continue;
      const verdict = normalizeLegacyVerdict(carrier[key]);
      if (verdict) return verdict;
    }
  }
  return null;
}

export function resolveMobileVerdict(...values: unknown[]): {
  verdict: MobileVerdict | null;
  status: MobileTerminalStatus | null;
  label: string | null;
  settling: boolean;
} {
  const carriers = values.map(asCarrier).filter((value): value is VerdictCarrier => value !== null);
  const canonical = canonicalCandidate(carriers);
  const nonTerminal = anyStatusIn(carriers, NON_TERMINAL_STATUSES);
  const notMerged = resolveNotMerged(...carriers);
  const integrating = anyStatusIn(carriers, INTEGRATING_STATUSES);
  // A canonical verdict is the row's own terminal write and stays authoritative.
  // The legacy report-status fallback is only an inference, so it is withheld
  // while the row is still settling rather than promoted to a terminal label.
  const verdict = canonical != null
    ? normalizeLegacyVerdict(canonical)
    : nonTerminal ? null : legacyCandidate(carriers);
  if (notMerged && verdict === 'failed') {
    return { verdict, status: 'not_merged', label: NOT_MERGED_LABEL, settling: false };
  }
  return {
    verdict,
    status: verdict ? STATUS_BY_VERDICT[verdict] : null,
    label: verdict ? LABEL_BY_VERDICT[verdict] : (integrating ? SETTLING_LABEL : null),
    settling: !verdict && integrating,
  };
}
