import { Worker } from 'node:worker_threads';
import { getVaultRedactionEntries } from '../vault-redaction.js';

// Execution boundary only: scheduling and single-flight remain runtime.js's
// existing tick and database leases. No database work runs on the caller.
export function ledgerJob(kind, method, args, options, resolveCredential) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.js', import.meta.url), {
      workerData: { kind, method, args, options, redactions:getVaultRedactionEntries() },
    });
    let settled=false;
    worker.on('message', async message => {
      if(message.credential) {
        try { worker.postMessage({requestId:message.requestId,value:await resolveCredential(message.credential)}); }
        catch { worker.postMessage({requestId:message.requestId,error:'The source credential is unavailable'}); }
        return;
      }
      settled=true;
      if(message.error)reject(Object.assign(new Error(message.error),{status:message.status}));
      else resolve(message.result);
    });
    worker.on('error', reject);
    worker.on('exit', code => {if(!settled)reject(new Error(`Ledger worker exited before returning (${code})`));});
  });
}
