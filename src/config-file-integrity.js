import * as fs from 'node:fs';

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writeConfigFileAtomic(finalPath, serialized, {
  ops = fs,
  retryDelays = [10, 20, 40, 80, 120, 180, 250, 350],
} = {}) {
  const temporary = `${finalPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  const expectedBytes = Buffer.byteLength(serialized, 'utf8');
  let descriptor = null;
  try {
    descriptor = ops.openSync(temporary, 'wx', 0o600);
    ops.writeFileSync(descriptor, serialized, 'utf8');
    ops.fsyncSync(descriptor);
    ops.closeSync(descriptor);
    descriptor = null;

    const verified = ops.readFileSync(temporary, 'utf8');
    JSON.parse(verified);
    if (Buffer.byteLength(verified, 'utf8') !== expectedBytes) {
      throw new Error('Temporary config size changed before publish');
    }

    for (let attempt = 0; ; attempt += 1) {
      try {
        ops.renameSync(temporary, finalPath);
        break;
      } catch (error) {
        const retryable = ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
        if (!retryable || attempt >= retryDelays.length) {
          // A direct copy over the live path is deliberately forbidden: a
          // partial copy can truncate the only valid config under disk pressure.
          throw error;
        }
        sleepSync(retryDelays[attempt]);
      }
    }
  } finally {
    try { if (descriptor !== null) ops.closeSync(descriptor); } catch { /* best effort */ }
    try { if (ops.existsSync(temporary)) ops.unlinkSync(temporary); } catch { /* best effort */ }
  }
}
