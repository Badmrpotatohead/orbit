// The destructive diagnostics worker has been replaced by the shared archive
// scheduler. Preservation and compaction tests now live in queue-storage-maintenance-7939.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
test('production has one off-thread queue maintenance owner',()=>{
 const server=readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
 assert.doesNotMatch(server,/runQueueDiagnosticsRetentionOffThread/);
 assert.equal(existsSync(new URL('../src/queue-diagnostics-retention-worker.js',import.meta.url)),false);
 const startup=readFileSync(new URL('../src/queue-db-maintenance.js',import.meta.url),'utf8');
 assert.doesNotMatch(startup,/db\.exec\('VACUUM'\)/);
});
