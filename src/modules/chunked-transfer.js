/**
 * Transport-neutral chunked file transfer (prompt #8622).
 *
 * Extracted from remote-artifact-source.js so two callers can share one
 * implementation of the parts that matter for correctness: 128 KB chunks, a
 * 16-chunk acknowledgement window, and sha512 hashing. The callers decide what
 * may be sent, to whom, and what the frames are called:
 *
 *   - build artifacts (remote-artifact-source.js): build:artifact:* frames,
 *     behaviour unchanged;
 *   - compute job artifacts (src/compute/job-artifact-source.js):
 *     job:artifact:* frames, frozen manifest entries only.
 *
 * Nothing here knows about the relay, builds or jobs.
 */
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, openSync, readSync, writeSync } from 'node:fs';

export const TRANSFER_CHUNK_BYTES = 128 * 1024;
/** Chunks in flight before the sender waits for an acknowledgement. */
export const TRANSFER_ACK_WINDOW = 16;
export const TRANSFER_ACK_TIMEOUT_MS = 60_000;
export const SHA512_HEX_RX = /^[0-9a-f]{128}$/;

export function sha512Hex(buffer) {
  return createHash('sha512').update(buffer).digest('hex');
}

/** sha512 and byte count of an open descriptor, read from its start. */
export function sha512OfDescriptor(fd) {
  const hash = createHash('sha512');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let bytes = 0;
  let position = 0;
  for (;;) {
    const read = readSync(fd, buffer, 0, buffer.length, position);
    if (read === 0) break;
    hash.update(buffer.subarray(0, read));
    bytes += read;
    position += read;
  }
  return { bytes, sha512: hash.digest('hex') };
}

/**
 * Stateful windowed sender. `start(key, job)` streams one source:
 *
 *   job.open()                 -> async iterable of Buffers (a fresh read stream)
 *   job.sendChunk(seq, base64) -> boolean (false: the transport refused it)
 *   job.sendComplete(chunks)   -> void
 *   job.sendError(error)       -> void (reading the source failed)
 *   job.label                  -> text for logs
 *   job.messages               -> optional {ackTimeout, refused} log lines
 *
 * A key is registered synchronously by start(), so a caller can refuse a
 * duplicate request with has(key) before any byte is read.
 */
export function createChunkedSender({
  chunkBytes = TRANSFER_CHUNK_BYTES,
  ackWindow = TRANSFER_ACK_WINDOW,
  ackTimeoutMs = TRANSFER_ACK_TIMEOUT_MS,
  log = () => {},
  logPrefix = '[chunked-transfer]',
} = {}) {
  const transfers = new Map();

  function finish(key) {
    const transfer = transfers.get(key);
    if (!transfer) return;
    transfers.delete(key);
    transfer.cancelled = true;
    transfer.wake?.();
  }

  async function run(key, job, transfer) {
    let seq = 0;
    try {
      for await (const chunk of job.open({ highWaterMark: chunkBytes })) {
        if (transfer.cancelled) return;
        while (!transfer.cancelled && seq - transfer.acked > ackWindow) {
          const waited = await new Promise((resolveWait) => {
            const timer = setTimeout(() => resolveWait(false), ackTimeoutMs);
            timer.unref?.();
            transfer.wake = () => { clearTimeout(timer); resolveWait(true); };
          });
          transfer.wake = null;
          if (!waited) {
            log(job.messages?.ackTimeout || `${logPrefix} ${job.label}: the receiver stopped acknowledging chunks; transfer abandoned.`);
            return;
          }
        }
        if (transfer.cancelled) return;
        const ok = job.sendChunk(seq, Buffer.from(chunk).toString('base64'));
        if (!ok) {
          log(job.messages?.refused || `${logPrefix} ${job.label}: relay refused a chunk; transfer abandoned.`);
          return;
        }
        seq += 1;
      }
      if (!transfer.cancelled) job.sendComplete(seq);
    } catch (error) {
      job.sendError(error);
    } finally {
      if (transfers.get(key) === transfer) finish(key);
      job.onEnd?.();
    }
  }

  return {
    start(key, job) {
      if (transfers.has(key)) return false;
      const transfer = { cancelled: false, acked: -1, wake: null, meta: job.meta || null };
      transfers.set(key, transfer);
      void run(key, job, transfer);
      return true;
    },
    ack(key, seq) {
      const transfer = transfers.get(key);
      if (!transfer) return false;
      const value = Number(seq);
      if (Number.isInteger(value) && value > transfer.acked) transfer.acked = value;
      transfer.wake?.();
      return true;
    },
    cancel(key) {
      finish(key);
    },
    has(key) {
      return transfers.has(key);
    },
    meta(key) {
      return transfers.get(key)?.meta ?? null;
    },
    size() {
      return transfers.size;
    },
  };
}

/** A read stream over a path (the build caller) — follows the path at open time. */
export function openPathStream(path) {
  return options => createReadStream(path, options);
}

/** A read stream over an already-verified descriptor (the job caller). */
export function openDescriptorStream(fd) {
  return options => createReadStream(null, { ...options, fd, autoClose: true, start: 0 });
}

/**
 * In-order receiver that writes straight to disk and bounds the bytes it
 * accepts by the declared size. write() refuses a gap, a duplicate past the
 * cursor, or a byte beyond the declaration; finish() checks size and sha512.
 */
export function createOrderedFileSink({ path, expectedBytes, expectedSha512 = null, maxChunkBytes = TRANSFER_CHUNK_BYTES,
  mode = 0o600 }) {
  const declared = Number(expectedBytes);
  if (!Number.isSafeInteger(declared) || declared < 0) throw new Error('declared size is invalid');
  const fd = openSync(path, 'wx', mode);
  const hash = createHash('sha512');
  let received = 0;
  let next = 0;
  let closed = false;
  const close = () => { if (!closed) { closed = true; closeSync(fd); } };
  return {
    get received() { return received; },
    get nextSeq() { return next; },
    get complete() { return received === declared; },
    /** @returns {'written'|'duplicate'} or throws with .code */
    write(seq, buffer) {
      if (closed) throw Object.assign(new Error('sink is closed'), { code: 'transfer_closed' });
      if (!Number.isInteger(seq) || seq < 0) throw Object.assign(new Error('chunk sequence is invalid'), { code: 'bad_sequence' });
      if (seq < next) return 'duplicate';
      if (seq > next) throw Object.assign(new Error(`chunk ${seq} arrived while ${next} was expected`), { code: 'bad_sequence' });
      if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > maxChunkBytes) {
        throw Object.assign(new Error('chunk size is invalid'), { code: 'chunk_too_large' });
      }
      if (received + buffer.length > declared) {
        throw Object.assign(new Error('more bytes arrived than were declared'), { code: 'size_exceeded' });
      }
      let written = 0;
      while (written < buffer.length) written += writeSync(fd, buffer, written, buffer.length - written, received + written);
      hash.update(buffer);
      received += buffer.length;
      next += 1;
      return 'written';
    },
    finish() {
      close();
      if (received !== declared) throw Object.assign(new Error('received size does not match the declaration'), { code: 'size_mismatch' });
      const sha512 = hash.digest('hex');
      if (expectedSha512 && sha512 !== String(expectedSha512).toLowerCase()) {
        throw Object.assign(new Error('received bytes do not match the declared sha512'), { code: 'hash_mismatch' });
      }
      return { bytes: received, sha512 };
    },
    abort() { close(); },
  };
}
