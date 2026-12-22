import { parentPort, workerData } from 'node:worker_threads';
import { buildQueueAllCanonicalPayload, prepareLegacyQueueAllRows } from './queue-all-builder.js';
import { createQueueAllDbReader, openQueueAllReadOnlyDb } from './queue-all-worker-db.js';
import { synchronizeQueueReadConnection } from './queue-history.js';
import { readQueueAllWorkerSnapshots } from './queue-all-worker-snapshots.js';
import { buildApiUsageSummary } from './api-usage-summary.js';

const db = openQueueAllReadOnlyDb(workerData.dbPath);
const dbReader = createQueueAllDbReader(db);

async function handleMessage(message) {
  const workerStarted = performance.now();
  try {
    // The dashboard can invalidate its queue revision faster than a cold
    // projection build completes. parentPort invokes async listeners without
    // waiting for the previous promise, so the former listener let every new
    // revision build concurrently in this one isolate. Timed-out callers then
    // abandoned those builds while their multi-megabyte projection graphs kept
    // growing the worker heap until Electron aborted at its 4 GiB limit.
    //
    // The promise chain below gives this worker one build lane. A message whose
    // caller deadline elapsed while it waited is discarded before it touches
    // SQLite or the projection files.
    if (Number.isFinite(Number(message?.deadline)) && Date.now() >= Number(message.deadline)) {
      parentPort.postMessage({
        id: message?.id,
        requestKey: message?.requestKey,
        inputSignature: message?.inputSignature,
        error: {
          name: 'Error',
          message: 'queue/all worker request expired before execution',
          code: 'QUEUE_ALL_WORKER_EXPIRED',
        },
      });
      return;
    }
    if (message?.op === 'hang-for-test') await new Promise(() => {});
    if (message?.op === 'assert-read-only') {
      let writeRejected = false;
      try { dbReader.attemptWriteForTest(); } catch { writeRejected = true; }
      parentPort.postMessage({ id: message.id, result: { queryOnly: dbReader.assertReadOnly(), writeRejected } });
      return;
    }
    if (message?.op === 'throw-for-test') throw new Error('injected queue/all worker failure');
    synchronizeQueueReadConnection(db);
    if (message?.op === 'api-usage-summary') {
      const summary = buildApiUsageSummary(db, message.input);
      parentPort.postMessage({
        id: message.id, requestKey: message.requestKey, inputSignature: message.inputSignature,
        result: { summary }, workerMs: Math.round(performance.now() - workerStarted),
      });
      return;
    }
    if (message?.op === 'read-legacy-rows') {
      const result = prepareLegacyQueueAllRows(dbReader.readLegacyRows(message.input?.params || {}));
      parentPort.postMessage({
        id: message.id,
        requestKey: message.requestKey,
        inputSignature: message.inputSignature,
        result,
        workerMs: Math.round(performance.now() - workerStarted),
      });
      return;
    }
    if (message?.op === 'read-needs-you-snapshot') {
      const result = dbReader.readNeedsYouSnapshot(message.input || {});
      parentPort.postMessage({
        id: message.id,
        requestKey: message.requestKey,
        inputSignature: message.inputSignature,
        result,
        workerMs: Math.round(performance.now() - workerStarted),
      });
      return;
    }
    if (message?.op !== 'build') throw new Error(`unknown queue/all worker op: ${message?.op || 'missing'}`);
    const result = await buildQueueAllCanonicalPayload({
      ...message.input,
      dbReader,
      readSnapshots: readQueueAllWorkerSnapshots,
      orbitDir: workerData.orbitDir,
      qaDbPath: workerData.qaDbPath,
    });
    const byteEncodeStarted = performance.now();
    const bytes = Buffer.from(result.body, 'utf8');
    const workerByteEncode = Math.max(0, Math.round(performance.now() - byteEncodeStarted));
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    parentPort.postMessage({
      id: message.id,
      requestKey: message.requestKey,
      inputSignature: message.inputSignature,
      result: {
        ...result,
        body: undefined,
        bodyBuffer: buffer,
        payloadBytes: bytes.byteLength,
        phaseTimings: {
          ...(result.phaseTimings || {}),
          workerByteEncode,
        },
      },
      workerMs: Math.round(performance.now() - workerStarted),
    }, [buffer]);
  } catch (error) {
    parentPort.postMessage({
      id: message?.id,
      requestKey: message?.requestKey,
      inputSignature: message?.inputSignature,
      error: { name: error?.name || 'Error', message: error?.message || String(error), code: error?.code || null },
    });
  }
}

let dispatchTail = Promise.resolve();
parentPort.on('message', (message) => {
  dispatchTail = dispatchTail.then(
    () => handleMessage(message),
    () => handleMessage(message),
  );
});
