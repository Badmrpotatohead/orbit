import { performance } from 'node:perf_hooks';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { initQueue, getDb } from '../../src/queue.js';
import { listOrbitDataSnapshots } from '../../src/orbit-data-snapshot.js';

const started = performance.now();
const stages = [];
let previous = started;
const mode = process.argv[2] || 'normal';
try {
  await initQueue({
    ...(mode === 'current' ? { createSnapshot() { throw new Error('Current boot attempted a snapshot'); } } : {}),
    pruneSnapshots: async () => {},
    recoverArtifacts: async () => {},
    afterPhase(name, { db }) {
      const now = performance.now();
      stages.push({ name, durationMs: Math.round(now - previous), elapsedMs: Math.round(now - started) });
      previous = now;
      if (mode === 'defer-audit' && name === 'audit-seen-baseline') {
        const exec = db.exec.bind(db);
        db.exec = sql => {
          if (/WHERE status IN \('fix_queued', 'fix_shipped'\)/.test(sql)) throw new Error('injected deferred audit data migration');
          return exec(sql);
        };
      }
      if (mode === `fail:${name}`) throw new Error(`injected ${name}`);
    },
  });
  const initMs = Math.round(performance.now() - started);
  const db = getDb();
  const counts = {};
  for (const table of ['prompts', 'api_usage', 'prompt_run_ledger', 'prompt_terminal_records']) {
    try { counts[table] = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n; } catch {}
  }
  db.close();
  const orbitDir = process.env.ORBIT_CONFIG_DIR;
  console.log(JSON.stringify({ ok: true, initMs, stages, counts,
    sizes: Object.fromEntries(['queue.db', 'queue-history.db'].map(file => [file, statSync(join(orbitDir, file)).size])),
    snapshots: listOrbitDataSnapshots(null, orbitDir).length }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error.message, stack: error.stack, stages }));
}
