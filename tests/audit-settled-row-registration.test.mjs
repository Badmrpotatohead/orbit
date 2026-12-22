// Run:
//   ELECTRON_RUN_AS_NODE=1 "./node_modules/electron/dist/electron.exe" \
//     --test --test-force-exit tests/audit-settled-row-registration.test.mjs
//
// Audit registration used to hang off ONE completion path. BLC #1159 was settled
// by the stalled-run integration sweep instead, so a 322-line audit shipped in
// git and never produced an Audit Center row. The two safety nets that should
// have caught it were both inert: the context/audits watcher called
// ingestAuditFile with no origin (which refuses to write without one), and the
// boot backfill could only attribute a file whose NAME is a prompt number.
//
// These cover the provenance resolver both nets now share, and the settled-row
// registration the sweep calls.

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initQueue, getDb } from '../src/queue.js';
import { resolveArtifactProvenance, registerAuditForSettledRow } from '../src/audit-auto-queue.js';

const slug = '__settled_audit_test__';
const root = join(tmpdir(), `orbit-settled-audit-${Date.now()}`);
const projectConfig = { path: root };
// Named for its subject, not its prompt — exactly the shape the backfill could
// never attribute, because there is no prompt number to look up.
const relPath = 'context/audits/portal-full-audit-2026-08-17.md';

await initQueue();
const db = getDb();
mkdirSync(join(root, 'context', 'audits'), { recursive: true });
writeFileSync(join(root, ...relPath.split('/')), '# Portal Full Audit — Prompt #1159\n\nFindings.\n');

const auditContent = [
  '[TEST] PROMPT #1159 — Full Web Portal Audit: All 5 Pages, Read-Only',
  'complexity: high',
  'audit: true',
  '',
  'Write your findings to:',
  relPath,
].join('\n');
const plainContent = '[TEST] PROMPT #1160 — Fix the booking form\n\nNo artifact is named here.\n';

const insert = db.prepare(`
  INSERT INTO prompts (project, content, status, prompt_number, completed_at)
  VALUES (?, ?, 'completed', ?, ?)
`);
insert.run(slug, auditContent, '1159', '2026-08-17T21:20:36.190Z');
insert.run(slug, plainContent, '1160', '2026-08-17T22:00:00.000Z');

try {
  // ── provenance: the row whose prompt text names the artifact ──
  const found = resolveArtifactProvenance(slug, relPath);
  assert.ok(found, 'a completed row naming the artifact must resolve provenance');
  assert.equal(found.origin, 'commissioned');
  assert.equal(found.promptNumber, '1159', 'provenance must carry the producing prompt number');

  assert.equal(
    resolveArtifactProvenance(slug, 'context/audits/nobody-asked-for-this.md'),
    null,
    'an artifact no prompt names must stay unattributed — the origin gate is the whole write guard',
  );
  assert.equal(resolveArtifactProvenance(slug, ''), null, 'an empty path resolves nothing');
  assert.equal(resolveArtifactProvenance('__no_such_project__', relPath), null, 'provenance is project-scoped');

  // ── settled-row registration: what the stalled-run sweep now calls ──
  const row = db.prepare('SELECT * FROM prompts WHERE project = ? AND prompt_number = ?').get(slug, '1159');
  const first = registerAuditForSettledRow(slug, row, projectConfig, { completionCommit: 'deadbee' });
  assert.ok(first, 'a settled audit row must register its artifact');
  assert.equal(first.inserted, true, 'first settlement inserts');
  assert.equal(first.auditNumber, 'portal-full-audit-2026-08-17', 'identity comes from the filename stem');

  const second = registerAuditForSettledRow(slug, row, projectConfig, { completionCommit: 'deadbee' });
  assert.equal(second.inserted, false, 'a re-swept row must not duplicate the Audit Center item');
  assert.equal(second.id, first.id, 'the same artifact resolves to the same record');

  const plainRow = db.prepare('SELECT * FROM prompts WHERE project = ? AND prompt_number = ?').get(slug, '1160');
  assert.equal(
    registerAuditForSettledRow(slug, plainRow, projectConfig, {}),
    null,
    'a normal prompt must never self-register as an audit',
  );

  // A named-but-never-written artifact registers nothing: detectAndInsertAuditFast
  // reads the path off disk, so the file itself is the existence proof.
  const ghostRow = { ...row, content: auditContent.replace('portal-full-audit-2026-08-17', 'never-written') };
  assert.equal(
    registerAuditForSettledRow(slug, ghostRow, projectConfig, {}),
    null,
    'a declared path with no file on disk must not register',
  );

  console.log('ok - settled-row audit registration and provenance resolution');
} finally {
  db.prepare('DELETE FROM audits WHERE project_slug = ?').run(slug);
  db.prepare('DELETE FROM prompts WHERE project = ?').run(slug);
  rmSync(root, { recursive: true, force: true });
}
