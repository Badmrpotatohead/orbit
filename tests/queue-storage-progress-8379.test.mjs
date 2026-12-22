import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { getDatabase } from '../src/db-driver.js';
import { runQueueStorageSlice } from '../src/queue-storage-maintenance.js';
import { compactionFollowUp } from '../src/prompt-archive-maintenance.js';
import { spawn } from '../src/managed-child-process.js';

function fixture() {
  const root=mkdtempSync(join(tmpdir(),'orbit-progress-'));
  const hot=getDatabase(join(root,'queue.db'),{queueHistory:false});
  hot.pragma('auto_vacuum = INCREMENTAL');
  hot.pragma('journal_mode = WAL');
  hot.exec(`CREATE TABLE prompts(id INTEGER PRIMARY KEY,status TEXT,launch_state TEXT);
    INSERT INTO prompts VALUES(1,'running',NULL);
    CREATE TABLE prompt_run_ledger(id INTEGER PRIMARY KEY,queue_row_id INTEGER,recorded_at TEXT,payload TEXT);
    CREATE TABLE maintenance_sweep_watermarks(sweep_key TEXT PRIMARY KEY,successful_at TEXT,project_heads_json TEXT);`);
  return {hot,close(){hot.close();rmSync(root,{recursive:true,force:true});}};
}

test('#8379 no eligible rows complete despite spent setup budget, with no repeated schema creation',async()=>{
  const f=fixture();
  try {
    f.hot.exec("INSERT INTO prompt_run_ledger VALUES(1,1,'2020-01-01','active evidence')");
    const first=await runQueueStorageSlice(f.hot,{compact:false,budgetMs:0});
    assert.equal(first.hasMore,false);
    assert.equal(first.batches,0);
    assert.equal(first.budgetHit,true);
    assert.ok(f.hot.prepare("SELECT 1 FROM maintenance_sweep_watermarks WHERE sweep_key='queue-storage-full-drain'").get());
    const ddl=[];
    const observed=new Proxy(f.hot,{get(target,key){
      if(key==='exec')return sql=>{ddl.push(sql);return target.exec(sql);};
      const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
    }});
    const next=await runQueueStorageSlice(observed,{compact:false,budgetMs:0});
    assert.equal(next.hasMore,false);
    assert.ok(!ddl.some(sql=>/CREATE INDEX|CREATE TRIGGER/.test(sql)),JSON.stringify(ddl));
    const history=getDatabase(join(f.hot.name,'..','queue-history.db'),{queueHistory:false});
    try {assert.equal(history.prepare("SELECT 1 FROM sqlite_schema WHERE name='prompt_run_ledger'").get(),undefined,'no history schema setup for an ineligible table');}
    finally {history.close();}
  } finally {f.close();}
});

test('#8379 backlog makes an atomic first move after setup budget expires, drains, and stops',async()=>{
  const f=fixture();
  try {
    f.hot.exec("INSERT INTO prompt_run_ledger VALUES(1,1,'2020-01-01','active evidence'),(2,2,'2020-01-01','one'),(3,2,'2020-01-01','two')");
    const results=[];
    do {results.push(await runQueueStorageSlice(f.hot,{compact:false,batchSize:1,budgetMs:0}));}
    while(results.at(-1).hasMore && results.length<5);
    assert.equal(results.length,2);
    assert.deepEqual(results.map(r=>r.moved.prompt_run_ledger),[1,1]);
    assert.equal(results.at(-1).hasMore,false);
    assert.ok(results.every(r=>r.budgetHit === (r.elapsedMs>=0)));
    const drained=await runQueueStorageSlice(f.hot,{compact:false,budgetMs:0});
    assert.deepEqual(drained.moved,{});assert.equal(drained.hasMore,false);
    assert.deepEqual(f.hot.prepare('SELECT payload FROM prompt_run_ledger').all(),[{payload:'active evidence'}]);
    const history=getDatabase(join(f.hot.name,'..','queue-history.db'),{queueHistory:false});
    try {assert.deepEqual(history.prepare('SELECT payload FROM prompt_run_ledger ORDER BY id').all(),[{payload:'one'},{payload:'two'}]);}
    finally {history.close();}
    const fresh=await runQueueStorageSlice(f.hot,{compact:false,budgetMs:2000});
    assert.equal(fresh.budgetHit,fresh.elapsedMs>=2000);
  } finally {f.close();}
});

test('#8379 a locked expiration slice never requests a zero-progress immediate follow-up',async()=>{
  const f=fixture();let history;
  try {
    f.hot.exec("UPDATE prompts SET status='completed'");
    history=getDatabase(join(f.hot.name,'..','queue-history.db'),{queueHistory:false});
    history.pragma('journal_mode = WAL');
    history.exec(`CREATE TABLE jev_shadow_log(id TEXT PRIMARY KEY,created_at TEXT);
      CREATE INDEX idx_queue_history_expiration_jev_shadow_log ON jev_shadow_log(julianday(created_at));
      INSERT INTO jev_shadow_log VALUES('old','2020-01-01'); BEGIN IMMEDIATE;`);
    const result=await runQueueStorageSlice(f.hot,{compact:false});
    assert.equal(result.hasMore,false);assert.deepEqual(result.historyExpired,{});
    assert.equal(result.historyExpiration.skipped,'connections-busy');
    assert.equal(f.hot.prepare('SELECT COUNT(*) n FROM maintenance_sweep_watermarks').get().n,0);
  } finally {if(history?.open){history.exec('ROLLBACK');history.close();}f.close();}
});

test('#8379 idle expiration makes progress after a spent setup budget and stops on fresh history',async()=>{
  const f=fixture();let history;
  try {
    f.hot.exec("UPDATE prompts SET status='completed'");
    history=getDatabase(join(f.hot.name,'..','queue-history.db'),{queueHistory:false});
    history.pragma('journal_mode = WAL');
    history.exec(`CREATE TABLE jev_shadow_log(id TEXT PRIMARY KEY,created_at TEXT);
      INSERT INTO jev_shadow_log VALUES('one','2020-01-01'),('two','2020-01-01'),('fresh','2099-01-01');`);
    const first=await runQueueStorageSlice(f.hot,{compact:false,batchSize:1,budgetMs:0});
    assert.equal(first.historyExpired.jev_shadow_log,1);assert.equal(first.hasMore,true);
    const next=await runQueueStorageSlice(f.hot,{compact:false,batchSize:1,budgetMs:0});
    assert.equal(next.historyExpired.jev_shadow_log,1);
    // A full final batch may require one empty probe; it must stop in that slice.
    const drained=await runQueueStorageSlice(f.hot,{compact:false,budgetMs:0,maxBatches:1});
    assert.equal(drained.hasMore,false);assert.equal(drained.batches,0);
    assert.deepEqual(history.prepare('SELECT id FROM jev_shadow_log').all(),[{id:'fresh'}]);
  } finally {history?.close();f.close();}
});

test('#8379 drained storage reaches compaction, retries after activity, and reclaims over idle slices',async()=>{
  const f=fixture();
  const run=options=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[fileURLToPath(new URL('./fixtures/queue-compaction-7939.mjs',import.meta.url)),f.hot.name,JSON.stringify(options)],
      {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
    let response;child.on('message',m=>{response=m;});child.once('error',reject);
    child.once('exit',code=>code===0?resolve(response):reject(Error(JSON.stringify(response))));
  });
  try {
    f.hot.exec('CREATE TABLE filler(b BLOB)');
    const insert=f.hot.prepare('INSERT INTO filler VALUES(zeroblob(4000))');
    f.hot.transaction(()=>{for(let i=0;i<3000;i++)insert.run();})();
    f.hot.exec('DROP TABLE filler');f.hot.pragma('wal_checkpoint(TRUNCATE)');
    const busy=await run({storage:true,budgetMs:0});
    assert.equal(busy.storageMaintenance.hasMore,false);
    assert.equal(busy.storageMaintenance.compaction.reason,'prompts-active');
    assert.equal(compactionFollowUp(busy),'idle-retry');
    const before=busy.storageMaintenance.compaction.bytesBefore;
    f.hot.exec("UPDATE prompts SET status='completed'");
    let result;let slices=0;
    do {
      result=await run({budgetMs:1,slicePages:64});slices++;
      if(result.freePages>0)assert.equal(compactionFollowUp({storageMaintenance:{compaction:result}}),'continue');
    } while(result.freePages>0 && slices<100);
    assert.ok(slices>1);assert.equal(result.freePages,0);
    assert.ok(result.bytesAfter<before,JSON.stringify(result));
  } finally {f.close();}
});

test('#8379 permit eligibility probes only hot identities and preserves unfinished authority',async()=>{
  const f=fixture();let history;
  try {
    f.hot.exec(`CREATE TABLE publication_writer_permits(permit_id TEXT PRIMARY KEY,issued_at TEXT);
      CREATE TABLE publication_writer_permit_completions(permit_id TEXT PRIMARY KEY,completed_at TEXT);
      INSERT INTO publication_writer_permits VALUES('archived-completion','2020-01-01'),('hot-completion','2020-01-01'),('unfinished','2020-01-01');
      INSERT INTO publication_writer_permit_completions VALUES('hot-completion','2020-01-01');`);
    history=getDatabase(join(f.hot.name,'..','queue-history.db'),{queueHistory:false});
    history.pragma('journal_mode = WAL');
    history.exec(`CREATE TABLE publication_writer_permit_completions(permit_id TEXT PRIMARY KEY,completed_at TEXT);
      INSERT INTO publication_writer_permit_completions VALUES('archived-completion','2020-01-01');`);
    const insert=history.prepare("INSERT INTO publication_writer_permit_completions VALUES(?,'2020-01-01')");
    history.transaction(()=>{for(let i=0;i<1000;i++)insert.run(`cold-only-${i}`);})();
    const result=await runQueueStorageSlice(f.hot,{compact:false});
    assert.deepEqual(result.tableFailures,{});
    assert.equal(result.moved.publication_writer_permits,2);
    assert.equal(f.hot.prepare('SELECT COUNT(*) n FROM retention_completed_permits').get().n,2);
    assert.deepEqual(f.hot.prepare('SELECT permit_id FROM publication_writer_permits').all(),[{permit_id:'unfinished'}]);
    assert.equal(history.prepare('SELECT COUNT(*) n FROM publication_writer_permits').get().n,2);
  } finally {history?.close();f.close();}
});
