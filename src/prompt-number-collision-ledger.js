// Historical cross-node prompt-number reconciliation for Prompt #6165.
//
// These are data repairs, not history rewrites.  The original number remains
// in the ledger and in the source commit; queue/completion projections use the
// resolved number for the side that was renumbered.

export const PROMPT_NUMBER_COLLISION_LEDGER_VERSION = 1;

const COLLISION_ROWS = [
  {
    originalPromptNumber: '595',
    project: 'studioanchor-reach',
    sourceNode: 'reach-historical',
    resolvedPromptNumber: '595',
    description: 'Center the composer mode pill, keep Ryla seeing attached images on later turns',
    sourceCommit: '6f7a4f7d7354a77c17db204c9175755af451506a',
    commitOnly: true,
  },
  {
    originalPromptNumber: '595',
    project: 'studioanchor-reach',
    sourceNode: 'reach-q1188',
    resolvedPromptNumber: '597',
    description: 'Prevent premature cold contact deletion',
    sourceCommit: '361d0b45f11bed5b11eddc3f9637c1f7ef8058aa',
    queueRowId: 1188,
    commitOnly: true,
  },
  {
    originalPromptNumber: '6131',
    sourceNode: 'ChrisMac',
    resolvedPromptNumber: '6131',
    description: 'Guard canonical publication overlays',
    sourceCommit: 'f29473d09492509273f7e0b1a2bc1ec0266b4c9a',
  },
  {
    originalPromptNumber: '6131',
    sourceNode: 'ChrisPC',
    resolvedPromptNumber: '6156',
    description: 'gate empty run branch reconciliation',
    sourceCommit: '15b3c8cded19a53ae8dbe40274dccf648a4813f2',
  },
  {
    originalPromptNumber: '6132',
    sourceNode: 'ChrisMac',
    resolvedPromptNumber: '6132',
    description: 'Add Needs You bulk actions',
    sourceCommit: '19f21da0addc22b4e3b73049823949e5361f50bc',
  },
  {
    originalPromptNumber: '6132',
    sourceNode: 'ChrisPC',
    resolvedPromptNumber: '6155',
    description: 'preserve failed-run work',
    sourceCommit: 'f1e6e6aff2383fb3eb51fa2a47a31f327b611768',
  },
  {
    originalPromptNumber: '6133',
    sourceNode: 'ChrisMac',
    resolvedPromptNumber: '6133',
    description: 'Sanitize Gemini review response schema',
    sourceCommit: '73819640bff8e9f0824607c7491d4eee53c61d25',
  },
  {
    originalPromptNumber: '6133',
    sourceNode: 'ChrisPC',
    resolvedPromptNumber: '6151',
    description: 'sync canonical checkout after CAS',
    sourceCommit: '369d5162131194c0c1f9ab69ad8386c85685decc',
  },
  {
    originalPromptNumber: '6134',
    sourceNode: 'ChrisMac',
    resolvedPromptNumber: '6134',
    description: 'Add native macOS window controls',
    sourceCommit: '01e5cd9cfbcaf60b41c5ea09022a272d62268117',
  },
  {
    originalPromptNumber: '6134',
    sourceNode: 'ChrisPC',
    resolvedPromptNumber: '6153',
    description: 'Count full titlebar toast width',
    sourceCommit: '16a55764a02ef1e0d5add04b3e8c415ff2002491',
  },
  {
    originalPromptNumber: '6137',
    sourceNode: 'ChrisMac',
    resolvedPromptNumber: '6137',
    description: 'Isolate integration rewrite rows',
    sourceCommit: 'c55014c262bbdf5fae5a473fb930e63b4ef3f2b1',
  },
  {
    originalPromptNumber: '6137',
    sourceNode: 'ChrisPC',
    resolvedPromptNumber: '6157',
    description: 'repair verdict split healer',
    sourceCommit: 'e32eaa92566a6d920369315c35a0405d9e14a83d',
  },
];

export const PROMPT_NUMBER_COLLISION_LEDGER = Object.freeze(
  COLLISION_ROWS.map(row => Object.freeze({ ...row })),
);

const ORIGINAL_NUMBERS = new Set(COLLISION_ROWS.map(row => row.originalPromptNumber));
const RESOLVED_NUMBERS = new Set(COLLISION_ROWS.map(row => row.resolvedPromptNumber));

function normalizeNumber(value) {
  return String(value ?? '').trim().replace(/^#/, '').toLowerCase();
}

function normalizeNode(value) {
  return String(value ?? '').trim().toLowerCase();
}

function normalizeText(value) {
  return String(value ?? '')
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/^\s*(?:prompt\s*)?#?\d+(?:[a-z]+|~\d+)?\s*[-—:]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function textMatches(candidate, row) {
  const candidateText = normalizeText(candidate);
  const expectedText = normalizeText(row.description);
  return !!candidateText && !!expectedText
    && (candidateText === expectedText || candidateText.includes(expectedText) || expectedText.includes(candidateText));
}

function commitMatches(candidate, row) {
  const value = normalizeNumber(candidate);
  return !!value && row.sourceCommit.startsWith(value);
}

function candidateSourceNode(candidate) {
  return candidate?.sourceNode ?? candidate?.source_node ?? candidate?.node ?? null;
}

function candidateDescription(candidate) {
  return candidate?.description ?? candidate?.title ?? candidate?.subject ?? candidate?.content ?? '';
}

function candidateNumber(candidate) {
  return candidate?.promptNumber
    ?? candidate?.prompt_number
    ?? candidate?.number
    ?? candidate?.assignedNumber
    ?? candidate?.assigned_number;
}

function matchingRows(candidate) {
  const number = normalizeNumber(candidateNumber(candidate));
  if (!number || (!ORIGINAL_NUMBERS.has(number) && !RESOLVED_NUMBERS.has(number))) return [];
  const sourceNode = normalizeNode(candidateSourceNode(candidate));
  const description = candidateDescription(candidate);
  const commit = candidate?.commit ?? candidate?.hash ?? candidate?.commitHash;
  const queueRowId = Number(candidate?.queueRowId ?? candidate?.queue_row_id);

  return COLLISION_ROWS.filter(row => {
    if (candidate?.project && candidate.project !== (row.project || 'orbit')) return false;
    const numberMatches = row.originalPromptNumber === number || row.resolvedPromptNumber === number;
    if (!numberMatches) return false;
    if (row.commitOnly) return commitMatches(commit, row)
      || (Number.isSafeInteger(queueRowId) && queueRowId === row.queueRowId);
    if (sourceNode && normalizeNode(row.sourceNode) !== sourceNode) return false;
    if (commitMatches(commit, row)) return true;
    return textMatches(description, row);
  });
}

/**
 * Resolve one queue or completion identity. An original collided number is
 * never guessed from the number alone; source node, description, or commit
 * evidence must select exactly one ledger row.
 */
export function reconcilePromptCollisionEntry(candidate = {}) {
  const matches = matchingRows(candidate);
  if (matches.length !== 1) return null;
  const row = matches[0];
  return {
    ...candidate,
    number: row.resolvedPromptNumber,
    promptNumber: row.resolvedPromptNumber,
    originalPromptNumber: row.originalPromptNumber,
    sourceNode: row.commitOnly ? row.sourceNode : (candidateSourceNode(candidate) || row.sourceNode),
    collisionReconciled: true,
    collisionLedgerKey: `${row.originalPromptNumber}:${normalizeNode(row.sourceNode)}`,
  };
}

export function collisionRowsForNumber(number) {
  const key = normalizeNumber(number);
  return COLLISION_ROWS.filter(row => row.originalPromptNumber === key || row.resolvedPromptNumber === key)
    .map(row => ({ ...row }));
}

export function assertPromptNumberCollisionLedger(entries = PROMPT_NUMBER_COLLISION_LEDGER) {
  const rows = Array.isArray(entries) ? entries : [];
  const byOriginal = new Map();
  const resolved = new Set();
  for (const row of rows) {
    if (!row.originalPromptNumber || !row.resolvedPromptNumber || !row.sourceNode || !row.description) {
      throw new Error('Prompt collision ledger rows require original/resolved numbers, sourceNode, and description.');
    }
    if (resolved.has(row.resolvedPromptNumber)) {
      throw new Error(`Prompt collision ledger resolves two pieces of work to #${row.resolvedPromptNumber}.`);
    }
    resolved.add(row.resolvedPromptNumber);
    const group = byOriginal.get(row.originalPromptNumber) || [];
    group.push(row);
    byOriginal.set(row.originalPromptNumber, group);
  }
  for (const [number, group] of byOriginal) {
    if (group.length !== 2 || new Set(group.map(row => normalizeNode(row.sourceNode))).size !== 2) {
      throw new Error(`Prompt collision #${number} must have exactly two source nodes.`);
    }
  }
  return true;
}

assertPromptNumberCollisionLedger();

function promptDescriptionFromContent(content) {
  const heading = String(content || '').match(/^#{1,4}\s*(?:PROMPT\s*)?#\d+(?:[a-z]+|~\d+)?[^\S\r\n]*(?:[-—:]\s*)?([^\r\n]*)/im);
  return heading?.[1] || content || '';
}

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

export function sourceNodeFromMetadata(metadata = {}) {
  const canonical = metadata?.canonicalRunIdentity || metadata?.canonical_run_identity || {};
  return metadata?.sourceNode
    ?? metadata?.source_node
    ?? canonical.sourceNode
    ?? canonical.source_node
    ?? null;
}

function resolvedContent(content, number) {
  return String(content || '').replace(
    /^(#{1,4}\s*(?:PROMPT\s*)?)#\d+(?:[a-z]+|~\d+)?/im,
    `$1#${number}`,
  );
}

/** Create the durable SQLite ledger and seed the ten historical sides. */
export function ensurePromptNumberCollisionLedgerSchema(db, { now = new Date().toISOString() } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_number_collision_ledger (
      project TEXT NOT NULL DEFAULT 'orbit',
      original_prompt_number TEXT NOT NULL,
      resolved_prompt_number TEXT NOT NULL,
      source_node TEXT NOT NULL,
      description TEXT NOT NULL,
      source_commit TEXT NOT NULL,
      queue_row_id INTEGER,
      state TEXT NOT NULL DEFAULT 'recorded',
      recorded_at TEXT NOT NULL,
      reconciled_at TEXT,
      PRIMARY KEY (original_prompt_number, source_node),
      UNIQUE (resolved_prompt_number),
      CHECK (state IN ('recorded', 'reconciled', 'ambiguous'))
    );
  `);
  const columns = db.prepare(`PRAGMA table_info(prompt_number_collision_ledger)`).all().map(column => column.name);
  if (!columns.includes('project')) db.exec(`ALTER TABLE prompt_number_collision_ledger ADD COLUMN project TEXT NOT NULL DEFAULT 'orbit'`);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO prompt_number_collision_ledger
      (project, original_prompt_number, resolved_prompt_number, source_node, description, source_commit, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of PROMPT_NUMBER_COLLISION_LEDGER) {
    insert.run(
      row.project || 'orbit',
      row.originalPromptNumber,
      row.resolvedPromptNumber,
      row.sourceNode,
      row.description,
      row.sourceCommit,
      now,
    );
  }
}

/**
 * Repair matching hot or archived queue rows in place. The old number and
 * source identity remain in the ledger/metadata; no row is deleted and no
 * commit is rewritten.
 */
export function reconcilePromptNumberCollisionRows(db, { project = 'orbit', now = new Date().toISOString() } = {}) {
  ensurePromptNumberCollisionLedgerSchema(db, { now });
  const originalNumbers = [...ORIGINAL_NUMBERS];
  const placeholders = originalNumbers.map(() => '?').join(',');
  const tables = ['prompts'];
  if (db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prompts_archive'`).get()) {
    tables.push('prompts_archive');
  }
  const rows = tables.flatMap(table => db.prepare(`
    SELECT *, '${table}' AS _collision_source_table FROM ${table}
     WHERE project = ? AND lower(prompt_number) IN (${placeholders})
     ORDER BY id ASC
  `).all(project, ...originalNumbers));
  let reconciled = 0;
  let ambiguous = 0;
  for (const row of rows) {
    const metadata = parseMetadata(row.metadata);
    const identity = reconcilePromptCollisionEntry({
      project,
      promptNumber: row.prompt_number,
      sourceNode: row.source_node || sourceNodeFromMetadata(metadata),
      description: promptDescriptionFromContent(row.content),
      commit: row.commit_verified_hash || row.reported_commit_hash || row.integrated_commit_hash || row.run_commit_hash,
      queueRowId: row.id,
    });
    if (!identity) continue;
    const target = identity.number;
    // The canonical side intentionally keeps its original number. The other
    // source-node row may still carry that same number until this pass reaches
    // it, so only a genuinely different target can conflict with an existing
    // queue row.
    const current = normalizeNumber(row.prompt_number);
    const targetRow = target === current ? null : tables
      .map(table => db.prepare(`
        SELECT id FROM ${table} WHERE project = ? AND lower(prompt_number) = ? LIMIT 1
      `).get(project, target))
      .find(Boolean);
    const ledgerKey = [identity.originalPromptNumber, identity.sourceNode].map(String).join(':');
    if (targetRow) {
      db.prepare(`UPDATE prompt_number_collision_ledger SET state = 'ambiguous', queue_row_id = ?, reconciled_at = ? WHERE original_prompt_number = ? AND source_node = ?`)
        .run(row.id, now, identity.originalPromptNumber, identity.sourceNode);
      ambiguous++;
      continue;
    }
    const nextMetadata = {
      ...metadata,
      sourceNode: identity.sourceNode,
      promptNumberCollision: {
        ledgerKey,
        originalPromptNumber: identity.originalPromptNumber,
        resolvedPromptNumber: target,
        reconciledAt: now,
      },
    };
    db.prepare(`
      UPDATE ${row._collision_source_table}
         SET prompt_number = ?, authoritative_prompt_number = CASE
           WHEN authoritative_prompt_number IS NULL OR lower(authoritative_prompt_number) = lower(?) THEN ?
           ELSE authoritative_prompt_number END,
             content = ?, metadata = ?, updated_at = COALESCE(updated_at, ?)
       WHERE id = ?
    `).run(target, row.prompt_number, target, resolvedContent(row.content, target), JSON.stringify(nextMetadata), now, row.id);
    db.prepare(`UPDATE prompt_number_collision_ledger SET state = 'reconciled', queue_row_id = ?, reconciled_at = ? WHERE original_prompt_number = ? AND source_node = ?`)
      .run(row.id, now, identity.originalPromptNumber, identity.sourceNode);
    reconciled++;
  }
  return { examined: rows.length, reconciled, ambiguous };
}
