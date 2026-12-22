// Parsing + light ranking for the live Memtrace 1.1.x Cortex REST surface.
// `/api/cortex/status` is the readiness authority; `/api/cortex/decisions`
// currently returns the whole decision stream even when q/limit are supplied,
// so Orbit ranks and caps the captured response client-side.

function firstDefined(obj, keys) {
  for (const key of keys) {
    if (obj?.[key] != null && obj[key] !== '') return obj[key];
  }
  return null;
}

// Classify + normalize a /api/cortex/decisions payload.
//   { state: 'pending' }     — index still warming
//   { state: 'unsupported' } — unusable/unavailable shape
//   { state: 'empty', decisions: [] }
//   { state: 'ok', decisions: [{ id, text, kind, file, at }] }
export function parseDecisionsPayload(payload) {
  if (payload == null) return { state: 'unsupported', decisions: [] };
  if (payload.__pending === true || payload.pending === true) return { state: 'pending', decisions: [] };
  if (payload.unavailable || payload.unsupported || payload.ok === false) return { state: 'unsupported', decisions: [] };

  const list = Array.isArray(payload) ? payload
    : Array.isArray(payload.decisions) ? payload.decisions
    : Array.isArray(payload.results) ? payload.results
    : Array.isArray(payload.items) ? payload.items
    : null;
  if (!list) return { state: 'unsupported', decisions: [] };

  const decisions = [];
  for (const d of list) {
    if (d == null) continue;
    if (typeof d === 'string') {
      const t = d.trim();
      if (t) decisions.push({ decision_id: null, id: null, title: t, text: t, kind: null, file: null, at: null });
      continue;
    }
    const title = firstDefined(d, ['title', 'text', 'statement', 'summary', 'decision', 'description', 'body', 'content']);
    const text = title;
    const id = firstDefined(d, ['id', 'decision_id', 'uid']);
    const factStatus = firstDefined(d, ['factStatus', 'fact_status']);
    const kind = firstDefined(d, ['kind', 'type', 'category', 'factStatus', 'fact_status']);
    const file = firstDefined(d, ['file', 'file_path', 'path', 'symbol', 'target']);
    const at = firstDefined(d, ['at', 'timestamp', 'created_at', 'date', 'ts']);
    if (text || id) {
      decisions.push({
        decision_id: id != null ? String(id) : null,
        id: id != null ? String(id) : null,
        title: title ? String(title) : '',
        text: text ? String(text) : '',
        kind: kind ? String(kind) : null,
        file: file ? String(file) : null,
        at: at != null ? String(at) : null,
        factStatus: factStatus ? String(factStatus) : null,
        decidedBy: firstDefined(d, ['decidedBy', 'decided_by']),
        decidedAt: firstDefined(d, ['decidedAt', 'decided_at']),
        touchedFiles: firstDefined(d, ['touchedFiles', 'touched_files']) != null
          && Number.isFinite(Number(firstDefined(d, ['touchedFiles', 'touched_files'])))
          ? Number(firstDefined(d, ['touchedFiles', 'touched_files']))
          : null,
        superseded: typeof d.superseded === 'boolean' ? d.superseded : null,
        repo: firstDefined(d, ['repo', 'repo_id', 'repoId']),
      });
    }
  }
  return { state: 'ok', decisions };
}

export function parseCortexStatusPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { state: 'unavailable', daemonRunning: false, snapshotState: null };
  }
  const daemonRunning = payload.daemonRunning === true;
  const snapshotState = typeof payload.snapshotState === 'string' ? payload.snapshotState : null;
  if (!daemonRunning) return { state: 'unavailable', daemonRunning, snapshotState };
  if (snapshotState !== 'fresh') return { state: 'warming', daemonRunning, snapshotState };
  return { state: 'fresh', daemonRunning, snapshotState };
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'was', 'why', 'how', 'this', 'that', 'with', 'from',
  'have', 'has', 'not', 'but', 'you', 'your', 'its', 'our', 'per', 'via', 'into',
  'onto', 'out', 'off', 'all', 'any', 'can', 'may', 'use', 'used', 'using', 'when',
  'what', 'which', 'where', 'who', 'does', 'did', 'get', 'got', 'set', 'new', 'old',
]);

function tokenize(s) {
  return String(s || '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter(t => t.length > 2 && !STOP_WORDS.has(t));
}

// Rank decisions by keyword overlap with the query, best first. Used as a
// client-side safety net when the daemon returns the full decision set rather
// than a server-ranked search result. A blank query preserves input order.
export function rankDecisionsByQuery(decisions, query, limit = 10) {
  const list = Array.isArray(decisions) ? decisions : [];
  const terms = new Set(tokenize(query));
  const capped = Math.max(1, Number(limit) || 10);
  if (terms.size === 0) return list.slice(0, capped);

  const scored = list.map((d, i) => {
    const hay = new Set(tokenize(`${d.text} ${d.file || ''} ${d.kind || ''} ${d.repo || ''}`));
    let score = 0;
    for (const t of terms) if (hay.has(t)) score += 1;
    return { d, i, score };
  });
  return scored
    .filter(s => s.score > 0)
    .sort((a, b) => (b.score - a.score) || (a.i - b.i))
    .slice(0, capped)
    .map(s => s.d);
}
