import { createHash } from 'node:crypto';

const hash = text => createHash('sha256').update(String(text ?? '')).digest('hex');
const parse = value => {
  try { return typeof value === 'string' ? JSON.parse(value) : value || {}; } catch { return {}; }
};

// Submission evidence extends the existing revision ledger; it has no dispatch
// authority. Only the owner approves, regardless of the submitter's read state.
export function ensurePromptSubmissionSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS prompt_submissions (
    queue_row_id INTEGER PRIMARY KEY, submitted_content TEXT NOT NULL,
    submitted_hash TEXT NOT NULL, submitter_json TEXT, seen_hash TEXT,
    read_hash TEXT, read_ranges_json TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS idx_prompt_submissions_session
    ON prompt_submissions(json_extract(submitter_json, '$.sessionId'))
    WHERE submitter_json IS NOT NULL`);
}

export function recordPromptSubmission(db, row, identity = null) {
  db.prepare(`INSERT OR IGNORE INTO prompt_submissions
    (queue_row_id, submitted_content, submitted_hash, submitter_json, seen_hash)
    VALUES (?, ?, ?, ?, ?)`).run(Number(row.id), row.content, hash(row.content),
    identity ? JSON.stringify(identity) : null, hash(row.content));
}

export function promptSubmitterIdentity({ sessionId, callerKey, taskId = null, sourceNode = null } = {}) {
  if (!sessionId || ['local', 'unknown'].includes(sessionId)) return null;
  return { sessionId, callerKey, taskId, sourceNode };
}

function sameSubmitter(stored, caller) {
  const identity = parse(stored);
  return !!caller && identity.sessionId === caller.sessionId
    && identity.callerKey === caller.callerKey && (identity.taskId || null) === (caller.taskId || null);
}

// A linear diff retains the complete changed span, including unchanged lines
// between edits, without a quadratic LCS allocation for large prompt bodies.
export function submittedPromptDiff(before, after) {
  if (before === after) return '';
  const a = String(before).split('\n'), b = String(after).split('\n');
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start
    && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const removed = a.slice(start, a.length - end), added = b.slice(start, b.length - end);
  return ['--- submitted', '+++ current', `@@ -${start + 1},${removed.length} +${start + 1},${added.length} @@`,
    ...removed.map(line => `-${line}`), ...added.map(line => `+${line}`)].join('\n');
}

export function readPromptSubmissionRevision(db, row, { diffOffset = 0, diffLimit = Infinity } = {}) {
  let submission;
  try { submission = db.prepare('SELECT * FROM prompt_submissions WHERE queue_row_id = ?').get(Number(row.id)); }
  catch (error) {
    if (/no such table/.test(error.message)) return null; // Pre-migration read-only worker.
    throw error;
  }
  const revisions = db.prepare(`SELECT revision, actor, acting_node, previous_hash, current_hash, created_at
    FROM prompt_content_revisions WHERE queue_row_id = ? ORDER BY revision`).all(Number(row.id));
  if (!submission) {
    if (!revisions.length) return null;
    const latest = revisions.findLast(revision => revision.previous_hash !== revision.current_hash) || revisions.at(-1);
    return { changedAfterSubmission: hash(row.content) !== revisions[0].previous_hash,
      submittedHash: revisions[0].previous_hash, currentHash: hash(row.content),
      actor: latest.actor, revisedAt: latest.created_at, submitter: null, submitterHasSeenRevision: null,
      revisions, diff: { available: false, text: 'Submitted text was not retained for this legacy row; its revision actors and hashes are available.',
        offset: 0, totalChars: 0, truncated: false, nextOffset: null } };
  }
  const currentHash = hash(row.content);
  const changed = currentHash !== submission.submitted_hash;
  const diff = changed ? submittedPromptDiff(submission.submitted_content, row.content) : '';
  const offset = Math.max(0, Math.min(diff.length, Number(diffOffset) || 0));
  const text = diff.slice(offset, offset + Math.max(1, diffLimit));
  const latest = revisions.findLast(revision => revision.previous_hash !== revision.current_hash) || revisions.at(-1);
  return {
    changedAfterSubmission: changed, submittedHash: submission.submitted_hash, currentHash,
    submitter: parse(submission.submitter_json),
    submitterHasSeenRevision: submission.submitter_json ? submission.seen_hash === currentHash : null,
    actor: latest?.actor || 'unknown', revisedAt: latest?.created_at || null,
    revisions, diff: { text, offset, totalChars: diff.length, truncated: offset + text.length < diff.length,
      nextOffset: offset + text.length < diff.length ? offset + text.length : null },
  };
}

// Called only after transport normalization confirms this diff actually survives
// the response. Reads by the owner or another agent cannot acknowledge it.
export function acknowledgePromptRevision(db, rowId, caller, revision) {
  if (!revision?.changedAfterSubmission) return false;
  return db.transaction(() => {
    const submission = db.prepare('SELECT * FROM prompt_submissions WHERE queue_row_id = ?').get(rowId);
    const row = db.prepare('SELECT content FROM prompts WHERE id = ?').get(rowId);
    if (!submission || !sameSubmitter(submission.submitter_json, caller)
      || hash(row?.content) !== revision.currentHash) return false;
    const ranges = submission.read_hash === revision.currentHash ? parse(submission.read_ranges_json) : [];
    ranges.push([revision.diff.offset, revision.diff.offset + revision.diff.text.length]);
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const range of ranges) {
      const last = merged.at(-1);
      if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
      else merged.push([...range]);
    }
    const seen = merged[0]?.[0] === 0 && merged[0]?.[1] >= revision.diff.totalChars;
    db.prepare(`UPDATE prompt_submissions SET read_hash = ?, read_ranges_json = ?,
      seen_hash = CASE WHEN ? THEN ? ELSE seen_hash END WHERE queue_row_id = ?`)
      .run(revision.currentHash, JSON.stringify(merged), Number(seen), revision.currentHash, rowId);
    return seen;
  })();
}

export function pendingPromptRevisionNotices(db, caller) {
  if (!caller) return [];
  // The ledger supplies hashes; avoid materializing prompt bodies or computing
  // diffs on unrelated tool calls, including after a long session's history grows.
  const rows = db.prepare(`SELECT p.id, p.project, p.prompt_number, s.submitter_json, r.actor
    FROM prompt_submissions s JOIN prompts p ON p.id = s.queue_row_id
    JOIN prompt_content_revisions r ON r.queue_row_id = p.id
      AND r.revision = (SELECT MAX(revision) FROM prompt_content_revisions
        WHERE queue_row_id = p.id AND previous_hash != current_hash)
    WHERE json_extract(s.submitter_json, '$.sessionId') = ?
      AND s.submitter_json IS NOT NULL
      AND r.current_hash != s.submitted_hash AND r.current_hash IS NOT s.seen_hash`).all(caller.sessionId);
  return rows.flatMap(row => {
    if (!sameSubmitter(row.submitter_json, caller)) return [];
    return [{ queueRowId: row.id, project: row.project, promptNumber: row.prompt_number,
      actor: row.actor, read_with: `orbit_get_review_detail(${JSON.stringify({ project: row.project, promptNumber: row.prompt_number, revision_only: true })})` }];
  });
}

export function appendPromptRevisionNotice(result, notices) {
  if (!notices.length) return result;
  return { ...result, content: [...(result?.content || []), { type: 'text', text: JSON.stringify({
    prompt_revision_notice: { note: 'Prompts you submitted were revised. Read the submitted-to-current diff before relying on the original text.', rows: notices },
  }) }] };
}

export function readDeepReviewDetail(db, promptId) {
  const receipt = value => {
    const parsed = parse(value);
    const { finalPrompt, ...detail } = parsed;
    return detail;
  };
  try {
    return db.prepare('SELECT * FROM prompt_deep_review_sessions WHERE prompt_id = ? ORDER BY rowid').all(promptId)
      .map(session => ({ sessionId: session.id, state: session.state, active: !!session.active,
        runnerId: session.runner_id, model: session.model, disposition: session.disposition,
        baseHash: session.base_hash, currentHash: session.current_hash, updatedAt: session.updated_at,
        review: parse(session.review_json), integration: receipt(session.integration_json),
        turns: db.prepare(`SELECT id, kind, state, base_hash, result_json FROM prompt_deep_review_turns
          WHERE session_id = ? ORDER BY rowid`).all(session.id).map(turn => ({ ...turn, result: receipt(turn.result_json), result_json: undefined })),
      }));
  } catch (error) {
    if (/no such table/.test(error.message)) return [];
    throw error;
  }
}
