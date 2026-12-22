/**
 * Persist an integration conflict as a terminal `finalizing_blocked` outcome.
 * The preserved run branch and terminal reason remain the operator surface;
 * there is no intermediate queue status.
 *
 * #7240 — this writer records STATUS and TERMINAL REASON and nothing else.
 * It never writes verdict, report_status, verdict_source, verdict_written_at
 * or verdict_write_seq, not even as a default for a row that has none. The
 * only writer of a verdict is `applyCanonicalVerdict` in queue.js, and every
 * verdict it writes carries a `prompt_verdict_history` row. A blocked
 * integration is a fact about the run's lifecycle, not a grade.
 */
export function promptColumnNames(db) {
  if (!db?.prepare) throw new TypeError('A SQLite database is required');
  return new Set(db.prepare('PRAGMA table_info(prompts)').all().map(column => column.name));
}

function reasonJson(terminalReason) {
  if (terminalReason == null) return JSON.stringify({ state: 'INTEGRATION_CONFLICT' });
  if (typeof terminalReason === 'string') {
    const trimmed = terminalReason.trim();
    if (!trimmed) return JSON.stringify({ state: 'INTEGRATION_CONFLICT' });
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      return JSON.stringify({ state: 'INTEGRATION_CONFLICT', headline: trimmed });
    }
  }
  return JSON.stringify(terminalReason);
}

function reasonText(terminalReason) {
  if (typeof terminalReason === 'string' && terminalReason.trim()) return terminalReason.trim();
  if (terminalReason && typeof terminalReason === 'object') {
    return String(terminalReason.headline || terminalReason.reason || terminalReason.state || '').trim();
  }
  return 'Integration finalization was blocked.';
}

export function writeTerminalIntegrationConflict(db, queueRowId, terminalReason, {
  now = new Date(),
  onlyStatuses = null,
} = {}) {
  if (!db?.prepare) throw new TypeError('A SQLite database is required');
  const id = Number(queueRowId);
  if (!Number.isInteger(id) || id <= 0) throw new TypeError('queueRowId is required');
  const parsed = now instanceof Date ? now : new Date(now);
  const iso = Number.isFinite(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
  const columns = promptColumnNames(db);
  const sets = ["status = 'finalizing_blocked'", 'terminal_reason = ?'];
  const values = [reasonJson(terminalReason)];

  if (columns.has('error')) {
    sets.push('error = ?');
    values.push(reasonText(terminalReason));
  }
  if (columns.has('integration_push_state')) sets.push('integration_push_state = NULL');
  if (columns.has('launch_state')) sets.push("launch_state = 'terminal'");
  if (columns.has('completed_at')) {
    sets.push('completed_at = COALESCE(completed_at, ?)');
    values.push(iso);
  }
  if (columns.has('state_deadline_at')) sets.push('state_deadline_at = NULL');
  if (columns.has('next_recheck_at')) sets.push('next_recheck_at = NULL');
  if (columns.has('finalizing_deadline_at')) sets.push('finalizing_deadline_at = NULL');
  if (columns.has('finalizing_started_at')) sets.push('finalizing_started_at = NULL');
  if (columns.has('claimed_by')) sets.push('claimed_by = NULL');
  if (columns.has('lease_started_at')) sets.push('lease_started_at = NULL');
  if (columns.has('owner_pid')) sets.push('owner_pid = NULL');
  if (columns.has('owner_session_id')) sets.push('owner_session_id = NULL');
  const filters = ['id = ?'];
  values.push(id);
  if (columns.has('cancelled_by_user')) filters.push('COALESCE(cancelled_by_user, 0) = 0');
  if (Array.isArray(onlyStatuses) && onlyStatuses.length) {
    filters.push(`status IN (${onlyStatuses.map(() => '?').join(', ')})`);
    values.push(...onlyStatuses);
  }

  const write = db.prepare(`
    UPDATE prompts
       SET ${sets.join(',\n           ')}
     WHERE ${filters.join(' AND ')}
  `).run(...values);

  return { changed: write.changes > 0, id, completedAt: iso };
}
