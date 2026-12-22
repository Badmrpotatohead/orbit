function normalizedInput(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const kind = raw.startsWith('q') || raw.startsWith('Q')
    ? 'queue-row'
    : raw.startsWith('#') ? 'prompt-number' : 'either';
  const key = raw.replace(/^[q#]/i, '').trim().toLowerCase();
  if (!/^\d+(?:[a-z]+|~\d+)?$/i.test(key)) return null;
  return { raw, key, kind };
}

export function resolveSupersessionTarget(db, sourceRow, value) {
  const input = normalizedInput(value);
  const sourceId = Number(sourceRow?.id);
  const project = String(sourceRow?.project || '').trim();
  if (!db?.prepare || !Number.isSafeInteger(sourceId) || sourceId <= 0 || !project || !input) {
    return { ok: false, status: 400, error: 'Enter a superseding queue row (q11275) or prompt number (#6838).' };
  }

  const matches = new Map();
  if (input.kind !== 'prompt-number' && /^\d+$/.test(input.key)) {
    const row = db.prepare('SELECT * FROM prompts WHERE id = ? AND project = ? AND id <> ?')
      .get(Number(input.key), project, sourceId);
    if (row) matches.set(Number(row.id), row);
  }
  if (input.kind !== 'queue-row') {
    const rows = db.prepare(`
      SELECT *
        FROM prompts
       WHERE project = ?
         AND id <> ?
         AND (
           lower(trim(CAST(prompt_number AS TEXT), '#')) = ?
           OR lower(trim(CAST(authoritative_prompt_number AS TEXT), '#')) = ?
         )
       ORDER BY id DESC
    `).all(project, sourceId, input.key, input.key);
    for (const row of rows) matches.set(Number(row.id), row);
  }

  const candidates = [...matches.values()];
  if (!candidates.length) return { ok: false, status: 404, error: `No superseding row matches ${input.raw} in project '${project}'.` };
  if (candidates.length > 1) {
    return { ok: false, status: 409, error: `${input.raw} matches more than one queue row; enter the explicit q-prefixed row ID.` };
  }
  return { ok: true, row: candidates[0], matchedBy: input.kind };
}
