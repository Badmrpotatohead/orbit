import { parentPort } from 'node:worker_threads';

parentPort.on('message', async ({ id, value, operation }) => {
  const started = performance.now();
  try {
    const bytes = operation === 'security-evidence'
      ? Buffer.from((await import('./security/evidence.js')).buildSecurityEvidence(value), 'utf8')
      : Buffer.from(JSON.stringify(value), 'utf8');
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    parentPort.postMessage({
      id,
      bodyBuffer: buffer,
      workerMs: Math.max(1, Math.round(performance.now() - started)),
    }, [buffer]);
  } catch (error) {
    parentPort.postMessage({
      id,
      error: { message: operation === 'security-evidence' ? 'Security evidence processing failed.' : error?.message || String(error), code:error?.code, status:error?.status },
    });
  }
});
