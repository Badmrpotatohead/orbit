import Database from 'better-sqlite3';
import { qaResultsDb } from '../src/paths.js';

const db = new Database(qaResultsDb, { readonly: true });

console.log('=== Schema ===');
const cols = db.prepare(`PRAGMA table_info(validations)`).all();
console.log(cols.map(c => c.name).join(', '));

console.log('\n=== Last 10 validations (any project) ===');
const rows = db.prepare(`
  SELECT project, prompt_number, queue_row_id, validated, validation_kind, validation_source, validated_at, validation_started_at, substr(validation_notes,1,80) as notes
  FROM validations
  ORDER BY validated_at DESC NULLS LAST
  LIMIT 10
`).all();
for (const r of rows) console.log(JSON.stringify(r));

console.log('\n=== Most recent Orbit auto-validations ===');
const auto = db.prepare(`
  SELECT prompt_number, validated, validation_kind, validation_source, validated_at, substr(validation_notes,1,80) as notes
  FROM validations
  WHERE project='orbit' AND validation_source='auto'
  ORDER BY validated_at DESC
  LIMIT 5
`).all();
for (const r of auto) console.log(JSON.stringify(r));

console.log('\n=== Count by source ===');
const cnt = db.prepare(`
  SELECT validation_source, COUNT(*) as n
  FROM validations
  WHERE project='orbit'
  GROUP BY validation_source
`).all();
for (const r of cnt) console.log(JSON.stringify(r));

db.close();
