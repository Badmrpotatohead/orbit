// ============================================================
// Orbit — Apollo recent completion snapshot
// ============================================================
// Apollo's injected snapshot is intentionally a queue view.  Completion-log
// markdown is a derived publication and must not be used to reconstruct recent
// completion identity, ordering, or titles.

export const APOLLO_COMPLETIONS_MAX = 500;

function cleanTitleText(value) {
  return String(value ?? '')
    .replace(/^\uFEFF/u, '')
    .replace(/\r?\n+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function completionTime(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function promptLabel(row) {
  return row?.authoritative_prompt_number
    ?? row?.authoritativePromptNumber
    ?? row?.prompt_number
    ?? row?.promptNumber
    ?? row?.number
    ?? null;
}

function titleFromRow(row) {
  const raw = row?.title
    ?? row?.description
    ?? String(row?.content || '').split(/\r?\n/, 1)[0]
    ?? '';
  let title = cleanTitleText(raw);
  // Queue content commonly starts with the stamped prompt identity.  The
  // prompt_number field remains authoritative; only remove the display prefix
  // from the human title.
  title = title
    .replace(/^\[[^\]]+\]\s*/u, '')
    .replace(/^(?:Prompt\s*)?#\d+[a-z]*\s*(?:[—\-:]\s*)?/iu, '')
    .trim();
  return title || null;
}

function finishedAt(row) {
  return row?.completed_at
    ?? row?.completedAt
    ?? row?.finished_at
    ?? row?.finishedAt
    ?? null;
}

/**
 * Convert queue completion rows into the compact snapshot injected into
 * Apollo.  Input may include the same archived/live row twice; identity is
 * the queue row id, never a prompt-log heading or a derived suffix.
 */
export function buildRecentCompletionSnapshot(rows, count = 10) {
  const capped = Math.min(
    Math.max(Math.floor(Number(count) || 1), 1),
    APOLLO_COMPLETIONS_MAX,
  );
  const ordered = (Array.isArray(rows) ? rows : [])
    .filter(row => row?.completionLogOnly !== true && row?.source !== 'completion-log')
    .filter(row => finishedAt(row) != null && String(finishedAt(row)).trim() !== '')
    .slice()
    .sort((left, right) => {
      const timeDiff = completionTime(finishedAt(right)) - completionTime(finishedAt(left));
      if (timeDiff) return timeDiff;
      return Number(right?.id ?? right?.queueRowId ?? 0) - Number(left?.id ?? left?.queueRowId ?? 0);
    });

  const seenRows = new Set();
  const entries = [];
  for (const row of ordered) {
    const rowId = row?.id ?? row?.queueRowId ?? null;
    if (rowId != null) {
      const key = String(rowId);
      if (seenRows.has(key)) continue;
      seenRows.add(key);
    }
    const title = titleFromRow(row);
    const completed = finishedAt(row);
    entries.push({
      number: promptLabel(row),
      title,
      description: title,
      status: row?.status ?? row?.report_status ?? null,
      model: row?.model ?? null,
      finishedAt: completed,
      completedAt: completed,
      date: completed,
      commit: row?.commit_verified_hash
        ?? row?.commitVerifiedHash
        ?? row?.reported_commit_hash
        ?? row?.reportedCommitHash
        ?? row?.commit
        ?? null,
      queueRowId: rowId,
    });
    if (entries.length >= capped) break;
  }
  return entries;
}
