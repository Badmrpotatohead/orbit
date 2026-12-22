import { parentPort, workerData } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { openLedger } from './store.js';
import { LEDGER_SCHEMA_VERSION } from './schema.js';
import { createLedgerService } from './service.js';
import { createLedgerRuntime } from './runtime.js';
import { setVaultRedactionEntries } from '../vault-redaction.js';

const {kind,method,args,options,redactions}=workerData;
const started=performance.now();
const now=()=>new Date(Date.parse(options.date)+performance.now()-started);
setVaultRedactionEntries(redactions);
const read=kind==='schema' || kind==='service' && ['summary','summaryJson','lines','linesJson','spend','renewals'].includes(method);
function open() {
  const { ledgerPath } = options;
  if (!read || !existsSync(ledgerPath)) return openLedger(ledgerPath);
  const store = openLedger(ledgerPath, { readonly: true });
  const version = store.db.pragma('user_version', { simple: true });
  if (version === LEDGER_SCHEMA_VERSION) return store;
  store.close();
  // The file can exist before the first worker has finished migrating it.
  // The writable open serializes migrations using SQLite's write lock.
  return openLedger(ledgerPath);
}
let credentialRequest=0;
const resolveCredential=ref=>new Promise((resolve,reject)=>{
  const requestId=++credentialRequest;
  const receive=message=>{
    if(message.requestId!==requestId)return;
    parentPort.off('message',receive);
    if(message.error)reject(new Error(message.error));else resolve(message.value);
  };
  parentPort.on('message',receive);
  parentPort.postMessage({credential:ref,requestId});
});
try {
  if (kind === 'schema') {
    open().close();
    parentPort.postMessage({ result: true });
  } else {
    const runtime=createLedgerRuntime({...options,open,resolveCredential,isPrimary:()=>true,
      nodeId:()=>options.node,now,projectSettings:()=>options.settings});
    const service=createLedgerService({...options,open,runtime,
      projects:()=>options.projects,vendors:()=>options.vendors,now:()=>new Date(options.date),credentialMetadata:()=>options.credentialEntries || []});
    const result=await (kind==='runtime'?runtime:service)[method](...args);
    parentPort.postMessage({result});
  }
} catch(error) {
  parentPort.postMessage({error:error.message,status:error.status});
} finally { parentPort.close(); }
