import { DEFAULT_BUILD_SNAPSHOT_MAX_BASE64_BYTES } from './build-source-snapshot.js';

// sivants-api/src/relay.js configures ws maxPayload to exactly 1 MiB.
// Replace the single oversized build:send frame; keep the existing RPC deadline.
export const BUILD_REQUEST_TIMEOUT_MS = 15_000;
export const RELAY_BUILD_FRAME_BYTES = 1024 * 1024;

export function privateBuildFrames(message, maxBytes = RELAY_BUILD_FRAME_BYTES) {
  if (!message.privateSource || Buffer.byteLength(JSON.stringify(message)) <= maxBytes) return [message];
  const { payload, ...identity } = message.privateSource;
  if (typeof payload !== 'string' || payload.length > DEFAULT_BUILD_SNAPSHOT_MAX_BASE64_BYTES) throw new Error('Invalid private source size.');
  const frame = { ...message, privateSource: { ...identity, payload: '' },
    privateSourceChunk: { index: DEFAULT_BUILD_SNAPSHOT_MAX_BASE64_BYTES, count: DEFAULT_BUILD_SNAPSHOT_MAX_BASE64_BYTES } };
  const capacity = maxBytes - Buffer.byteLength(JSON.stringify(frame));
  if (capacity < 1) throw new Error('Build request envelope exceeds relay limit.');
  const count = Math.ceil(payload.length / capacity);
  return Array.from({ length: count }, (_, index) => ({ ...frame,
    privateSource: { ...identity, payload: payload.slice(index * capacity, (index + 1) * capacity) },
    privateSourceChunk: { index, count } }));
}

export function createPrivateBuildAssembler({ timeoutMs = BUILD_REQUEST_TIMEOUT_MS, maxBytes = DEFAULT_BUILD_SNAPSHOT_MAX_BASE64_BYTES } = {}) {
  const pending = new Map();
  let bufferedBytes = 0;
  function remove(key) {
    const entry = pending.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    bufferedBytes -= entry.bytes;
    pending.delete(key);
  }
  return function assemble(message) {
    if (!message.privateSourceChunk) return message;
    const { index, count } = message.privateSourceChunk;
    const payload = message.privateSource?.payload;
    // One transfer per authenticated sender/project; mismatched requests cannot
    // append to another request's bytes or reserve unbounded empty entries.
    const key = JSON.stringify([message.sourceNodeId, message.project]);
    const { privateSourceChunk, privateSource, ...envelope } = message;
    const identity = JSON.stringify({ ...envelope, privateSource: { ...privateSource, payload: '' } });
    try {
      if (!Number.isInteger(index) || !Number.isInteger(count) || count < 2 || count > maxBytes
          || index < 0 || index >= count || typeof payload !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(payload)
          || payload.length > RELAY_BUILD_FRAME_BYTES) throw new Error('Invalid private source chunk.');
      let entry = pending.get(key);
      if (!entry) {
        if (index !== 0) throw new Error('Private source transfer is incomplete or expired.');
        entry = { identity, count, parts: [], bytes: 0, timer: setTimeout(() => remove(key), timeoutMs) };
        entry.timer.unref?.();
        pending.set(key, entry);
      }
      if (entry.identity !== identity || entry.count !== count || entry.parts.length !== index) throw new Error('Private source chunk identity or order mismatch.');
      if (bufferedBytes + payload.length > maxBytes) throw new Error('Private source transfer exceeds size cap.');
      entry.parts.push(payload);
      entry.bytes += payload.length;
      bufferedBytes += payload.length;
      if (index + 1 !== count) return null;
      const complete = { ...envelope, privateSource: { ...privateSource, payload: entry.parts.join('') } };
      remove(key);
      return complete;
    } catch (error) { remove(key); throw error; }
  };
}

export const assemblePrivateBuildMessage = createPrivateBuildAssembler();
