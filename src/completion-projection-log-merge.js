// Completion history has two authorities with different scopes:
//   - the committed completion-log family is cross-node ship history;
//   - queue.db is this node's richer run evidence.
//
// Merge policy (kept here so both projection workers use exactly the same rule):
// 1. Every log-family entry is part of the spine.
// 2. A local row overlays a log entry only when their stable identity agrees
//    (queue row id, commit, or normalized title).
// 3. A same-number local row with a different identity is a collision. The log
//    remains the canonical git-truth entry and the local row remains visible as
//    an attributed orphan. It is never silently swallowed.
// 4. Local-only rows are retained unchanged.

function normalizedNumber(value) {
  return String(value ?? '').trim().replace(/^#/, '').toLowerCase() || null;
}

function normalizedCommit(value) {
  const commit = String(value || '').trim().toLowerCase();
  return /^[a-f0-9]{7,64}$/.test(commit) ? commit : null;
}

function normalizedTitle(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/^\s*(?:\[[^\]]+\]\s*)?(?:prompt\s*)?#?\d+[a-z]?\s*[-—:]?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function machineStatus(value) {
  const status = String(value || '').toLowerCase();
  if (status.includes('cancel')) return 'cancelled';
  if (status.includes('fail') || status.includes('❌')) return 'failed';
  if (status.includes('partial') || status.includes('⚠') || status.includes('needs_input')) return 'partial';
  if (status.includes('ship') || status.includes('complete') || status.includes('✅')) return 'completed';
  return status || 'completed_unverified';
}

function entryTime(entry) {
  return Date.parse(entry?.date || entry?.timestamp || entry?.completedAt || entry?.createdAt || '') || 0;
}

function compareEntries(a, b) {
  const time = entryTime(b) - entryTime(a);
  if (time) return time;
  const aNumber = normalizedNumber(a?.number) || '';
  const bNumber = normalizedNumber(b?.number) || '';
  const aBase = Number.parseInt(aNumber, 10) || 0;
  const bBase = Number.parseInt(bNumber, 10) || 0;
  if (aBase !== bBase) return bBase - aBase;
  if (aNumber !== bNumber) return bNumber.localeCompare(aNumber);
  const sourceRank = entry => entry?.source === 'completion-log' ? 0 : entry?.source === 'local-queue-orphan' ? 2 : 1;
  const rank = sourceRank(a) - sourceRank(b);
  if (rank) return rank;
  return String(a?.sourceNode || '').localeCompare(String(b?.sourceNode || ''));
}

function logEntryKey(entry, index) {
  const number = normalizedNumber(entry?.number) || 'none';
  const sourceNode = String(entry?.sourceNode || 'legacy').trim().toLowerCase() || 'legacy';
  const commit = normalizedCommit(entry?.commit) || 'no-commit';
  const title = normalizedTitle(entry?.description) || 'no-title';
  return `${number}\0${sourceNode}\0${commit}\0${title}\0${index}`;
}

function sameIdentity(local, logEntry) {
  const localRow = Number(local?.queueRowId);
  const logRow = Number(logEntry?.queueRowId);
  if (Number.isSafeInteger(localRow) && localRow > 0 && localRow === logRow) return true;

  const localCommit = normalizedCommit(local?.commitVerifiedHash || local?.commit || local?.reportedCommitHash);
  const logCommit = normalizedCommit(logEntry?.commit);
  if (localCommit && logCommit && (
    localCommit === logCommit || localCommit.startsWith(logCommit) || logCommit.startsWith(localCommit)
  )) return true;

  const localTitle = normalizedTitle(local?.description);
  const logTitle = normalizedTitle(logEntry?.description);
  return !!localTitle && localTitle === logTitle;
}

export function completionLogEntryToProjection(entry = {}) {
  const status = machineStatus(entry.status);
  const commit = normalizedCommit(entry.commit);
  const sourceNode = String(entry.sourceNode || '').trim();
  const attributedNode = !sourceNode || sourceNode.toLowerCase() === 'legacy'
    ? 'another node'
    : sourceNode;
  const shipped = status === 'completed';
  const flags = ['completion-log-spine', 'ran-on-another-node'];
  return {
    number: normalizedNumber(entry.number),
    description: String(entry.description || `Prompt ${entry.number || ''}`).trim(),
    status,
    finalState: shipped ? 'SHIPPED' : status.toUpperCase(),
    commit,
    shortCommit: commit ? commit.slice(0, 8) : null,
    date: entry.date || entry.timestamp || entry.completedAt || null,
    model: entry.model || null,
    complexity: entry.complexity || null,
    source: 'completion-log',
    sourceNode: attributedNode,
    ranOnAnotherNode: true,
    completionLogSpine: true,
    notes: entry.notes || null,
    fieldNotes: entry.notes ? {
      text: entry.notes,
      authorType: 'system',
      authorName: attributedNode,
      source: 'completion-log',
    } : null,
    author: null,
    queueRowId: null,
    reportedCommitHash: null,
    commitVerifiedHash: null,
    costInputTokens: null,
    costOutputTokens: null,
    createdAt: null,
    completedAt: entry.date || entry.timestamp || entry.completedAt || null,
    terminalReason: shipped ? {
      state: 'SHIPPED',
      headline: commit ? `Shipped on ${attributedNode} · ${commit.slice(0, 7)}` : `Shipped on ${attributedNode}`,
      evidence: { commit, source: 'completion-log', sourceNode: attributedNode },
    } : null,
    verdictSource: 'completion-log',
    expectedOutcome: shipped ? 'commit' : null,
    hasImplementationCommit: shipped && !!commit,
    hasVerifiedOwnedTaskCommit: false,
    flags,
    changedFiles: [],
    secondary: [],
    duplicateTagConflict: null,
  };
}

/**
 * Merge parsed completion-log-family entries with locally-derived projection entries.
 * Pure and deterministic; all filesystem work stays in the calling worker.
 */
export function mergeCompletionLogSpine(logEntries = [], localEntries = []) {
  const logs = (Array.isArray(logEntries) ? logEntries : [])
    .filter(entry => normalizedNumber(entry?.number))
    .map((entry, index) => ({ key: logEntryKey(entry, index), raw: entry, projection: completionLogEntryToProjection(entry) }));
  const logsByNumber = new Map();
  for (const logEntry of logs) {
    const number = normalizedNumber(logEntry.projection.number);
    if (!logsByNumber.has(number)) logsByNumber.set(number, []);
    logsByNumber.get(number).push(logEntry);
  }

  const overlays = new Map();
  const localOnly = [];
  for (const local of (Array.isArray(localEntries) ? localEntries : []).filter(
    entry => !(entry?.source === 'completion-log' && entry?.completionLogSpine === true),
  )) {
    const number = normalizedNumber(local?.number);
    if (!number || !logsByNumber.has(number)) {
      localOnly.push(local);
      continue;
    }
    const candidates = logsByNumber.get(number);
    const match = candidates.find(candidate => !overlays.has(candidate.key) && sameIdentity(local, candidate.raw));
    if (match) {
      overlays.set(match.key, {
        ...local,
        flags: [...new Set([...(local.flags || []), 'completion-log-overlay'])],
      });
      continue;
    }

    // Same label, different identity: log truth remains canonical. Keep the
    // node-local attempt independently addressable by queueRowId and visibly
    // attributed so the UI cannot imply the two histories are one run.
    localOnly.push({
      ...local,
      source: 'local-queue-orphan',
      sourceNode: local.sourceNode || 'this node',
      localQueueOrphan: true,
      logNumberCollision: true,
      flags: [...new Set([...(local.flags || []), 'log-number-collision', 'local-queue-orphan'])],
    });
  }

  const merged = logs.map(logEntry => overlays.get(logEntry.key) || logEntry.projection);
  merged.push(...localOnly);
  merged.sort(compareEntries);
  return merged;
}
