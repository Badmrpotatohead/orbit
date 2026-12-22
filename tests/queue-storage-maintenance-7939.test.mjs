import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { getDatabase } from '../src/db-driver.js';
import { moveVerifiedHistoryBatch, runQueueStorageSlice, compactQueueAtIdle, initializeQueueHistory, ensureIncrementalAutoVacuum } from '../src/queue-storage-maintenance.js';
import { installQueueHistoryReads } from '../src/queue-history.js';
import { HISTORY_TABLES, QUEUE_HISTORY_EXPIRATION_POLICIES, QUEUE_HISTORY_LATEST_ROW_TABLES } from '../src/queue-retention-policy.js';
import { spawn } from '../src/managed-child-process.js';

function fixture() {
  const root=mkdtempSync(join(tmpdir(),'orbit-history-'));
  const hot=getDatabase(join(root,'queue.db'),{queueHistory:false});
  const history=getDatabase(join(root,'queue-history.db'),{queueHistory:false});
  hot.pragma('journal_mode = WAL');
  history.pragma('journal_mode = WAL');
  hot.exec(`CREATE TABLE prompt_run_ledger (id INTEGER PRIMARY KEY,queue_row_id INTEGER,recorded_at TEXT,status_reasons TEXT);
    CREATE TABLE prompts (id INTEGER PRIMARY KEY,status TEXT,launch_state TEXT);
    INSERT INTO prompts VALUES (1,'running',NULL),(2,'completed',NULL);
    INSERT INTO prompt_run_ledger VALUES (1,1,'2024-01-01','active'),(2,2,'2024-01-01','agent said Partial');`);
  return {root,hot,history,close(){hot.close();history.close();rmSync(root,{recursive:true,force:true});}};
}

test('#8377 skips only unmapped tables and exposes degraded storage without an endless follow-up', async () => {
  const f = fixture();
  try {
    f.hot.exec('CREATE TABLE lazy_unmapped (id INTEGER PRIMARY KEY); INSERT INTO lazy_unmapped VALUES (1)');
    const result = await runQueueStorageSlice(f.hot, { compact: false });
    assert.equal(result.moved.prompt_run_ledger, 1);
    assert.equal(result.status, 'degraded');
    assert.deepEqual(result.unmappedTables, ['lazy_unmapped']);
    assert.deepEqual(result.storage.unmappedTables, ['lazy_unmapped']);
    assert.equal(result.storage.status, 'degraded');
    assert.equal(result.hasMore, false, 'unknown schema alone cannot spin the immediate backlog loop');
    assert.equal(f.hot.prepare('SELECT COUNT(*) n FROM lazy_unmapped').get().n, 1);
    assert.equal(f.history.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='lazy_unmapped'").get().n, 0);
  } finally { f.close(); }
});

test('#8377 submissions stay with every hot prompt, including old terminal rows, and remain readable after retirement', async () => {
  const f = fixture();
  try {
    const { ensurePromptSubmissionSchema } = await import('../src/prompt-submission-revisions.js');
    ensurePromptSubmissionSchema(f.hot);
    f.hot.exec("INSERT INTO prompt_submissions (queue_row_id,submitted_content,submitted_hash) VALUES (1,'active','a'),(2,'terminal but hot','b'),(3,'archived prompt','c')");
    const result = await runQueueStorageSlice(f.hot, { compact: false });
    assert.equal(result.moved.prompt_submissions, 1);
    assert.deepEqual(f.hot.prepare('SELECT queue_row_id FROM prompt_submissions ORDER BY queue_row_id').all(), [{queue_row_id:1},{queue_row_id:2}]);
    f.hot.exec('DELETE FROM prompts WHERE id=2'); // models the owning archive sweep
    await runQueueStorageSlice(f.hot, { compact: false });
    assert.equal(f.history.prepare('SELECT submitted_content FROM prompt_submissions WHERE queue_row_id=2').get().submitted_content, 'terminal but hot');
    installQueueHistoryReads(f.hot);
    assert.equal(f.hot.prepare('SELECT COUNT(*) n FROM prompt_submissions').get().n, 3);
  } finally { f.close(); }
});

test('verified full-row history preserves negative evidence and active ownership',async()=>{
  const f=fixture();
  try {
    const result=await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),compact:false});
    assert.equal(result.moved.prompt_run_ledger,1);
    assert.equal(f.hot.prepare('SELECT COUNT(*) n FROM prompt_run_ledger').get().n,1);
    assert.equal(f.history.prepare('SELECT status_reasons FROM prompt_run_ledger WHERE id=2').get().status_reasons,'agent said Partial');
    installQueueHistoryReads(f.hot);
    assert.equal(f.hot.prepare('SELECT COUNT(*) n FROM prompt_run_ledger').get().n,2);
    assert.equal(f.hot.prepare("SELECT 'FROM prompt_run_ledger' label FROM prompt_run_ledger WHERE id=2").get().label,'FROM prompt_run_ledger');
    assert.equal(f.hot.prepare('SELECT prompt_run_ledger.status_reasons FROM prompt_run_ledger WHERE id=2').get().status_reasons,'agent said Partial');
  } finally {f.close();}
});

test('a corrupted committed copy refuses deletion; an interrupted verified copy is retryable',()=>{
  const f=fixture();
  try {
    assert.throws(()=>moveVerifiedHistoryBatch(f.hot,f.history,'prompt_run_ledger',[2],{
      afterCopy:h=>h.prepare("UPDATE prompt_run_ledger SET status_reasons='bad' WHERE id=2").run(),
    }),/copy verification failed/);
    assert.ok(f.hot.prepare('SELECT id FROM prompt_run_ledger WHERE id=2').get());
    f.history.prepare('DELETE FROM prompt_run_ledger WHERE id=2').run();
    assert.throws(()=>moveVerifiedHistoryBatch(f.hot,f.history,'prompt_run_ledger',[2],{afterCopy:()=>{throw Error('interrupted');}}),/interrupted/);
    assert.equal(f.history.prepare('SELECT COUNT(*) n FROM prompt_run_ledger').get().n,1);
    assert.ok(f.hot.prepare('SELECT id FROM prompt_run_ledger WHERE id=2').get());
    assert.equal(moveVerifiedHistoryBatch(f.hot,f.history,'prompt_run_ledger',[2]),1);
    assert.equal(f.history.prepare('SELECT COUNT(*) n FROM prompt_run_ledger').get().n,1);
  } finally {f.close();}
});

test('append-only guards are restored and foreign-key parents never cascade uncopied rows',async()=>{
  const f=fixture();
  try {
    f.hot.exec(`CREATE TABLE job_lifecycle_events (id INTEGER PRIMARY KEY,occurred_at TEXT,evidence_json TEXT);
      INSERT INTO job_lifecycle_events VALUES (1,'2024-01-01','evidence');
      CREATE TRIGGER job_lifecycle_events_no_delete BEFORE DELETE ON job_lifecycle_events
        BEGIN SELECT RAISE(ABORT,'job_lifecycle_events is append-only'); END;
      CREATE TABLE prompt_completion_evidence (id INTEGER PRIMARY KEY,event_id INTEGER REFERENCES job_lifecycle_events(id) ON DELETE CASCADE,recorded_at TEXT);
      INSERT INTO prompt_completion_evidence VALUES (1,1,'2026-09-30');`);
    await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),compact:false});
    assert.equal(f.hot.prepare('SELECT COUNT(*) n FROM job_lifecycle_events').get().n,1);
    f.hot.prepare('DELETE FROM prompt_completion_evidence').run();
    await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),compact:false});
    f.hot.prepare("INSERT INTO job_lifecycle_events VALUES (2,'2026-09-30','new')").run();
    assert.throws(()=>f.hot.prepare('DELETE FROM job_lifecycle_events').run(),/append-only/);
    assert.equal(f.history.prepare('SELECT evidence_json FROM job_lifecycle_events WHERE id=1').get().evidence_json,'evidence');
    assert.deepEqual(f.hot.pragma('foreign_key_check'),[]);
  } finally {f.close();}
});

test('cold cost detail and incremental hot rollups preserve sums without retry double counting',async()=>{
  const f=fixture();
  try {
    f.hot.exec(`CREATE TABLE api_usage (id INTEGER PRIMARY KEY,ts INTEGER,project TEXT,model TEXT,
      prompt_tokens INTEGER,completion_tokens INTEGER,cache_read_input_tokens INTEGER,cost_usd REAL,imputed_usd REAL);`);
    const insert=f.hot.prepare("INSERT INTO api_usage VALUES (?,?,'orbit','model',10,20,30,.125,.25)");
    for(let i=1;i<=4;i++)insert.run(i,Date.UTC(2024,0,1)+i);
    const first=await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),batchSize:2,maxBatches:1,compact:false});
    assert.equal(first.hasMore,true);
    await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),batchSize:2,compact:false});
    await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),compact:false});
    const rollup=f.hot.prepare('SELECT * FROM api_usage_daily_rollup').get();
    assert.equal(rollup.request_count,4); assert.equal(rollup.cost_usd,.5);
    installQueueHistoryReads(f.hot);
    assert.equal(f.hot.prepare('SELECT SUM(cost_usd) usd FROM api_usage').get().usd,.5);
  } finally {f.close();}
});

test('retired comparison logging is sealed before the first move',async()=>{
  const f=fixture();
  try {
    f.hot.exec("CREATE TABLE jev_shadow_log (id TEXT PRIMARY KEY,created_at TEXT); INSERT INTO jev_shadow_log VALUES ('old','2024-01-01')");
    await runQueueStorageSlice(f.hot,{compact:false});
    assert.throws(()=>f.hot.prepare("INSERT INTO jev_shadow_log VALUES ('new','2026-09-30')").run(),/retired comparison writer/);
    assert.equal(f.history.prepare('SELECT COUNT(*) n FROM jev_shadow_log').get().n,1);
    const source=readFileSync(new URL('../src/queue.js',import.meta.url),'utf8');
    assert.match(source,/configurePublicationShadowRuntime\(null\)/);
  } finally {f.close();}
});

test('cold cache reads keep completions available, hot refresh overrides, invalidation removes both',()=>{
  const f=fixture();
  try {
    f.hot.exec("CREATE TABLE completion_projection_row_cache (project TEXT,row_id INTEGER,derived_at TEXT,output_json TEXT,PRIMARY KEY(project,row_id)); INSERT INTO completion_projection_row_cache VALUES ('orbit',2,'2024-01-01','old')");
    initializeQueueHistory(f.hot);
    moveVerifiedHistoryBatch(f.hot,f.history,'completion_projection_row_cache',[1]);
    installQueueHistoryReads(f.hot);
    assert.equal(f.hot.prepare('SELECT output_json FROM completion_projection_row_cache').get().output_json,'old');
    f.hot.prepare("INSERT INTO completion_projection_row_cache VALUES ('orbit',2,'2026-09-30','fresh')").run();
    assert.deepEqual(f.hot.prepare('SELECT output_json FROM completion_projection_row_cache').all(),[{output_json:'fresh'}]);
    f.hot.prepare("DELETE FROM completion_projection_row_cache WHERE project=? AND row_id=?").run('orbit',2);
    assert.equal(f.hot.prepare('SELECT COUNT(*) n FROM completion_projection_row_cache').get().n,0);
  } finally {f.close();}
});

test('compaction refuses the caller main thread',()=>{
  const f=fixture();try{assert.throws(()=>compactQueueAtIdle(f.hot),/maintenance child or worker/);}finally{f.close();}
});

test('publication permit replay remains denied after all three ledger rows retire',async()=>{
  const f=fixture();
  try{
    const {PublicationWriterGateStore}=await import('../src/publication-writer-gate.js');
    const gate=new PublicationWriterGateStore(f.hot);
    const repositoryIdentity=`git-common-dir:${'1'.repeat(64)}`;
    gate.initializeLane({repositoryIdentity,gitCommonDir:'C:/fixture/.git',createdBy:'test'});
    const issued=gate.issuePermit({repositoryIdentity,gitCommonDir:'C:/fixture/.git',writerSite:'test',mutationIdentity:'one-mutation'});
    assert.equal(gate.consumePermit(issued.permit).ok,true);
    assert.equal(gate.completePermit({permitId:issued.permit.permitId}).ok,true);
    for(const table of ['publication_writer_permit_completions','publication_writer_permit_consumptions','publication_writer_permits']){
      moveVerifiedHistoryBatch(f.hot,f.history,table,[1]);
    }
    installQueueHistoryReads(f.hot);
    assert.notEqual(gate.consumePermit(issued.permit).ok,true);
    assert.equal(gate.completePermit({permitId:issued.permit.permitId}).replay,true);
    assert.notEqual(gate.issuePermit({repositoryIdentity,gitCommonDir:'C:/fixture/.git',writerSite:'test',mutationIdentity:'one-mutation'}).result,issued.result);
  }finally{f.close();}
});

test('archived event identities do not reinsert and terminal evidence remains repairable',()=>{
  const f=fixture();
  try{
    f.hot.exec(`CREATE TABLE job_lifecycle_events(id INTEGER PRIMARY KEY,idempotency_key TEXT UNIQUE,occurred_at TEXT);
      INSERT INTO job_lifecycle_events VALUES(1,'event','2024-01-01');
      CREATE TABLE prompt_terminal_records(identity_key TEXT PRIMARY KEY,updated_at TEXT,summary TEXT);
      INSERT INTO prompt_terminal_records VALUES('identity','2024-01-01','Partial');`);
    moveVerifiedHistoryBatch(f.hot,f.history,'job_lifecycle_events',[1]);
    moveVerifiedHistoryBatch(f.hot,f.history,'prompt_terminal_records',[1]);
    installQueueHistoryReads(f.hot);
    assert.equal(f.hot.prepare("INSERT OR IGNORE INTO job_lifecycle_events VALUES(2,'event','2026-09-30')").run().changes,0);
    assert.equal(f.hot.prepare('SELECT COUNT(*) n FROM job_lifecycle_events').get().n,1);
    assert.equal(f.hot.prepare('UPDATE prompt_terminal_records SET summary=? WHERE identity_key=?').run('Partial, repaired','identity').changes,1);
    assert.equal(f.hot.prepare('SELECT summary FROM prompt_terminal_records').get().summary,'Partial, repaired');
  }finally{f.close();}
});

// #8047 — the old exclusive VACUUM returned 'connections-busy' whenever any other
// connection had the WAL database open, i.e. always while Orbit ran. Reclaim is
// now incremental and must succeed with the "server" connection open throughout.
test('#8047 idle reclaim needs the incremental conversion, refuses active prompts, and frees pages beside an open connection',async()=>{
  const f=fixture();
  try {
    const dbPath=f.hot.name;
    f.hot.exec('CREATE TABLE filler (b BLOB)');
    const fill=f.hot.prepare('INSERT INTO filler VALUES (zeroblob(4000))');
    f.hot.transaction(()=>{for(let i=0;i<3000;i++)fill.run();})();
    f.hot.exec('DROP TABLE filler');
    f.hot.pragma('wal_checkpoint(TRUNCATE)');
    f.hot.close();
    const run=async()=>new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,[fileURLToPath(new URL('./fixtures/queue-compaction-7939.mjs',import.meta.url)),dbPath],
        {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
      let response;child.on('message',m=>{response=m;});child.once('error',reject);child.once('exit',code=>code===0?resolve(response):reject(Error(JSON.stringify(response))));
    });
    // Not yet converted: report it rather than fail silently as 'connections-busy'.
    assert.equal((await run()).reason,'needs-incremental-conversion');
    // Startup conversion runs while this is the only connection.
    const boot=getDatabase(dbPath,{queueHistory:false});
    const conversion=ensureIncrementalAutoVacuum(boot);
    assert.equal(conversion.converted,true,JSON.stringify(conversion));
    assert.equal(ensureIncrementalAutoVacuum(boot).reason,'already-incremental');
    // Recreate free pages under incremental mode, as retention moves do.
    boot.exec('CREATE TABLE filler (b BLOB)');
    const refill=boot.prepare('INSERT INTO filler VALUES (zeroblob(4000))');
    boot.transaction(()=>{for(let i=0;i<3000;i++)refill.run();})();
    boot.exec('DROP TABLE filler');
    assert.ok(boot.pragma('freelist_count',{simple:true})>1000);
    boot.close();
    const busy=await run();
    assert.equal(busy.reason,'prompts-active');assert.equal(busy.compacted,false);
    const idle=getDatabase(dbPath,{queueHistory:false});
    idle.prepare("UPDATE prompts SET status='completed'").run();
    idle.close();
    const result=await run();
    assert.equal(result.reason,'reclaimed',JSON.stringify(result));
    assert.equal(result.compacted,true);
    assert.equal(result.freePages,0);
    assert.ok(result.freePagesBefore>1000);
  } finally {if(f.hot.open)f.hot.close();f.history.close();rmSync(f.root,{recursive:true,force:true});}
});

test('#8113 stale launch state on a terminal prompt does not block idle reclaim',async()=>{
  const f=fixture();
  try {
    const dbPath=f.hot.name;
    f.hot.exec('CREATE TABLE filler (b BLOB)');
    const fill=f.hot.prepare('INSERT INTO filler VALUES (zeroblob(4000))');
    f.hot.transaction(()=>{for(let i=0;i<1000;i++)fill.run();})();
    f.hot.exec('DROP TABLE filler');
    f.hot.pragma('wal_checkpoint(TRUNCATE)');
    f.hot.prepare("UPDATE prompts SET status='completed'").run();
    f.hot.prepare("INSERT INTO prompts VALUES (3,'orphaned','claimed')").run();
    f.hot.close();

    const boot=getDatabase(dbPath,{queueHistory:false});
    assert.equal(ensureIncrementalAutoVacuum(boot).converted,true);
    boot.exec('CREATE TABLE filler (b BLOB)');
    const refill=boot.prepare('INSERT INTO filler VALUES (zeroblob(4000))');
    boot.transaction(()=>{for(let i=0;i<1000;i++)refill.run();})();
    boot.exec('DROP TABLE filler');
    boot.pragma('wal_checkpoint(TRUNCATE)');
    assert.ok(boot.pragma('freelist_count',{simple:true})>0);
    boot.close();

    const child=spawn(process.execPath,[fileURLToPath(new URL('./fixtures/queue-compaction-7939.mjs',import.meta.url)),dbPath],
      {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
    const result=await new Promise((resolve,reject)=>{
      let response;child.on('message',message=>{response=message;});child.once('error',reject);
      child.once('exit',code=>code===0?resolve(response):reject(Error(JSON.stringify(response))));
    });
    assert.equal(result.reason,'reclaimed',JSON.stringify(result));
    assert.equal(result.compacted,true);
  } finally {if(f.hot.open)f.hot.close();f.history.close();rmSync(f.root,{recursive:true,force:true});}
});

test('#8047 a re-derived cache key supersedes its archived version instead of aborting the slice',()=>{
  const f=fixture();
  try {
    f.hot.exec("CREATE TABLE completion_projection_row_cache (project TEXT,row_id INTEGER,derived_at TEXT,output_json TEXT,PRIMARY KEY(project,row_id)); INSERT INTO completion_projection_row_cache VALUES ('orbit',2,'2024-01-01','old')");
    initializeQueueHistory(f.hot);
    assert.equal(moveVerifiedHistoryBatch(f.hot,f.history,'completion_projection_row_cache',[1],{replace:true}),1);
    f.hot.prepare("INSERT INTO completion_projection_row_cache VALUES ('orbit',2,'2026-10-03','re-derived')").run();
    const rowid=f.hot.prepare('SELECT rowid AS r FROM completion_projection_row_cache').get().r;
    // The pre-#8047 copy (INSERT OR IGNORE) kept the old archived row and failed verification.
    assert.throws(()=>moveVerifiedHistoryBatch(f.hot,f.history,'completion_projection_row_cache',[rowid]),/copy verification failed/);
    assert.equal(moveVerifiedHistoryBatch(f.hot,f.history,'completion_projection_row_cache',[rowid],{replace:true}),1);
    assert.deepEqual(f.history.prepare('SELECT derived_at,output_json FROM completion_projection_row_cache').all(),[{derived_at:'2026-10-03',output_json:'re-derived'}]);
    assert.equal(f.hot.prepare('SELECT COUNT(*) n FROM completion_projection_row_cache').get().n,0);
  } finally {f.close();}
});

test('#8107 keeps the newest archived reference-delta outcome revision and removes the duplicate hot key',()=>{
  const f=fixture();
  try {
    assert.deepEqual(Object.keys(QUEUE_HISTORY_LATEST_ROW_TABLES),['reference_delta_outcomes']);
    f.hot.exec(`CREATE TABLE reference_delta_outcomes (
      project TEXT NOT NULL,row_identity TEXT NOT NULL,prompt_number TEXT,payload TEXT NOT NULL,
      source_at TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(project,row_identity));
      INSERT INTO reference_delta_outcomes VALUES ('orbit','prompt:1','1','archived','2026-09-01','2026-09-01T00:00:00.000Z');`);
    initializeQueueHistory(f.hot);
    assert.equal(moveVerifiedHistoryBatch(f.hot,f.history,'reference_delta_outcomes',[1]),1);
    f.hot.prepare(`INSERT INTO reference_delta_outcomes VALUES (?,?,?,?,?,?)`).run('orbit','prompt:1','1','newest','2026-09-02','2026-09-02T00:00:00.000Z');
    const newest=f.hot.prepare('SELECT rowid AS id FROM reference_delta_outcomes').get().id;
    assert.equal(moveVerifiedHistoryBatch(f.hot,f.history,'reference_delta_outcomes',[newest]),1);
    f.hot.prepare(`INSERT INTO reference_delta_outcomes VALUES (?,?,?,?,?,?)`).run('orbit','prompt:1','1','stale','2026-08-31','2026-08-31T00:00:00.000Z');
    const stale=f.hot.prepare('SELECT rowid AS id FROM reference_delta_outcomes').get().id;
    assert.equal(moveVerifiedHistoryBatch(f.hot,f.history,'reference_delta_outcomes',[stale]),1);
    assert.deepEqual(f.history.prepare('SELECT payload,updated_at FROM reference_delta_outcomes').all(),[{payload:'newest',updated_at:'2026-09-02T00:00:00.000Z'}]);
    assert.equal(f.hot.prepare('SELECT COUNT(*) AS n FROM reference_delta_outcomes').get().n,0);
    installQueueHistoryReads(f.hot);
    assert.deepEqual(f.hot.prepare('SELECT payload FROM reference_delta_outcomes').all(),[{payload:'newest'}]);
  } finally {f.close();}
});

test('#8107 reports a failed table while completing other moves and history expiration',async()=>{
  const f=fixture();
  try {
    f.hot.exec(`UPDATE prompts SET status='completed';
      CREATE TABLE reference_delta_outcomes (
        project TEXT NOT NULL,row_identity TEXT NOT NULL,payload TEXT NOT NULL,source_at TEXT,
        PRIMARY KEY(project,row_identity));
      INSERT INTO reference_delta_outcomes VALUES ('orbit','prompt:1','unmoved','2020-01-01');`);
    f.history.exec(`CREATE TABLE jev_shadow_log (id TEXT PRIMARY KEY,created_at TEXT NOT NULL);
      INSERT INTO jev_shadow_log VALUES ('expired','2020-01-01');`);
    const result=await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),compact:false});
    assert.match(result.tableFailures.reference_delta_outcomes,/requires reference_delta_outcomes\.updated_at/);
    assert.equal(result.moved.prompt_run_ledger,2,'a later table move completed');
    assert.equal(result.historyExpired.jev_shadow_log,1,'#8094 expiration ran after the table failure');
    assert.equal(f.history.prepare('SELECT COUNT(*) AS n FROM jev_shadow_log').get().n,0);
    assert.equal(f.hot.prepare('SELECT COUNT(*) AS n FROM reference_delta_outcomes').get().n,1,'the failed table stays hot for a later retry');
    assert.equal(result.hasMore,false,'a failed table is reported without requesting an immediate retry');
  } finally {f.close();}
});

test('#8094 expires only the enumerated 30-day diagnostic history tables, is resumable, and preserves every protected history row byte-for-byte',async()=>{
  const f=fixture();
  try {
    // This fixture is intentionally history-only: it proves expiration is not
    // inferred from retention kind, and no hot-to-history movement can mask a
    // changed protected row.
    f.hot.exec('DROP TABLE prompt_run_ledger');
    const cutoff=Date.UTC(2026,9,1)-30*24*60*60*1000;
    const old=new Date(cutoff-1).toISOString();
    const fresh=new Date(cutoff+1).toISOString();
    for(const [table,policy] of Object.entries(QUEUE_HISTORY_EXPIRATION_POLICIES)){
      f.history.exec(`CREATE TABLE "${table}" (id TEXT PRIMARY KEY,"${policy.column}" TEXT NOT NULL,payload BLOB NOT NULL)`);
      f.history.prepare(`INSERT INTO "${table}" VALUES (?,?,?)`).run(`${table}-old`,old,Buffer.from('old\u0000comparison'));
      f.history.prepare(`INSERT INTO "${table}" VALUES (?,?,?)`).run(`${table}-fresh`,fresh,Buffer.from('fresh\u00ffcomparison'));
    }
    const ineligible=HISTORY_TABLES.filter(table=>!Object.hasOwn(QUEUE_HISTORY_EXPIRATION_POLICIES,table));
    for(const table of ineligible){
      f.history.exec(`CREATE TABLE "${table}" (id TEXT PRIMARY KEY,payload BLOB NOT NULL)`);
      f.history.prepare(`INSERT INTO "${table}" VALUES (?,?)`).run(`${table}-protected`,Buffer.from(`protected:${table}\u0000`, 'utf8'));
    }
    const protectedSnapshot=()=>ineligible.map(table=>({table,rows:f.history.prepare(`SELECT id,hex(payload) payload FROM "${table}" ORDER BY id`).all()}));
    const before=protectedSnapshot();
    const active=await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),compact:false});
    assert.equal(active.historyExpiration.skipped,'prompts-active');
    assert.deepEqual(protectedSnapshot(),before);
    f.hot.prepare("UPDATE prompts SET status='completed'").run();
    const interrupted=await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),batchSize:1,maxBatches:1,compact:false});
    assert.equal(interrupted.hasMore,true,'a bounded slice leaves work for the next existing maintenance pass');
    const resumed=await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),batchSize:50,compact:false});
    assert.equal(resumed.hasMore,false);
    for(const [table,policy] of Object.entries(QUEUE_HISTORY_EXPIRATION_POLICIES)){
      assert.equal(f.history.prepare(`SELECT COUNT(*) n FROM "${table}" WHERE "${policy.column}" < ?`).get(new Date(cutoff).toISOString()).n,0,`${table} deletes only old rows`);
      assert.equal(f.history.prepare(`SELECT COUNT(*) n FROM "${table}"`).get().n,1,`${table} retains the fresh row`);
    }
    assert.deepEqual(protectedSnapshot(),before,'prompts, completion and verdict evidence, commit evidence, permits, and all other ineligible history rows are unchanged');
    const idempotent=await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),batchSize:50,compact:false});
    assert.deepEqual(idempotent.historyExpired,{},'a fully expired history slice is idempotent');
    assert.deepEqual(protectedSnapshot(),before);
    assert.equal(idempotent.historyVacuum.readyForIncrementalVacuum,false,'an ordinary history database reports conversion as a prerequisite');
  } finally {f.close();}
});

test('#8094 leaves history intact under a write lock and retries on the next maintenance slice',async()=>{
  const f=fixture();
  let lock;
  try {
    f.hot.exec('DROP TABLE prompt_run_ledger; UPDATE prompts SET status=\'completed\'');
    f.history.exec('CREATE TABLE jev_shadow_log (id TEXT PRIMARY KEY,created_at TEXT NOT NULL,payload BLOB NOT NULL)');
    f.history.exec('CREATE INDEX idx_queue_history_expiration_jev_shadow_log ON jev_shadow_log (julianday(created_at))');
    f.history.prepare('INSERT INTO jev_shadow_log VALUES (?,?,?)').run('old','2020-01-01T00:00:00.000Z',Buffer.from('unchanged while locked'));
    lock=getDatabase(f.history.name,{queueHistory:false,timeout:0});
    lock.exec('BEGIN IMMEDIATE');
    const contended=await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),compact:false});
    assert.equal(contended.historyExpiration.skipped,'connections-busy');
    assert.equal(f.history.prepare('SELECT hex(payload) payload FROM jev_shadow_log WHERE id=\'old\'').get().payload,Buffer.from('unchanged while locked').toString('hex').toUpperCase());
    lock.exec('ROLLBACK'); lock.close(); lock=null;
    const retried=await runQueueStorageSlice(f.hot,{now:Date.UTC(2026,9,1),compact:false});
    assert.equal(retried.historyExpired.jev_shadow_log,1);
    assert.equal(f.history.prepare('SELECT COUNT(*) n FROM jev_shadow_log').get().n,0);
  } finally {if(lock?.open) { try {lock.exec('ROLLBACK');} catch {} lock.close(); } f.close();}
});
