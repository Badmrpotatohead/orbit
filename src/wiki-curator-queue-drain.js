import { ensureAgentWorkSchema } from './agent-work-store.js';
import { AUTO_CAPTURE_BACKFILL_TOOL, AUTO_CAPTURE_TOOL, runWikiAutoCapture } from './project-findings-auto-capture.js';
import { ensureProjectFindingsWikiSchema } from './project-findings-wiki.js';

// Retire the Wiki work left by the old agent routing. The capture claim, rather
// than the batched item, is authoritative: a batch could truncate older runs,
// expire, or have been completed only in part before a restart.
export async function drainLegacyWikiWork(db, {
  projects, generate, add, homeAvailable, projectEnabled = () => true, curate, log = () => {},
}) {
  ensureAgentWorkSchema(db);
  ensureProjectFindingsWikiSchema(db);
  const items = db.prepare(`SELECT id, project, input FROM agent_work_items
    WHERE kind = 'wiki_curator' AND status = 'open' ORDER BY id`).all();
  const queued = db.prepare(`SELECT id, project, run_id, tool FROM project_findings_tool_calls
    WHERE runner = 'auto-capture' AND tool IN (?, ?) AND capture_status = 'queued'
    ORDER BY run_id, CASE WHEN tool = ? THEN 0 ELSE 1 END, id`)
    .all(AUTO_CAPTURE_TOOL, AUTO_CAPTURE_BACKFILL_TOOL, AUTO_CAPTURE_TOOL);
  const counts = { rows: 0, itemsClosed: 0, findingsCreated: 0, seenAgain: 0, rejections: Object.create(null) };
  if (!items.length && !queued.length) return counts;
  const countRejection = reason => { counts.rejections[reason] = (counts.rejections[reason] || 0) + 1; };
  const savedInputs = new Map();
  const parsedItems = items.map(item => {
    let input;
    try { input = JSON.parse(item.input); } catch { input = {}; }
    for (const run of Array.isArray(input?.runs) ? input.runs : []) {
      if (run?.project === item.project && Number.isSafeInteger(run.runId)) {
        savedInputs.set(JSON.stringify([item.project, run.runId, run.tool || AUTO_CAPTURE_TOOL]), run);
      }
    }
    return { ...item, hasCuration: Boolean(input?.curation) };
  });
  const readRun = db.prepare(`SELECT status, completion_original_report FROM prompts WHERE id = ? AND project = ?
    UNION ALL SELECT status, completion_original_report FROM prompts_archive WHERE id = ? AND project = ? LIMIT 1`);
  for (const claim of queued) {
    const saved = savedInputs.get(JSON.stringify([claim.project, claim.run_id, claim.tool]));
    const stored = readRun.get(claim.run_id, claim.project, claim.run_id, claim.project);
    const row = { id: claim.run_id, project: claim.project, ...stored };
    if (!row.completion_original_report && saved) {
      row.completion_original_report = { report: { status: 'Shipped', summary: saved.summary, notes: saved.notes, commit: saved.commit } };
    }
    const result = await runWikiAutoCapture(db, {
      row, queuedClaim: claim, tool: claim.tool, projects, generate, add, homeAvailable, projectEnabled,
    });
    if (result.alreadyClaimed) continue;
    counts.rows++;
    for (const finding of result.results) {
      if (finding.error) countRejection(finding.error);
      else if (finding.seen_again) counts.seenAgain++;
      else if (finding.id) counts.findingsCreated++;
    }
    if (result.rejectionReason && !result.results.some(finding => finding.error)) countRejection(result.rejectionReason);
  }
  const close = db.prepare(`UPDATE agent_work_items SET status = 'completed', completed_by = 'orbit',
    completed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    result = ? WHERE id = ? AND status = 'open' AND kind = 'wiki_curator'`);
  for (const { id, project, hasCuration } of parsedItems) {
    let curation = null;
    if (hasCuration) {
      if (!projects[project]) curation = { status: 'skipped', reason: 'unknown_project' };
      else if (!projectEnabled(project)) curation = { status: 'skipped', reason: 'wiki_curator_off' };
      else curation = await curate(project, projects[project].id || null, `legacy-wiki-agent-work:${id}`);
      if (curation.error === 'job_already_running') continue;
    }
    // Proposals can contain full finding text. The pass ID links to the Wiki's
    // own audit record without duplicating its contents in the agent queue.
    const result = curation ? { id: curation.id, status: curation.status, reason: curation.reason } : null;
    counts.itemsClosed += close.run(JSON.stringify({ handledBy: 'orbit', curation: result }), id).changes;
  }
  log(`[wiki-auto-capture] legacy drain ${JSON.stringify(counts)}`);
  return counts;
}
