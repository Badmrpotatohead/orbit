import { createHash, randomUUID } from 'node:crypto';

export const FINDING_KINDS = Object.freeze(['behavior', 'procedure', 'constraint', 'failed_approach', 'issue']);
export const FINDING_STATUSES = Object.freeze(['lead', 'confirmed', 'stale', 'retired']);
export const FINDING_ACTIONS = Object.freeze(['cited', 'stale', 'retired']);
// #8614 — a decision is a finding recorded with decision: true. Its decision
// status is separate from the finding's evidence status: NULL means "not a
// decision", 'active' is current, 'superseded' names its replacement and date.
export const DECISION_STATUSES = Object.freeze(['active', 'superseded']);
export const DECISION_SUPERSEDE_REASON_MAX_CHARS = 500;
export const ASSERTION_MAX_CHARS = 300;
export const DETAIL_MAX_BYTES = 2 * 1024;
export const EVIDENCE_MAX_BYTES = 1024;
export const FINDINGS_MAX_ITEMS = 3;
export const FINDING_SCOPE_PREFIXES = Object.freeze(['branch', 'task', 'env']);
export const FINDING_EVIDENCE_SHAPES = Object.freeze([
  Object.freeze({ name: 'path', fields: Object.freeze(['path', 'commit']), example: Object.freeze({ path: 'src/project-findings.js', commit: '0123456789abcdef' }) }),
  Object.freeze({ name: 'command', fields: Object.freeze(['command', 'outcome', 'commit']), example: Object.freeze({ command: 'node --check src/project-findings.js', outcome: 'Syntax check passed.', commit: '0123456789abcdef' }) }),
  Object.freeze({ name: 'prompt_number', fields: Object.freeze(['prompt_number']), example: Object.freeze({ prompt_number: '8184' }) }),
]);
export const FINDING_SEARCH_MAX_TERMS = 24;
// Measured against the 137 live Orbit findings: the 28 pairs in the three
// known duplicate groups have minimum trigram Dice 0.307 and word overlap 0.147.
export const FINDING_DUPLICATE_SIMILARITY_THRESHOLD = 0.30;
export const FINDING_DUPLICATE_WORD_OVERLAP_THRESHOLD = 0.14;

const FINDING_DUPLICATE_STOPWORDS = new Set([
  'the', 'and', 'this', 'that', 'for', 'with', 'from', 'run', 'agent', 'prompt',
  'orbit', 'project', 'worktree', 'tests', 'test', 'only', 'when', 'whose', 'not',
  'can', 'are', 'has', 'its', 'into', 'before', 'without', 'because', 'requires',
  'through', 'under', 'here', 'then', 'does', 'same',
]);

const FINDING_SEARCH_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'in', 'into', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was',
  'were', 'with', 'without', 'about', 'across', 'after', 'also', 'before', 'does',
  'every', 'only', 'still', 'than', 'then', 'these', 'those', 'use', 'using',
  'your', 'prompt', 'complexity', 'audit', 'board', 'depends_on', 'failure',
  'conditions', 'tests', 'register', 'completion', 'commit', 'files', 'changed',
  'notes', 'low', 'medium', 'high', 'ludicrous', 'true', 'false', 'completion_log.md',
]);

function bytes(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8');
}

function findingAssertionWords(assertion) {
  return String(assertion || '').normalize('NFKC').toLocaleLowerCase().match(/[a-z0-9_]+/g) || [];
}

function findingAssertionTrigrams(assertion) {
  const normalized = findingAssertionWords(assertion).join(' ');
  const grams = new Set();
  for (let index = 0; index < normalized.length - 2; index += 1) grams.add(normalized.slice(index, index + 3));
  return grams;
}

export function findingDuplicateSimilarity(left, right) {
  const a = findingAssertionTrigrams(left);
  const b = findingAssertionTrigrams(right);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return 2 * shared / (a.size + b.size);
}

export function areNearDuplicateFindings(left, right) {
  return findingDuplicateSimilarity(left, right) >= FINDING_DUPLICATE_SIMILARITY_THRESHOLD
    && findingWordOverlap(left, right) >= FINDING_DUPLICATE_WORD_OVERLAP_THRESHOLD
    && hasSharedFindingPhrase(left, right);
}

function findingWordOverlap(left, right) {
  const meaningful = assertion => new Set(findingAssertionWords(assertion)
    .filter(word => word.length >= 3 && !FINDING_DUPLICATE_STOPWORDS.has(word)));
  const a = meaningful(left);
  const b = meaningful(right);
  const union = new Set([...a, ...b]);
  if (!union.size) return 0;
  return [...a].filter(word => b.has(word)).length / union.size;
}

function findingAssertionBigrams(assertion) {
  const words = findingAssertionWords(assertion);
  const pairs = new Set();
  for (let index = 0; index < words.length - 1; index += 1) {
    if (words[index].length < 3 || words[index + 1].length < 3) continue;
    pairs.add(`${words[index]} ${words[index + 1]}`);
  }
  return pairs;
}

function hasSharedFindingPhrase(left, right) {
  const phrases = findingAssertionBigrams(left);
  return [...findingAssertionBigrams(right)].some(phrase => phrases.has(phrase));
}

function findingOriginRunner(run) {
  let metadata = run?.metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = null; }
  }
  const runner = metadata?.agentPromptComposition?.runner;
  if (typeof runner === 'string' && runner.trim()) return runner.trim();
  // Direct author sessions have no queued composition. Preserve their stable
  // identity, but never persist a queue process label for a queued run whose
  // composition metadata is missing.
  return run?.id == null && typeof run?.claimed_by === 'string' && run.claimed_by.trim()
    ? run.claimed_by.trim()
    : null;
}

export function normalizeFindingAssertion(assertion) {
  return String(assertion || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

export function isSelfFindingCitation(originRun, citationRun) {
  return (originRun == null && citationRun == null)
    || (originRun != null && citationRun != null && Number(originRun) === Number(citationRun));
}

export function fingerprintFinding(assertion, evidence) {
  const paths = (evidence || []).map(item => String(item?.path || '').trim()).filter(Boolean).sort();
  return createHash('sha256').update(`${normalizeFindingAssertion(assertion)}\n${paths.join('\n')}`, 'utf8').digest('hex');
}

export function extractFindingSearchTerms(query, { paths = [], projectSlug = '' } = {}) {
  const excluded = new Set(FINDING_SEARCH_STOPWORDS);
  const addExcluded = value => {
    const normalized = String(value || '').trim().toLocaleLowerCase();
    if (normalized) excluded.add(normalized);
  };
  addExcluded(projectSlug);
  for (const path of paths) addExcluded(path);

  const firstSeen = new Map();
  const source = String(query || '').normalize('NFKC').toLocaleLowerCase();
  for (const raw of source.match(/[a-z0-9_./-]+/g) || []) {
    const term = raw.replace(/^[./]+|[./]+$/g, '');
    if (!term || excluded.has(term) || firstSeen.has(term)) continue;
    if (term.length < 5 && !/[0-9_.\/]/.test(term)) continue;
    firstSeen.set(term, firstSeen.size);
  }

  // Longer terms are generally more discriminating. The first-seen tie break
  // keeps the query stable without depending on database row order.
  return [...firstSeen.entries()]
    .sort(([left, leftIndex], [right, rightIndex]) => right.length - left.length || leftIndex - rightIndex)
    .slice(0, FINDING_SEARCH_MAX_TERMS)
    .map(([term]) => term);
}

export function ensureProjectFindingsSchema(db, { projects = null } = {}) {
  // Existing audit tables describe queue and prompt lifecycle, not a finding's
  // citation/retirement history. Keep this narrow, additive event stream local
  // to findings rather than overloading a semantically unrelated audit log.
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_findings (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      project TEXT NOT NULL,
      assertion TEXT NOT NULL,
      detail TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('behavior', 'procedure', 'constraint', 'failed_approach', 'issue')),
      scope TEXT NOT NULL,
      evidence TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('lead', 'confirmed', 'stale', 'retired')) DEFAULT 'lead',
      status_reason TEXT,
      origin_run INTEGER,
      origin_runner TEXT,
      observed_commit TEXT,
      observed_commit_source TEXT,
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      brief_count INTEGER NOT NULL DEFAULT 0,
      cite_count INTEGER NOT NULL DEFAULT 0,
      last_cited_run INTEGER,
      last_briefed_at TEXT,
      last_briefed_run INTEGER,
      archived_at TEXT,
      checked_commit TEXT,
      UNIQUE(project_id, fingerprint)
    );
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(project_findings)').all().map(column => column.name));
  if (!columns.has('project_id')) db.exec('ALTER TABLE project_findings ADD COLUMN project_id TEXT');
  if (!columns.has('observed_commit_source')) db.exec('ALTER TABLE project_findings ADD COLUMN observed_commit_source TEXT');
  if (!columns.has('last_briefed_at')) db.exec('ALTER TABLE project_findings ADD COLUMN last_briefed_at TEXT');
  if (!columns.has('last_briefed_run')) db.exec('ALTER TABLE project_findings ADD COLUMN last_briefed_run INTEGER');
  if (!columns.has('archived_at')) db.exec('ALTER TABLE project_findings ADD COLUMN archived_at TEXT');
  if (!columns.has('distinct_override')) db.exec('ALTER TABLE project_findings ADD COLUMN distinct_override INTEGER NOT NULL DEFAULT 0');
  // #8614 — decision status, additive only. Existing rows stay NULL (not decisions).
  if (!columns.has('decision_status')) db.exec('ALTER TABLE project_findings ADD COLUMN decision_status TEXT');
  if (!columns.has('superseded_by')) db.exec('ALTER TABLE project_findings ADD COLUMN superseded_by TEXT');
  if (!columns.has('superseded_at')) db.exec('ALTER TABLE project_findings ADD COLUMN superseded_at TEXT');
  if (!columns.has('superseded_reason')) db.exec('ALTER TABLE project_findings ADD COLUMN superseded_reason TEXT');
  if (!columns.has('superseded_actor')) db.exec('ALTER TABLE project_findings ADD COLUMN superseded_actor TEXT');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_project_findings_project_id_status ON project_findings(project_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_project_findings_project_id_archived ON project_findings(project_id, archived_at, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_project_findings_project_status ON project_findings(project, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_project_findings_project_archived ON project_findings(project, archived_at, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_project_findings_origin_run ON project_findings(origin_run);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_findings_briefing_cursors (
      project TEXT,
      project_id TEXT,
      last_mode TEXT NOT NULL CHECK (last_mode IN ('on', 'off')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_by_run INTEGER,
      UNIQUE(project_id)
    );
  `);
  const cursorColumns = new Set(db.prepare('PRAGMA table_info(project_findings_briefing_cursors)').all().map(column => column.name));
  if (!cursorColumns.has('project_id')) db.exec('ALTER TABLE project_findings_briefing_cursors ADD COLUMN project_id TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_findings_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      finding_id TEXT NOT NULL REFERENCES project_findings(id),
      project_id TEXT,
      project TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('cited', 'stale', 'retired')),
      reason TEXT,
      run_id INTEGER,
      actor TEXT NOT NULL,
      self INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);
  const eventColumns = new Set(db.prepare('PRAGMA table_info(project_findings_events)').all().map(column => column.name));
  if (!eventColumns.has('project_id')) db.exec('ALTER TABLE project_findings_events ADD COLUMN project_id TEXT');
  if (!eventColumns.has('self')) db.exec('ALTER TABLE project_findings_events ADD COLUMN self INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_project_findings_events_finding ON project_findings_events(finding_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_project_findings_events_run ON project_findings_events(run_id);
    CREATE INDEX IF NOT EXISTS idx_project_findings_events_project_id ON project_findings_events(project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_project_findings_briefing_cursor_project_id ON project_findings_briefing_cursors(project_id);
  `);
  if (projects && typeof projects === 'object') {
    for (const [slug, project] of Object.entries(projects)) {
      const projectId = typeof project?.id === 'string' && project.id.trim() ? project.id.trim() : null;
      if (!projectId) continue;
      db.prepare('UPDATE project_findings SET project_id = ? WHERE project = ? AND project_id IS NULL').run(projectId, slug);
      db.prepare('UPDATE project_findings_briefing_cursors SET project_id = ? WHERE project = ? AND project_id IS NULL').run(projectId, slug);
      db.prepare('UPDATE project_findings_events SET project_id = ? WHERE project = ? AND project_id IS NULL').run(projectId, slug);
    }
  }
}

export function mostCommonFindingEvidenceCommit(evidence = []) {
  const counts = new Map();
  for (const item of Array.isArray(evidence) ? evidence : []) {
    const commit = String(item?.commit || '').trim().toLowerCase();
    if (!/^[0-9a-f]{7,64}$/.test(commit)) continue;
    const current = counts.get(commit);
    if (current) current.count += 1;
    else counts.set(commit, { commit, count: 1, first: counts.size });
  }
  return [...counts.values()]
    .sort((left, right) => right.count - left.count || left.first - right.first)
    .at(0)?.commit || null;
}

export async function backfillProjectFindingsObservedCommits(db, {
  project = null,
  resolveCommit,
} = {}) {
  ensureProjectFindingsSchema(db);
  if (typeof resolveCommit !== 'function') return { resolved: 0, unresolved: 0 };
  const rows = db.prepare(`SELECT id, project, evidence, status_reason
    FROM project_findings
    WHERE observed_commit IS NULL AND COALESCE(observed_commit_source, '') <> 'evidence-ancestry'${project ? ' AND project = ?' : ''}
    ORDER BY id`).all(...(project ? [project] : []));
  let resolved = 0;
  let unresolved = 0;
  const update = db.prepare(`UPDATE project_findings
    SET observed_commit = ?, observed_commit_source = 'evidence-backfill',
        status_reason = CASE WHEN NULLIF(TRIM(status_reason), '') IS NULL
          THEN 'observed commit backfilled from finding evidence' ELSE status_reason END,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ? AND observed_commit IS NULL AND COALESCE(observed_commit_source, '') <> 'evidence-ancestry'`);
  const noteUnresolved = db.prepare(`UPDATE project_findings
    SET status_reason = CASE WHEN NULLIF(TRIM(status_reason), '') IS NULL
          THEN 'observed commit unresolved: no canonical evidence commit' ELSE status_reason END,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ? AND observed_commit IS NULL AND COALESCE(observed_commit_source, '') <> 'evidence-ancestry'
      AND NULLIF(TRIM(status_reason), '') IS NULL`);
  for (const row of rows) {
    let evidence;
    try { evidence = JSON.parse(row.evidence); } catch { evidence = []; }
    const candidate = mostCommonFindingEvidenceCommit(evidence);
    const commit = candidate ? await resolveCommit(candidate, row) : null;
    if (/^[0-9a-f]{40,64}$/i.test(String(commit || ''))) {
      const result = update.run(String(commit).toLowerCase(), row.id);
      if (Number(result.changes || 0) === 1) resolved += 1;
    } else {
      noteUnresolved.run(row.id);
      unresolved += 1;
    }
  }
  return { resolved, unresolved };
}

// Wiki pilot cache invalidation is additive and must never create a cyclic
// import with project-findings-wiki.js: writers here notify a listener set
// instead of importing the cache module directly.
const _writeListeners = new Set();
export function onProjectFindingsWrite(fn) {
  _writeListeners.add(fn);
  return () => _writeListeners.delete(fn);
}
export function notifyProjectFindingsWrite(project) {
  for (const fn of _writeListeners) {
    try { fn(project); } catch { /* a listener failure must never break a findings write */ }
  }
}

function validEvidenceItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const text = value => typeof value === 'string' && value.trim().length > 0;
  return FINDING_EVIDENCE_SHAPES.some(shape => shape.fields.every(field => {
    if (field === 'commit' && item.commit == null) return true;
    const value = item[field];
    return field === 'prompt_number'
      ? (typeof value === 'string' || typeof value === 'number') && String(value).trim().length > 0
      : text(value);
  }));
}

function hasDurableEvidenceItem(evidence) {
  return evidence.some(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const text = value => typeof value === 'string' && value.trim().length > 0;
    return text(item.path) || text(item.command);
  });
}

function validScope(scope) {
  const value = String(scope || '').trim();
  return value === 'project' || new RegExp(`^(${FINDING_SCOPE_PREFIXES.join('|')}):[^\\s].*$`).test(value);
}

const findingEvidenceShapeText = () => FINDING_EVIDENCE_SHAPES.map(shape => `{${shape.fields.join(', ')}}`).join(', ');

export function findingsAddToolContract() {
  const scopeShapes = ['project', ...FINDING_SCOPE_PREFIXES.map(prefix => `${prefix}:<${prefix === 'task' ? 'prompt-number' : prefix === 'branch' ? 'name' : 'label'}>`)].join(', ');
  const evidenceShapes = findingEvidenceShapeText();
  const examples = FINDING_EVIDENCE_SHAPES.map(shape => JSON.stringify(shape.example)).join('; ');
  const description = [
    `Store between one and ${FINDINGS_MAX_ITEMS} evidence-backed project findings. Each finding requires a non-empty assertion of at most ${ASSERTION_MAX_CHARS} characters; optional detail is limited to ${DETAIL_MAX_BYTES} bytes.`,
    `kind must be one of: ${FINDING_KINDS.join(', ')}. scope must be exactly ${scopeShapes}. evidence must be a non-empty array no larger than ${EVIDENCE_MAX_BYTES} bytes, with at least one item containing a non-empty path or command; prompt_number-only evidence is rejected.`,
    `Every evidence item must match one of these shapes (commit may be omitted for a lead): ${evidenceShapes}. Examples: ${examples}. A prompt_number item is valid only alongside at least one path or command item.`,
    'The assertion, detail, and evidence are checked for secret-shaped values. distinct is optional and must be a boolean; set true only for a genuinely different finding to override near-duplicate refusal.',
    'decision is optional and must be a boolean; set true to record the finding as an active project decision (usually kind constraint). Decisions are what orbit_plan_check checks plans against; replace one with orbit_decision_supersede.',
    'The project and actor come from the authenticated session; an optional project must match it. Near duplicates return the existing finding to cite.',
  ].join(' ');
  const evidenceDescription = `A non-empty array no larger than ${EVIDENCE_MAX_BYTES} bytes. Include at least one item with a non-empty path or command; prompt_number-only evidence is rejected. Each item must match one of: ${evidenceShapes}. Examples: ${examples}.`;
  return {
    description,
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional compatibility field; when supplied it must match the authenticated session project.' },
        run_id: { type: 'number', description: 'Queue row ID for the run that observed these findings.' },
        findings: {
          anyOf: [{ type: 'array' }, { type: 'object' }, { type: 'string' }], minItems: 1, maxItems: FINDINGS_MAX_ITEMS,
          description: `Provide one to ${FINDINGS_MAX_ITEMS} findings. A single object or JSON string is accepted. Missing scope defaults to project; obvious kind synonyms and bare evidence paths are corrected.`,
          items: {
            type: 'object',
            properties: {
              assertion: { type: 'string', minLength: 1, maxLength: ASSERTION_MAX_CHARS, description: `Required non-empty text, at most ${ASSERTION_MAX_CHARS} characters.` },
              detail: { type: 'string', description: `Optional text, at most ${DETAIL_MAX_BYTES} bytes.` },
              kind: { type: 'string', description: `One of: ${FINDING_KINDS.join(', ')}.` },
              scope: { type: 'string', description: `Must be exactly ${scopeShapes}.` },
              evidence: { anyOf: [{ type: 'array' }, { type: 'string' }], minItems: 1, description: evidenceDescription, items: { anyOf: [{ type: 'object' }, { type: 'string' }], examples: FINDING_EVIDENCE_SHAPES.map(shape => ({ ...shape.example })) } },
              distinct: { type: 'boolean', description: 'Optional boolean. Set true only for a genuinely different finding to override near-duplicate refusal.' },
              decision: { type: 'boolean', description: 'Optional boolean. Set true to record this finding as an active project decision.' },
            },
            required: ['assertion', 'kind', 'evidence'],
          },
        },
      },
      required: ['findings'],
    },
  };
}

export function validateFindingInput(input, { scanForSecrets } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'finding must be an object with assertion, kind, scope, evidence, and optional detail and distinct fields.' };
  const problems = [];
  let code;
  const reject = (message, reason) => { problems.push(message); if (reason) code = reason; };
  const assertion = typeof input.assertion === 'string' ? input.assertion.trim() : '';
  if (!assertion) reject(`assertion is required and must be non-empty text of at most ${ASSERTION_MAX_CHARS} characters.`);
  if (assertion.length > ASSERTION_MAX_CHARS) reject(`assertion must be non-empty text of at most ${ASSERTION_MAX_CHARS} characters.`);
  const detail = input.detail == null ? null : String(input.detail);
  if (detail != null && bytes(detail) > DETAIL_MAX_BYTES) reject(`detail must be text no larger than ${DETAIL_MAX_BYTES} bytes.`);
  if (!FINDING_KINDS.includes(input.kind)) reject(`kind must be one of: ${FINDING_KINDS.join(', ')}.`);
  if (!validScope(input.scope)) reject(`scope must be exactly project or <prefix>:<value>, where prefix is one of ${FINDING_SCOPE_PREFIXES.join(', ')}.`);
  if (!Array.isArray(input.evidence) || input.evidence.length < 1) reject(`evidence must be a non-empty array containing at least one ${findingEvidenceShapeText()} item.`);
  if (Array.isArray(input.evidence) && !hasDurableEvidenceItem(input.evidence)) reject(`evidence must contain at least one item with a non-empty path or command; prompt_number-only evidence is not accepted. Accepted item shapes: ${findingEvidenceShapeText()}.`);
  if (Array.isArray(input.evidence) && !input.evidence.every(validEvidenceItem)) reject(`evidence items must match one of: ${findingEvidenceShapeText()}.`);
  const evidence = JSON.stringify(input.evidence ?? null);
  if (bytes(evidence) > EVIDENCE_MAX_BYTES) reject(`evidence must be at most ${EVIDENCE_MAX_BYTES} bytes and use only accepted evidence item shapes: ${findingEvidenceShapeText()}.`);
  for (const [field, value] of [['assertion', assertion], ['detail', detail || ''], ['evidence', evidence]]) {
    const scan = scanForSecrets?.(value);
    if (scan?.found || scan?.scanned === false) reject(`${field} must not contain a secret-shaped value and must match its accepted field shape.`, 'secret_detected');
  }
  if (input.distinct != null && typeof input.distinct !== 'boolean') reject('distinct must be a boolean when provided.');
  if (input.decision != null && typeof input.decision !== 'boolean') reject('decision must be a boolean when provided.');
  if (problems.length) return { error: problems.join(' '), problems, code };
  return { value: { assertion, detail, kind: input.kind, scope: String(input.scope).trim(), evidence: input.evidence, distinct: input.distinct === true, ...(input.decision === true ? { decision: true } : {}) } };
}

export function findDuplicateProjectFinding(db, { project, projectId = null, finding }) {
  const paths = finding.evidence.map(item => item.path).filter(Boolean);
  const candidates = searchProjectFindings(db, {
    project, projectId, projectSlug: project, query: finding.assertion, paths, limit: -1,
  });
  return candidates
    .map(candidate => ({ candidate, similarity: findingDuplicateSimilarity(finding.assertion, candidate.assertion) }))
    .filter(({ candidate }) => areNearDuplicateFindings(finding.assertion, candidate.assertion))
    .sort((left, right) => right.similarity - left.similarity)[0]?.candidate || null;
}

export function addProjectFinding(db, {
  project, projectId = null, finding, run, actor, observedCommit, observedCommitSource = null, statusReason = null,
}) {
  ensureProjectFindingsSchema(db);
  const fingerprint = fingerprintFinding(finding.assertion, finding.evidence);
  const existing = projectId
    ? db.prepare('SELECT id FROM project_findings WHERE (project_id = ? OR (project_id IS NULL AND project = ?)) AND fingerprint = ?').get(projectId, project, fingerprint)
    : db.prepare('SELECT id FROM project_findings WHERE project = ? AND fingerprint = ?').get(project, fingerprint);
  if (existing) return { id: existing.id, matched: true };
  if (!finding.distinct && finding.evidence.some(item => item.path || item.command)) {
    const duplicate = findDuplicateProjectFinding(db, { project, projectId, finding });
    if (duplicate) return { duplicate_of: duplicate.id, assertion: duplicate.assertion, hint: 'cite this finding instead' };
  }
  const id = randomUUID();
  db.prepare(`INSERT INTO project_findings
    (id, project_id, project, assertion, detail, kind, scope, evidence, status, origin_run, origin_runner, observed_commit, observed_commit_source, status_reason, fingerprint, distinct_override, decision_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'lead', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, projectId || null, project, finding.assertion, finding.detail, finding.kind, finding.scope, JSON.stringify(finding.evidence), run.id, findingOriginRunner(run), observedCommit || null, observedCommitSource || null, statusReason || null, fingerprint, finding.distinct ? 1 : 0, finding.decision === true ? 'active' : null);
  notifyProjectFindingsWrite(project);
  return { id, matched: false, ...(finding.distinct ? { distinct: true } : {}), ...(finding.decision === true ? { decision_status: 'active' } : {}) };
}

export function searchProjectFindings(db, {
  project, projectId = null,
  query,
  paths = [],
  scope = null,
  status = null,
  limit = 10,
  includeArchived = false,
  metadata = null,
  projectSlug = project,
  decision = null,
} = {}) {
  ensureProjectFindingsSchema(db);
  const where = projectId ? ['(project_id = ? OR (project_id IS NULL AND project = ?))'] : ['project = ?'];
  // #8614 — 'any' limits a search to decisions; 'active' / 'superseded' to one decision status.
  if (decision === 'any') where.push('decision_status IS NOT NULL');
  else if (DECISION_STATUSES.includes(decision)) where.push(`decision_status = '${decision}'`);
  const terms = extractFindingSearchTerms(query, { paths, projectSlug });
  const normalizedPaths = [...new Set((Array.isArray(paths) ? paths : [])
    .map(path => String(path || '').trim().toLocaleLowerCase()).filter(Boolean))];
  const searchable = "instr(lower(assertion), ?) > 0 OR instr(lower(COALESCE(detail, '')), ?) > 0 OR instr(lower(evidence), ?) > 0";
  const termHitExpression = terms.length
    ? terms.map(() => `CASE WHEN (${searchable}) THEN 1 ELSE 0 END`).join(' + ')
    : '0';
  const pathHitExpression = normalizedPaths.length
    ? normalizedPaths.map(() => 'CASE WHEN instr(lower(evidence), ?) > 0 THEN 1 ELSE 0 END').join(' + ')
    : '0';
  if (scope) where.push('scope = ?');
  if (!includeArchived) where.push('archived_at IS NULL');
  // 'all' is the Wiki page's explicit request for every status (grouped by
  // the caller), distinct from the default lead/confirmed-only Wiki browse.
  if (status && status !== 'all') where.push('status = ?');
  else if (!status) where.push("status NOT IN ('stale', 'retired')");

  const scoreParams = [];
  for (const term of terms) scoreParams.push(term, term, term);
  for (const path of normalizedPaths) scoreParams.push(path);
  const filterParams = projectId ? [projectId, project] : [project];
  if (scope) filterParams.push(scope);
  if (status && status !== 'all') filterParams.push(status);
  // An empty query is the deliberate Wiki browse mode. A non-empty query
  // with only boilerplate must still return nothing rather than browse all.
  const hasSearch = terms.length || normalizedPaths.length || String(query || '').trim().length > 0;
  const eligibility = hasSearch ? 'WHERE (term_hits >= 2 OR path_hits >= 1)' : '';
  const rows = db.prepare(`WITH scored AS (
      SELECT id, project_id, project, assertion, detail, kind, scope, evidence, status, status_reason, origin_run, origin_runner, brief_count, cite_count, last_cited_run, last_briefed_at, last_briefed_run, archived_at, observed_commit, observed_commit_source, checked_commit, created_at, updated_at, decision_status, superseded_by, superseded_at, superseded_reason,
        ${termHitExpression} AS term_hits,
        ${pathHitExpression} AS path_hits
      FROM project_findings
      WHERE ${where.join(' AND ')}
    )
    SELECT id, project_id, project, assertion, detail, kind, scope, evidence, status, status_reason, origin_run, origin_runner, brief_count, cite_count, last_cited_run, last_briefed_at, last_briefed_run, archived_at, observed_commit, observed_commit_source, checked_commit, created_at, updated_at, decision_status, superseded_by, superseded_at, superseded_reason
    FROM scored
    ${eligibility}
    ORDER BY term_hits DESC, path_hits DESC, CASE status WHEN 'confirmed' THEN 0 WHEN 'lead' THEN 1 ELSE 2 END, updated_at DESC, created_at DESC, id ASC
    LIMIT ?`).all(...scoreParams, ...filterParams, Math.trunc(limit));
  if (metadata && typeof metadata === 'object') {
    metadata.terms = terms;
    metadata.candidateCount = rows.length;
  }
  return rows.map(row => presentFindingRow({ ...row, evidence: JSON.parse(row.evidence) }));
}

// #8614 — ordinary findings keep their existing shape. A decision carries its
// status; a superseded one also says plainly that it is not current.
export function presentFindingRow(row) {
  const { decision_status: decisionStatus, superseded_by: supersededBy, superseded_at: supersededAt, superseded_reason: supersededReason, ...rest } = row;
  if (!decisionStatus) return rest;
  if (decisionStatus !== 'superseded') return { ...rest, decision_status: decisionStatus, current: true };
  return {
    ...rest,
    decision_status: 'superseded',
    current: false,
    superseded_by: supersededBy || null,
    superseded_at: supersededAt || null,
    superseded_reason: supersededReason || null,
    notice: `SUPERSEDED${supersededAt ? ` on ${String(supersededAt).slice(0, 10)}` : ''}${supersededBy ? ` by ${supersededBy}` : ''}; not a current decision.`,
  };
}

function decisionRow(db, { project, projectId, id }) {
  const row = db.prepare('SELECT id, project_id, project, assertion, decision_status, superseded_by, created_at FROM project_findings WHERE id = ?').get(id);
  if (!row) return { error: 'decision_not_found' };
  if (row.project !== project || (projectId && row.project_id && row.project_id !== projectId)) return { error: 'project_scope_mismatch' };
  if (!row.decision_status) return { error: 'not_a_decision' };
  return { row };
}

// Validates a supersession without changing anything, so the caller can refuse
// before raising a confirmation card. Returns both rows on success.
export function checkProjectDecisionSupersede(db, { project, projectId = null, id, replacedBy, reason }) {
  ensureProjectFindingsSchema(db);
  const normalizedReason = String(reason || '').trim();
  if (!normalizedReason) return { error: 'reason_required' };
  if (normalizedReason.length > DECISION_SUPERSEDE_REASON_MAX_CHARS) return { error: 'reason_too_long' };
  const targetId = String(id || '').trim();
  const replacementId = String(replacedBy || '').trim();
  if (!targetId || !replacementId) return { error: 'invalid_id' };
  if (targetId === replacementId) return { error: 'self_supersede' };
  const target = decisionRow(db, { project, projectId, id: targetId });
  if (target.error) return target;
  if (target.row.decision_status !== 'active') return { error: 'decision_not_active', superseded_by: target.row.superseded_by || null };
  const replacement = decisionRow(db, { project, projectId, id: replacementId });
  if (replacement.error) return { error: replacement.error === 'decision_not_found' ? 'replacement_not_found' : `replacement_${replacement.error}` };
  if (replacement.row.decision_status !== 'active') return { error: 'replacement_not_active' };
  return { target: target.row, replacement: replacement.row, reason: normalizedReason };
}

export function supersedeProjectDecision(db, { project, projectId = null, id, replacedBy, reason, actor = null, now = null }) {
  const checked = checkProjectDecisionSupersede(db, { project, projectId, id, replacedBy, reason });
  if (checked.error) return checked;
  const supersededAt = now || new Date().toISOString();
  const changed = db.prepare(`UPDATE project_findings
    SET decision_status = 'superseded', superseded_by = ?, superseded_at = ?, superseded_reason = ?, superseded_actor = ?,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ? AND decision_status = 'active'`).run(checked.replacement.id, supersededAt, checked.reason, actor, checked.target.id);
  if (Number(changed.changes || 0) !== 1) return { error: 'decision_not_active' };
  notifyProjectFindingsWrite(project);
  return {
    id: checked.target.id,
    decision_status: 'superseded',
    superseded_by: checked.replacement.id,
    superseded_at: supersededAt,
    superseded_reason: checked.reason,
    replacement: { id: checked.replacement.id, assertion: checked.replacement.assertion },
  };
}

// Attach the replacing decision's text to superseded rows so a reader sees what
// is current without a second call.
export function attachDecisionReplacements(db, rows = []) {
  const ids = [...new Set(rows.filter(row => row?.decision_status === 'superseded' && row.superseded_by).map(row => row.superseded_by))];
  if (!ids.length) return rows;
  const replacements = new Map(db.prepare(`SELECT id, assertion, decision_status FROM project_findings WHERE id IN (${ids.map(() => '?').join(', ')})`)
    .all(...ids).map(row => [row.id, row]));
  return rows.map(row => {
    const replacement = row?.decision_status === 'superseded' ? replacements.get(row.superseded_by) : null;
    return replacement
      ? { ...row, replacement: { id: replacement.id, assertion: replacement.assertion, decision_status: replacement.decision_status } }
      : row;
  });
}

export function markProjectFinding(db, { project, projectId = null, id, action, reason = null, runId, actor }) {
  ensureProjectFindingsSchema(db);
  const row = db.prepare('SELECT id, project_id, project, status, origin_run FROM project_findings WHERE id = ?').get(id);
  if (!row) return { error: 'finding_not_found' };
  if (row.project !== project || (projectId && row.project_id && row.project_id !== projectId)) return { error: 'project_scope_mismatch' };
  if (!FINDING_ACTIONS.includes(action)) return { error: 'invalid_action' };
  if ((action === 'stale' || action === 'retired') && !String(reason || '').trim()) return { error: 'reason_required' };
  const self = action === 'cited'
    && isSelfFindingCitation(row.origin_run, runId)
    ? 1
    : 0;
  if (action === 'cited') {
    if (!self) {
      db.prepare("UPDATE project_findings SET cite_count = cite_count + 1, last_cited_run = ?, last_briefed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), last_briefed_run = ?, archived_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(runId, runId, id);
    }
  } else {
    db.prepare("UPDATE project_findings SET status = ?, status_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(action, String(reason).trim(), id);
  }
  db.prepare('INSERT INTO project_findings_events (finding_id, project_id, project, action, reason, run_id, actor, self) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, projectId || row.project_id || null, project, action, reason ? String(reason).trim() : null, runId, actor, self);
  notifyProjectFindingsWrite(project);
  return { id, action, status: action === 'cited' ? row.status : action };
}

function parseFindingEvidence(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Evidence-path maintenance is deliberately separate from markProjectFinding:
// a rename changes how a finding is located, not whether its status has been
// earned. Keep the existing event action vocabulary for older databases and
// carry the evidence-check outcome in the reason.
export function rewriteProjectFindingEvidencePath(db, {
  project, projectId = null, id, oldPath, newPath, runId, actor,
} = {}) {
  ensureProjectFindingsSchema(db);
  const row = db.prepare('SELECT id, project_id, project, status, assertion, evidence FROM project_findings WHERE id = ?').get(id);
  if (!row) return { error: 'finding_not_found' };
  if (row.project !== project || (projectId && row.project_id && row.project_id !== projectId)) return { error: 'project_scope_mismatch' };
  const from = String(oldPath || '').trim().replace(/\\/g, '/');
  const to = String(newPath || '').trim().replace(/\\/g, '/');
  if (!from || !to || from === to) return { id, changed: false, status: row.status, evidence: parseFindingEvidence(row.evidence) };
  const evidence = parseFindingEvidence(row.evidence);
  let changed = false;
  const updatedEvidence = evidence.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const path = String(item.path || '').trim().replace(/\\/g, '/');
    if (path !== from) return item;
    changed = true;
    return { ...item, path: to };
  });
  if (!changed) return { id, changed: false, status: row.status, evidence };
  const reason = `path renamed ${from} -> ${to}`;
  const fingerprint = fingerprintFinding(row.assertion, updatedEvidence);
  db.prepare("UPDATE project_findings SET evidence = ?, fingerprint = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND (project_id = ? OR (project_id IS NULL AND project = ?))")
    .run(JSON.stringify(updatedEvidence), fingerprint, id, projectId || row.project_id || null, project);
  db.prepare('INSERT INTO project_findings_events (finding_id, project_id, project, action, reason, run_id, actor) VALUES (?, ?, ?, \'stale\', ?, ?, ?)')
    .run(id, projectId || row.project_id || null, project, reason, runId, actor);
  notifyProjectFindingsWrite(project);
  return { id, action: 'renamed', changed: true, status: row.status, evidence: updatedEvidence, reason };
}

// Ambiguous symbol matches are an observation, not a status transition. Use a
// stale event row because the event table predates Phase 2 resolution events
// and its CHECK constraint must remain compatible with existing databases.
export function recordProjectFindingEvidenceEvent(db, {
  project, projectId = null, id, reason, runId, actor,
} = {}) {
  ensureProjectFindingsSchema(db);
  const row = db.prepare('SELECT id, project_id, project, status FROM project_findings WHERE id = ?').get(id);
  if (!row) return { error: 'finding_not_found' };
  if (row.project !== project || (projectId && row.project_id && row.project_id !== projectId)) return { error: 'project_scope_mismatch' };
  const normalizedReason = String(reason || '').trim();
  if (!normalizedReason) return { error: 'reason_required' };
  db.prepare('INSERT INTO project_findings_events (finding_id, project_id, project, action, reason, run_id, actor) VALUES (?, ?, ?, \'stale\', ?, ?, ?)')
    .run(id, projectId || row.project_id || null, project, normalizedReason, runId, actor);
  notifyProjectFindingsWrite(project);
  return { id, action: 'evidence_check', status: row.status, reason: normalizedReason };
}

// Content invalidation is distinct from a manually stale finding: the finding
// remains a lead so a later evidence check can confirm it again after the
// author re-records the changed fact. Keep the existing event vocabulary for
// compatibility with databases created before content invalidation existed;
// the reason carries the more precise transition that occurred.
export function markProjectFindingContentChanged(db, { project, projectId = null, id, reason, runId, actor }) {
  ensureProjectFindingsSchema(db);
  const row = db.prepare('SELECT id, project_id, project, status FROM project_findings WHERE id = ?').get(id);
  if (!row) return { error: 'finding_not_found' };
  if (row.project !== project || (projectId && row.project_id && row.project_id !== projectId)) return { error: 'project_scope_mismatch' };
  const normalizedReason = String(reason || '').trim();
  if (!normalizedReason) return { error: 'reason_required' };
  db.prepare("UPDATE project_findings SET status = 'lead', status_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND (project_id = ? OR (project_id IS NULL AND project = ?))")
    .run(normalizedReason, id, projectId || row.project_id || null, project);
  db.prepare('INSERT INTO project_findings_events (finding_id, project_id, project, action, reason, run_id, actor) VALUES (?, ?, ?, \'stale\', ?, ?, ?)')
    .run(id, projectId || row.project_id || null, project, normalizedReason, runId, actor);
  notifyProjectFindingsWrite(project);
  return { id, action: 'content_changed', status: 'lead' };
}
