import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { getDatabase } from '../../src/db-driver.js';
import { HISTORY_TABLES } from '../../src/queue-retention-policy.js';
import { quote } from '../../src/queue-history.js';
import { _summarizeUserApiUsageForSettings } from '../../src/routes/devtools.js';
import { DEFAULT_API_PRICING } from '../../src/config.js';

// Run after profile-queue-retention on its backup directory. No live writes.
const directory = resolve(process.argv[2]);
const baseline = getDatabase(join(directory, 'baseline.db'), {readonly:true, queueHistory:false});
const retained = getDatabase(join(directory, 'queue.db'), {readonly:true});
try {
  const present = new Set(baseline.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r=>r.name));
  let checked = 0;
  for (const table of HISTORY_TABLES.filter(t=>present.has(t) && t!=='prompts_archive')) {
    const keys = baseline.prepare(`PRAGMA table_info(${quote(table)})`).all().filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>quote(c.name)).join(',');
    const sql = `SELECT * FROM ${quote(table)} ORDER BY ${keys}`;
    assert.deepEqual(retained.prepare(sql).all(), baseline.prepare(sql).all(), `retained reader parity: ${table}`);
    checked++;
  }
  // Offline idle simulation altered five hot statuses after preservation checks;
  // compare the payload and stable identities consumed by dashboard/completions.
  const promptFields='id,project,prompt_number,content,verdict,verdict_source';
  const prompts=`SELECT ${promptFields} FROM prompts UNION ALL SELECT ${promptFields} FROM prompts_archive ORDER BY id`;
  assert.deepEqual(retained.prepare(prompts).all(),baseline.prepare(prompts).all(),'dashboard/completion prompt identity and evidence parity');
  const before=baseline.prepare('SELECT * FROM api_usage ORDER BY id').all();
  const after=retained.prepare('SELECT * FROM api_usage ORDER BY id').all();
  const since=before.reduce((minimum,r)=>Math.min(minimum,r.ts),Infinity);
  const until=before.reduce((maximum,r)=>Math.max(maximum,r.ts),0)+1;
  const summarize=rows=>{
    const {generated_at, ...values}=_summarizeUserApiUsageForSettings(rows,DEFAULT_API_PRICING,30,since,until,null,until);
    return values;
  };
  const summary=summarize(after);
  assert.deepEqual(summary,summarize(before),'actual cost settings summarizer parity');
  console.log(JSON.stringify({tableReaderParity:checked,promptViewParity:true,costSummaryParity:true,apiUsageRows:after.length,costCalls:summary.calls}));
} finally { baseline.close(); retained.close(); }
