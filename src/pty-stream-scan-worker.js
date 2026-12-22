import { parentPort } from 'node:worker_threads';
import { createIncrementalPtyScanner } from './pty-stream-scan-core.js';

const scanners = new Map();
const menuTimers = new Map();
const MENU_NEEDS_INPUT_DELAY_MS = 20_000;

function clearMenuTimer(sessionId) {
  const timer = menuTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  menuTimers.delete(sessionId);
}

function toTransferableBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return Buffer.from(String(value ?? ''), 'utf8');
}

function getScanner(message) {
  const sessionId = String(message.sessionId || '');
  if (!sessionId) return null;
  let scanner = scanners.get(sessionId);
  if (!scanner) {
    scanner = createIncrementalPtyScanner({
      sessionId,
      agentLabel: message.agentLabel || '',
    });
    scanners.set(sessionId, scanner);
  }
  return scanner;
}

function emitEvents(events) {
  if (!events?.length || !parentPort) return;
  for (const event of events) {
    if (event.metadata?.kind === 'menu_pending' && event.metadata?.question) {
      clearMenuTimer(event.sessionId);
      const metadata = { ...event.metadata, kind: 'question', source: 'rendered-tui-confirm-timeout' };
      const timer = setTimeout(() => {
        menuTimers.delete(event.sessionId);
        parentPort?.postMessage({ ...event, metadata });
      }, MENU_NEEDS_INPUT_DELAY_MS);
      timer.unref?.();
      menuTimers.set(event.sessionId, timer);
      continue;
    }
    parentPort.postMessage(event);
  }
}

if (parentPort) {
  parentPort.on('message', (message) => {
    try {
      const type = String(message?.type || '');
      if (type === 'open') {
        const scanner = getScanner(message);
        if (message.tail) {
          emitEvents(scanner.resetFromTail(toTransferableBuffer(message.tail), message.seq || 0));
        }
        parentPort.postMessage({
          type: 'opened',
          sessionId: message.sessionId,
          seq: scanner.lastSeq,
        });
        return;
      }
      if (type === 'close') {
        clearMenuTimer(String(message.sessionId || ''));
        scanners.delete(String(message.sessionId || ''));
        parentPort.postMessage({ type: 'closed', sessionId: message.sessionId });
        return;
      }
      if (type === 'chunk' || type === 'replay') {
        const scanner = getScanner(message);
        const bytes = toTransferableBuffer(message.buffer ?? message.bytes ?? message.data);
        const events = type === 'replay'
          ? scanner.resetFromTail(bytes, message.seq)
          : scanner.push(bytes, message.seq, { source: message.source });
        emitEvents(events);
        parentPort.postMessage({
          type: 'consumed',
          sessionId: message.sessionId,
          seq: message.seq,
          stats: scanner.stats(),
        });
        return;
      }
    } catch (error) {
      parentPort.postMessage({
        type: 'error',
        sessionId: message?.sessionId || null,
        seq: message?.seq || 0,
        error: error?.message || String(error),
      });
    }
  });
  parentPort.postMessage({ type: 'ready' });
}
