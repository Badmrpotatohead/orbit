import Database from 'better-sqlite3';
import { resolve } from 'node:path';
import { reportLegacyReviewRecovery } from '../src/prompt-review-store.js';

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--database') {
  throw new Error('Usage: review-recovery-dry-run.mjs --database <offline SQLite copy>. Read-only; no live repair option.');
}
const db = new Database(resolve(args[1]), { readonly: true, fileMustExist: true });
try {
  console.log(JSON.stringify({ dryRun: true, candidates: reportLegacyReviewRecovery(db) }, null, 2));
} finally { db.close(); }
