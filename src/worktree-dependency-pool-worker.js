import { readFileSync } from 'node:fs';

import { getDatabase } from './db-driver.js';
import {
  DEPENDENCY_POOL_WORKER_RESULT_MARKER,
  provisionDependencyPool,
} from './worktree-run-isolation.js';

function emit(envelope) {
  process.stdout.write(`${DEPENDENCY_POOL_WORKER_RESULT_MARKER}${JSON.stringify(envelope)}\n`);
}

let db = null;
try {
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  db = getDatabase(payload.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 10000');
  const result = provisionDependencyPool({
    db,
    slug: payload.slug,
    projectRoot: payload.projectRoot,
    baselineCommit: payload.baselineCommit,
    worktreeConfig: payload.worktreeConfig,
    queueRowId: payload.queueRowId,
  });
  emit({ ok: true, result });
} catch (error) {
  emit({
    ok: false,
    error: error?.message || String(error),
  });
  process.exitCode = 1;
} finally {
  try { db?.close(); } catch {}
}
