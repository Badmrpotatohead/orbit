// Index-backed metadata lookup, shared by hot and retained archive partitions.
const plugin = "CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.queuedByPlugin') END";
const ref = "CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.pluginExternalRef') END";

// Called only by the existing archive schema migration. History copies these
// indexes through ensureHistoryTable; no DDL is performed by a plugin read.
export function ensurePluginQueueIndexes(db) {
  for (const table of ['prompts', 'prompts_archive']) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_plugin_external_ref
      ON ${table}(project, ${plugin}, ${ref}, id)`);
  }
}

export function findPluginQueuedPromptRow(db, projects, pluginId, externalRef, project = null) {
  const slugs = project === null ? Object.keys(projects || {}) : [project];
  let first = null;
  // Every query is constrained by project + plugin + ref, including history.
  // Fetch at most one candidate per partition; never scan metadata in JS.
  for (const slug of slugs) {
    if (!Object.hasOwn(projects || {}, slug)) continue;
    for (const table of ['prompts', 'prompts_archive']) {
      const row = db.prepare(`SELECT id, metadata FROM ${table}
        WHERE project = ? AND ${plugin} = ? AND ${ref} = ? ORDER BY id ASC LIMIT 1`)
        .get(slug, pluginId, externalRef);
      if (row && (!first || row.id < first.id)) first = row;
    }
  }
  return first;
}
