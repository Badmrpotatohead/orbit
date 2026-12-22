import { isAbsolute, join } from 'node:path';
import { readCompletionLog } from './completion-log.js';
import { extractPromptIndicesFromFile } from './completion-log-index.js';
import { coerceStoredCounter, computePromptNumberFloor } from './prompt-number-core.js';

/** SELECT-only inspection: accepts a readonly connection and never initializes it. */
export function inspectPromptNumberDrift(config, db) {
  const hasCounters = Boolean(db?.prepare(`
    SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prompt_number_assignment_counters'
  `).get());
  const accountColumns = db?.prepare('PRAGMA table_info(prompt_number_assignments)').all() || [];
  const hasAccounts = accountColumns.some(column => column.name === 'source_account_id');
  return Object.entries(config?.projects || {}).map(([project, value]) => {
    const configNext = coerceStoredCounter(value?.nextPromptNumber);
    const ledgerNext = hasCounters ? db.prepare(`
      SELECT next_number FROM prompt_number_assignment_counters WHERE project = ?
    `).get(project)?.next_number ?? null : null;
    const reservations = hasAccounts ? db.prepare(`
      SELECT source_account_id AS sourceAccountId, owner_account_id AS ownerAccountId,
             source_node_id AS sourceNodeId, authority_node_id AS authorityNodeId,
             CASE WHEN source_account_id IS NULL THEN 'legacy-or-unattributed'
               WHEN source_account_id = owner_account_id THEN 'owner' ELSE 'member' END AS origin,
             COUNT(*) AS count
        FROM prompt_number_assignments WHERE project = ?
       GROUP BY source_account_id, owner_account_id, source_node_id, authority_node_id
       ORDER BY origin, sourceAccountId, sourceNodeId
    `).all(project) : [];
    try {
      if (!value?.path) throw new Error('Project checkout path is missing.');
      const name = value.completion_log || 'COMPLETION_LOG.md';
      const logPath = isAbsolute(name) ? name : join(value.path, name);
      const snapshot = readCompletionLog(logPath, { includeContent: false, freshArchives: true });
      if (!snapshot.existingFiles.length) throw new Error(`Completion log is missing: ${logPath}`);
      const labels = snapshot.existingFiles.flatMap(file => extractPromptIndicesFromFile(file.path).numbers);
      const logNext = computePromptNumberFloor({ logNums: labels }) || 1;
      const rawLogNext = labels.reduce((head, label) => {
        const base = parseInt(label, 10);
        return Number.isSafeInteger(base) ? Math.max(head, base) : head;
      }, 0) + 1;
      const configBehindBy = configNext == null ? null : Math.max(0, logNext - configNext);
      const ledgerBehindBy = ledgerNext == null ? null : Math.max(0, logNext - ledgerNext);
      return {
        project, configNext, ledgerNext, logNext, rawLogNext, reservations,
        configBehindBy, ledgerBehindBy,
        disagreement: configNext !== logNext || (ledgerNext != null && ledgerNext !== logNext),
        state: configBehindBy > 0 || ledgerBehindBy > 0 ? 'behind-log'
          : configNext !== logNext || (ledgerNext != null && ledgerNext !== logNext) ? 'ahead-or-unset' : 'aligned',
      };
    } catch (error) {
      return { project, configNext, ledgerNext, reservations, state: 'unavailable', error: error.message };
    }
  });
}
