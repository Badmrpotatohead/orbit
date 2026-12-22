import { createHash } from 'node:crypto';

const TARGET_FIELDS = ['status', 'verdict', 'report_status'];

function normalizedSql(value) {
  return String(value || '')
    .replace(/\$\{[^}]*\}/g, '${expr}')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function containingFunction(source, offset) {
  const prefix = source.slice(0, offset);
  const matches = [...prefix.matchAll(/(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/g)];
  return matches.at(-1)?.[1] || '<module>';
}

export function scanVerdictWriterSource(source, file = '<memory>') {
  const sites = [];
  const updatePattern = /UPDATE\s+(?:OR\s+\w+\s+)?prompts\s+SET\b[\s\S]{0,6000}?(?=\bWHERE\b)/gi;
  for (const match of source.matchAll(updatePattern)) {
    const sql = normalizedSql(match[0]);
    const fields = TARGET_FIELDS.filter(field => new RegExp(`\\b${field}\\s*=`).test(sql));
    if (!fields.length) continue;
    const owner = containingFunction(source, match.index);
    const digest = createHash('sha256').update(sql).digest('hex').slice(0, 16);
    sites.push({
      id: `${file}:${owner}:${digest}`,
      file,
      owner,
      fields,
      sql,
    });
  }
  return sites;
}

const TERMINAL_STATUS_LITERAL = /\bstatus\s*=\s*['"](?:completed|partial|failed|cancelled|superseded|evidence_incomplete|evidence_conflict)['"]/;

/** Direct terminal publishers only; lifecycle/status maintenance is excluded. */
export function scanTerminalWriterSource(source, file = '<memory>') {
  return scanVerdictWriterSource(source, file).filter(site => (
    (site.fields.includes('verdict') && !/\bverdict\s*=\s*null\b/.test(site.sql))
    || TERMINAL_STATUS_LITERAL.test(site.sql)
  ));
}
