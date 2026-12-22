// ============================================================
// Orbit — SQL Risk Classifier (#3469)
// ============================================================
// The single safety surface for the DB write gate. Keys on
// IRREVERSIBILITY, not "is it a write":
//
//   classifySqlRisk(sql) -> 'additive' | 'destructive'
//
//   additive    = reversible / append-only (CREATE TABLE, ADD COLUMN,
//                 SET DEFAULT, plain INSERT, read-only SELECT, ...).
//                 The gate runs these immediately, no confirm modal.
//   destructive = irreversible / overwriting (DELETE, DROP, TRUNCATE,
//                 UPDATE, ALTER DROP COLUMN / TYPE, GRANT/REVOKE,
//                 INSERT ... ON CONFLICT DO UPDATE, anything unparseable).
//                 The gate always raises the confirm modal.
//
// CONSERVATIVE BIAS EVERYWHERE: a single false "additive" is an
// unconfirmed irreversible mutation. Anything not provably reversible
// is classified destructive.
//
// The scan runs on the OUTPUT of normalizeSqlForReadOnlyCheck — never on
// raw SQL. Normalization strips comments, single-quoted string literals
// (with '' escapes) and dollar-quoted bodies, so a stray ';' or a DROP
// hidden inside a string literal / $$ … $$ body cannot fool the scanner.

// ── Shared regexes (back the read-only check) ────────────────────────────────
const SAFE_SQL_PREFIX_RE = /^(SELECT|EXPLAIN|WITH|SHOW|DESCRIBE|DESC)\b/i;
const SQL_COMMENT_PREFIX_RE = /^(?:\s|--[^\n\r]*[\n\r]+|\/\*[\s\S]*?\*\/)+/;
const DESTRUCTIVE_SQL_KEYWORDS_RE = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|TABLE|DATABASE|SCHEMA)\b/i;

// ── Noise stripper ───────────────────────────────────────────────────────────
// Single forward scan that removes comments, single-quoted string literals and
// dollar-quoted bodies, replacing each with a harmless placeholder so adjacent
// tokens never merge. A regex alone cannot do this safely ('' escapes and
// $tag$ … $tag$ pairing need a real scan), so this is the load-bearing piece
// that prevents string/comment/dollar-quote bypasses.
function stripSqlNoise(sql) {
  const s = String(sql ?? '');
  const n = s.length;
  let out = '';
  let i = 0;
  while (i < n) {
    const c = s[i];
    const c2 = s[i + 1];

    // line comment  -- … <eol>
    if (c === '-' && c2 === '-') {
      i += 2;
      while (i < n && s[i] !== '\n' && s[i] !== '\r') i++;
      out += ' ';
      continue;
    }

    // block comment  /* … */
    if (c === '/' && c2 === '*') {
      i += 2;
      while (i < n && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i += 2; // skip the closing */ (past-end is fine)
      out += ' ';
      continue;
    }

    // single-quoted string  '…'  with '' escape
    if (c === "'") {
      i++;
      while (i < n) {
        if (s[i] === "'") {
          if (s[i + 1] === "'") { i += 2; continue; } // escaped quote inside string
          i++;
          break;
        }
        i++;
      }
      out += "''";
      continue;
    }

    // dollar-quoted body  $tag$ … $tag$  (tag may be empty: $$ … $$)
    // Note: parameter placeholders like $1 / $2 do NOT match (no trailing $).
    if (c === '$') {
      const tagMatch = /^\$[A-Za-z0-9_]*\$/.exec(s.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        i += tag.length;
        const end = s.indexOf(tag, i);
        i = end === -1 ? n : end + tag.length; // unterminated → swallow the rest
        out += "''";
        continue;
      }
    }

    out += c;
    i++;
  }
  return out;
}

// ── Normalizer (shared preprocessor) ─────────────────────────────────────────
// Returns { normalized, leadingComments }. `normalized` has leading comments
// stripped and the body sanitized (comments/strings/dollar-quotes removed), so
// callers can scan it for keywords and split it on real statement boundaries.
export function normalizeSqlForReadOnlyCheck(sql) {
  let normalized = String(sql ?? '').trimStart();
  let leadingComments = '';
  while (normalized) {
    const stripped = normalized.replace(SQL_COMMENT_PREFIX_RE, '').trimStart();
    if (stripped === normalized) break;
    leadingComments += normalized.slice(0, normalized.length - stripped.length);
    normalized = stripped;
  }
  normalized = stripSqlNoise(normalized).replace(/\s+/g, ' ').trim();
  return { normalized, leadingComments };
}

// ── Read-only check (preserved; no longer the gate trigger) ───────────────────
export function isReadOnlySqlQuery(sql) {
  const { normalized, leadingComments } = normalizeSqlForReadOnlyCheck(sql);
  if (!normalized) return false;
  if (normalized.includes(';')) return false;
  if (leadingComments.includes(';')) return false;
  if (DESTRUCTIVE_SQL_KEYWORDS_RE.test(leadingComments)) return false;
  if (!SAFE_SQL_PREFIX_RE.test(normalized)) return false;
  return !DESTRUCTIVE_SQL_KEYWORDS_RE.test(normalized);
}

// ── Per-statement risk ────────────────────────────────────────────────────────
// Tokens that NEVER appear in a reversible statement. Token-anywhere (not just
// leading) so a CTE-wrapped DELETE/UPDATE, or `DO UPDATE`, is caught.
const HARD_DESTRUCTIVE_RE = /\b(DELETE|TRUNCATE|UPDATE|GRANT|REVOKE|RENAME)\b/;
// Read-only / inert statement leaders — always additive (the no-destructive-token
// guards above run first, so a read leader carrying a hidden DELETE never reaches here).
const READ_LEADER_RE = /^(SELECT|EXPLAIN|WITH|SHOW|DESCRIBE|DESC|VALUES|TABLE|FETCH)\b/;

function classifyAlterStatement(STU) {
  // ALTER COLUMN … TYPE — rewrites stored data, not cleanly reversible.
  if (/\bTYPE\b/.test(STU)) return 'destructive';
  // SET NOT NULL — can fail on existing nulls; not allowlisted.
  if (/\bNOT\s+NULL\b/.test(STU)) return 'destructive';
  // Any DROP that is not "DROP DEFAULT" (i.e. DROP COLUMN/CONSTRAINT/…).
  if (/\bDROP\b(?!\s+DEFAULT\b)/.test(STU)) return 'destructive';
  // Recognized additive actions: ADD COLUMN / ADD <col>, SET DEFAULT, DROP DEFAULT.
  const additive =
    /\bADD\s+COLUMN\b/.test(STU) ||
    /\bADD\s+(?!COLUMN\b|CONSTRAINT\b|PRIMARY\b|FOREIGN\b|UNIQUE\b|CHECK\b|EXCLUDE\b)["A-Z0-9_]/.test(STU) ||
    /\bSET\s+DEFAULT\b/.test(STU) ||
    /\bDROP\s+DEFAULT\b/.test(STU);
  return additive ? 'additive' : 'destructive';
}

function classifyStatement(stmt) {
  const STU = stmt.toUpperCase();

  // 1. Hard destructive tokens anywhere → destructive (also catches CTE DELETE/UPDATE, DO UPDATE).
  if (HARD_DESTRUCTIVE_RE.test(STU)) return 'destructive';

  // 2. ON CONFLICT that is not DO NOTHING → conditional overwrite → destructive.
  if (/\bON\s+CONFLICT\b/.test(STU) && !/\bDO\s+NOTHING\b/.test(STU)) return 'destructive';

  // 3. ALTER — needs sub-classification (some actions additive, some not).
  if (/^ALTER\b/.test(STU)) return classifyAlterStatement(STU);

  // 4. DROP anywhere in a non-ALTER statement → destructive (DROP TABLE/INDEX/SCHEMA/…).
  if (/\bDROP\b/.test(STU)) return 'destructive';

  // 5. CREATE — only the listed reversible subtypes are additive.
  if (/^CREATE\b/.test(STU)) {
    if (/^CREATE\s+OR\s+REPLACE\b/.test(STU)) return 'destructive'; // overwrites existing object
    if (/^CREATE\s+(UNIQUE\s+)?(TEMP\s+|TEMPORARY\s+)?(MATERIALIZED\s+)?(TABLE|INDEX|VIEW|SCHEMA|EXTENSION)\b/.test(STU)) return 'additive';
    return 'destructive'; // CREATE FUNCTION/TRIGGER/ROLE/DATABASE/RULE/…
  }

  // 6. INSERT — plain or ON CONFLICT DO NOTHING (the DO UPDATE/DELETE case died at step 1/2).
  if (/^INSERT\b/.test(STU)) return 'additive';

  // 7. COMMENT — metadata only.
  if (/^COMMENT\b/.test(STU)) return 'additive';

  // 8. Read-only / inert leaders → additive.
  if (READ_LEADER_RE.test(STU)) return 'additive';

  // 9. Anything else / unparseable → destructive (conservative default).
  return 'destructive';
}

// ── Public classifier ─────────────────────────────────────────────────────────
export function classifySqlRisk(sql) {
  const { normalized } = normalizeSqlForReadOnlyCheck(sql);
  if (!normalized) return 'destructive'; // empty / nothing parseable → conservative

  const statements = normalized.split(';').map(s => s.trim()).filter(Boolean);
  if (statements.length === 0) return 'destructive';

  // Multi-statement: tier = highest-risk statement.
  for (const stmt of statements) {
    if (classifyStatement(stmt) === 'destructive') return 'destructive';
  }
  return 'additive';
}
