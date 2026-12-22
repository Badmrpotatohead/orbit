import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-prompt-archive-maintenance-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
const retention = await import('../src/agent-log-retention.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function seedProject(project, terminalCount, activeCount = 0) {
  const insertTerminal = db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, completed_at, created_at)
    VALUES (?, ?, 'completed', ?, ?, ?)
  `);
  const insertActive = db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, depends_on, created_at)
    VALUES (?, ?, 'waiting', ?, '', '2026-07-19 12:00:00')
  `);
  const write = db.transaction(() => {
    for (let number = 1; number <= terminalCount; number += 1) {
      const day = String((number % 28) + 1).padStart(2, '0');
      const stamp = `2024-01-${day} 12:00:00`;
      insertTerminal.run(project, `[Orbit] Prompt #${number} — archive fixture`, String(number), stamp, stamp);
    }
    const largeContent = 'active prompt body must not enter retention scans\n'.repeat(300);
    for (let number = 1; number <= activeCount; number += 1) {
      insertActive.run(project, largeContent, `active-${number}`);
    }
  });
  write();
}

test('maintenance uses one eligibility build and one wall-clock budget across many batches', async () => {
  const project = `bounded-${randomUUID()}`;
  seedProject(project, 90, 20);

  const preparedSql = [];
  const observedDb = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return (sql) => {
          preparedSql.push(String(sql));
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  let eligibilityBuilds = 0;
  const startedAt = performance.now();
  const result = await retention.runPromptArchiveMaintenance({
    db: observedDb,
    retentionDays: 30,
    keepPerProject: 2,
    batchSize: 1,
    budgetMs: 250,
    maxBatches: 100,
    nowMs: Date.parse('2026-07-19T12:00:00Z'),
    yieldToEventLoop: () => new Promise(resolve => eligibilityBuilds ? setTimeout(resolve, 3) : setImmediate(resolve)),
    onEligibilityPrepared: () => { eligibilityBuilds += 1; },
  });
  const elapsedMs = performance.now() - startedAt;

  assert.equal(result.passes, 1);
  assert.equal(eligibilityBuilds, 1, 'temp-table eligibility is rebuilt once per maintenance run');
  assert.ok(result.batches > 1, `expected multiple batches, got ${result.batches}`);
  assert.equal(result.hasMore, true);
  assert.equal(result.budgetHit, true);
  // A slice stops admission at its budget; the in-flight atomic move and
  // final invariant reads still finish. The measured SQL regression caps
  // individual statements at the task's 250ms ceiling.
  assert.ok(elapsedMs <= result.budgetMs + 250,
    `maintenance exceeded budget plus one bounded operation: ${elapsedMs.toFixed(1)}ms`);

  const activeDependencySql = preparedSql.find(sql => (
    /SELECT\s+id,\s*project,\s*depends_on,/i.test(sql)
  ));
  assert.ok(activeDependencySql, 'active dependency scan selects only dependency columns');
  assert.doesNotMatch(activeDependencySql, /\bcontent\b/i);
});

test('single-sweep maintenance is faster than the former repeated-setup pass loop', async () => {
  const legacyProject = `legacy-${randomUUID()}`;
  const boundedProject = `single-${randomUUID()}`;
  seedProject(legacyProject, 42, 80);

  const common = {
    db,
    retentionDays: 30,
    keepPerProject: 2,
    batchSize: 1,
    budgetMs: 2000,
    nowMs: Date.parse('2026-07-19T12:00:00Z'),
    yieldToEventLoop: async () => {},
  };

  const legacyStart = performance.now();
  let legacyHasMore = true;
  let legacyPasses = 0;
  while (legacyHasMore && legacyPasses < 100) {
    // Reproduce the old unbounded prompt-body read paid before every pass.
    db.prepare(`SELECT project, content, depends_on FROM prompts WHERE status NOT IN ('completed')`).all();
    const pass = await queue.runPromptArchiveSweep({ ...common, maxBatches: 1 });
    legacyHasMore = pass.hasMore;
    legacyPasses += 1;
  }
  const legacyElapsedMs = performance.now() - legacyStart;

  seedProject(boundedProject, 42, 80);
  const singleStart = performance.now();
  const single = await retention.runPromptArchiveMaintenance({ ...common, maxBatches: 100 });
  const singleElapsedMs = performance.now() - singleStart;

  assert.ok(legacyPasses > 1);
  assert.ok(single.batches > 1);
  assert.ok(singleElapsedMs < legacyElapsedMs,
    `single setup ${singleElapsedMs.toFixed(1)}ms should beat repeated setup ${legacyElapsedMs.toFixed(1)}ms`);
  console.log(`[prompt-archive-benchmark] before=${legacyElapsedMs.toFixed(1)}ms after=${singleElapsedMs.toFixed(1)}ms legacyPasses=${legacyPasses} batches=${single.batches}`);
});

test('archive drains after readiness in the background lane without the daily-only startup exclusion', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /includePromptArchive/);
  assert.match(source, /createPromptArchiveScheduler/);
  assert.match(source, /requestRun: \(name, task\) => _bootReadinessGate.request/);
  assert.match(source, /runSlice: \(\) => runPromptArchiveMaintenance\(\)/);
  assert.match(source, /lane: BACKGROUND_MAINTENANCE_IO_LANE/);
});

test('#8379 budgetHit includes work after archive admission has finished', async () => {
  let finalCountsRead = false;
  const observed = new Proxy(db, { get(target, key) {
    if (key === 'prepare') return sql => {
      const statement = target.prepare(sql);
      if (/AS hot,[\s\S]*AS archived/.test(sql)) return { get(...args) {
        const result = statement.get(...args); finalCountsRead = true; return result;
      } };
      return statement;
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const result = await retention.runPromptArchiveMaintenance({ db: observed,
    keepPerProject: 1_000_000, maxBatches: 0, budgetMs: 2000,
    yieldToEventLoop: async () => { if (finalCountsRead) await new Promise(resolve => setTimeout(resolve, 2010)); },
  });
  assert.equal(result.budgetExhausted, false, 'archive admission itself stayed within budget');
  assert.ok(result.elapsedMs >= result.budgetMs);
  assert.equal(result.budgetHit, true, 'the complete maintenance result accounts for later work');
});
