import {getDatabase} from '../../src/db-driver.js';
import {compactQueueAtIdle,runQueueStorageSlice} from '../../src/queue-storage-maintenance.js';
// #8047: the running server always holds queue.db open. Keep a second
// connection open (and recently used) for the whole compaction, as production does.
const server=getDatabase(process.argv[2],{queueHistory:false,timeout:0});
server.prepare('SELECT COUNT(*) AS n FROM prompts').get();
const db=getDatabase(process.argv[2],{queueHistory:false,timeout:0});
try {
  const options=JSON.parse(process.argv[3] || '{}');
  const result=options.storage ? {storageMaintenance:await runQueueStorageSlice(db,options)} : compactQueueAtIdle(db,options);
  db.close();server.close();process.send(result,()=>process.exit(0));
}catch(error){if(db.open)db.close();if(server.open)server.close();process.send({error:error.message},()=>process.exit(1));}
