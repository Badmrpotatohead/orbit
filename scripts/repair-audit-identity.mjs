import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDatabase } from '../src/db-driver.js';
import { resolveArtifactProvenance, extractTitle } from '../src/audit-auto-queue.js';
import { parsePromptAuditDeclaration } from '../src/prompt-contract.js';

export function auditIdentityCounts(db, project) {
  return db.prepare(`SELECT COUNT(*) total,
    SUM(owner_prompt_number IS NULL) missing_owner,
    SUM(source_prompt_number IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM prompts p WHERE p.project = audits.project_slug
      AND p.prompt_number = audits.source_prompt_number)) orphan_source,
    SUM(title IS NULL) missing_title FROM audits WHERE project_slug = ?`).get(project);
}

// One-shot, repeatable repair. Never initialize/migrate the live queue schema.
export function repairAuditIdentity(db, project, projectRoot, { apply = false } = {}) {
  const before = auditIdentityCounts(db, project);
  const repairs = [];
  const unreadable = [];
  const candidateRows = db.prepare(`SELECT project, content, metadata, prompt_number, completed_at,
    commit_verified_hash, expected_outcome, outcome_paths FROM prompts
    WHERE project = ? AND completed_at IS NOT NULL ORDER BY id DESC`).all(project)
    .filter(row => parsePromptAuditDeclaration(row.content) === true);
  for (const audit of db.prepare('SELECT * FROM audits WHERE project_slug = ?').all(project)) {
    const path = String(audit.file_path || '').replace(/\\/g, '/');
    const relPath = path.match(/(?:^|\/)(context\/audits\/[^\r\n]+\.md)$/i)?.[1];
    const provenance = audit.owner_prompt_number == null
      ? resolveArtifactProvenance(project, relPath, { db, candidateRows, strictOwnership: true, completionCommit: audit.completion_commit })
      : null;
    let title = null;
    if (audit.title == null && relPath && !relPath.split('/').includes('..')) {
      try { title = extractTitle(readFileSync(join(projectRoot, relPath), 'utf8')); }
      catch (err) { unreadable.push({ id: audit.id, path: relPath, reason: err.code }); }
    }
    if (provenance?.promptNumber || title) repairs.push({ id: audit.id, owner: provenance?.promptNumber || null, title });
  }
  const update = db.prepare(`UPDATE audits SET owner_prompt_number = COALESCE(owner_prompt_number, ?),
    title = COALESCE(title, ?) WHERE id = ? AND project_slug = ?`);
  let cleared = 0;
  if (apply) db.transaction(() => {
    for (const repair of repairs) update.run(repair.owner, repair.title, repair.id, project);
    cleared = db.prepare(`UPDATE audits SET source_prompt_number = NULL WHERE project_slug = ?
      AND source_prompt_number IS NOT NULL AND NOT EXISTS (SELECT 1 FROM prompts p
        WHERE p.project = audits.project_slug AND p.prompt_number = audits.source_prompt_number)`).run(project).changes;
  })();
  const after = auditIdentityCounts(db, project);
  return { apply, before, after, repaired: apply ? before.missing_owner - after.missing_owner : 0,
    cleared, titlesRepaired: apply ? before.missing_title - after.missing_title : 0,
    unresolved: after.missing_owner, proposed: repairs.length, unreadable,
    example: db.prepare(`SELECT id, audit_number, owner_prompt_number, source_prompt_number, title
      FROM audits WHERE project_slug = ? AND id = 443863`).get(project) || null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [dbPath, project, projectRoot, flag] = process.argv.slice(2);
  if (!dbPath || !project || !projectRoot || (flag && flag !== '--apply')) {
    throw new Error('Usage: repair-audit-identity.mjs <queue.db> <project> <project-root> [--apply]');
  }
  const db = getDatabase(dbPath, { fileMustExist: true, readonly: flag !== '--apply' });
  try { console.log(JSON.stringify(repairAuditIdentity(db, project, resolve(projectRoot), { apply: flag === '--apply' }), null, 2)); }
  finally { db.close(); }
}
