// Explicit recovery of an existing registration through the same store,
// durable projection journal, worker, and protected log writer as MCP delivery.
// No queue initialization, fabricated attempt, status promotion, or direct log edit.
// The protected writer can commit and publish generated logs per project policy.
import { runGitInWorker } from '../src/git-executor.js';
import Database from 'better-sqlite3';
import { loadConfig } from '../src/config.js';
import { queueDb } from '../src/paths.js';
import { projectionCachePath } from '../src/completion-projection-cache.js';
import { registerCompletionRecord } from '../src/completion-registration.js';
import { createCompletionProjectionDeltaRuntime } from '../src/completion-projection-delta-runtime.js';

const args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== '--project' || args[2] !== '--number') {
  throw new Error('Usage: reproject-completion-registration.mjs --project <slug> --number <exact label>');
}
const projectSlug = args[1];
const number = args[3];
const project = loadConfig().projects?.[projectSlug];
if (!project?.path) throw new Error(`Unknown project: ${projectSlug}`);
const db = new Database(queueDb, { fileMustExist: true });
let runtime;
try {
  const records = db.prepare(`SELECT * FROM completion_registrations
    WHERE project=? AND prompt_label=? AND superseded_by IS NULL`).all(projectSlug, number);
  if (records.length !== 1) throw new Error(`Expected one active registration for ${projectSlug} #${number}; found ${records.length}`);
  const original = records[0];
  const result = await registerCompletionRecord({ db, project: projectSlug, projectPath: project.path,
    projectConfig: project, promptLabel: original.requested_prompt_label || original.prompt_label,
    status: original.status, summary: original.summary, notes: original.notes,
    commitHash: original.commit_hash, queueRowId: original.queue_row_id,
    source: original.source, featureOverride: true, logFn: () => {} });
  if (!result.reportSaved || result.registration.id !== original.id) {
    throw new Error('Recovery did not retain the existing registration identity');
  }
  let fail;
  const failed = new Promise((_, reject) => { fail = reject; });
  runtime = createCompletionProjectionDeltaRuntime({ dbPath: queueDb, getDb: () => db,
    getProject: slug => slug === projectSlug ? project : null,
    cachePathForProject: projectionCachePath, runGit: runGitInWorker,
    onMaintenanceAudit: details => fail(new Error(`Projection remains pending: ${details.error?.message || details.error}`)),
  });
  // The existing runtime rehydrates the registration's journaled descriptor.
  await Promise.race([runtime.whenIdle(), failed]);
  const pending = db.prepare('SELECT COUNT(*) n FROM completion_projection_pending WHERE project=?').get(projectSlug).n;
  const final = db.prepare('SELECT * FROM completion_registrations WHERE id=?').get(original.id);
  if (pending || final.status !== original.status || final.summary !== original.summary || final.notes !== original.notes
      || final.commit_hash !== original.commit_hash || final.queue_row_id !== original.queue_row_id) {
    throw new Error('Projection did not settle with the original report evidence intact');
  }
  process.stdout.write(`${JSON.stringify({ project: projectSlug, number, registrationId: original.id,
    reportSaved: true, projection: 'projected', logsCurrent: true,
    status: final.status, publicationState: final.resolved_state, commit: final.commit_hash,
    pendingDescriptors: pending })}\n`);
} finally {
  await runtime?.close();
  db.close();
}
