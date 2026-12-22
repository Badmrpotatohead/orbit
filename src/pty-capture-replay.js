import { readFileSync } from 'node:fs';

import { createPtyScreenMirror } from './pty-screen-mirror.js';
import {
  inferPtyGeometryFromCapture,
  normalizePtyGeometryEvents,
  normalizePtySize,
  readPtyGeometryEvents,
} from './pty-capture-geometry.js';

const REPLAY_SCROLLBACK = 10_000;
const FEED_CHUNK_BYTES = 64 * 1024;

async function feedRange(mirror, bytes, start, end) {
  for (let offset = start; offset < end; offset += FEED_CHUNK_BYTES) {
    const sliceEnd = Math.min(end, offset + FEED_CHUNK_BYTES);
    mirror.feed(bytes.subarray(offset, sliceEnd));
    await mirror.flush();
  }
}

export async function replayPtyCapture({
  bytes,
  sizes = [],
  inferred = false,
  geometrySource = 'recorded',
  scrollback = REPLAY_SCROLLBACK,
} = {}) {
  const capture = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || '');
  const events = normalizePtyGeometryEvents(sizes, capture.length);
  const initial = events[0] ? normalizePtySize(events[0].cols, events[0].rows) : { cols: 80, rows: 24 };
  const mirror = createPtyScreenMirror({
    cols: initial.cols,
    rows: initial.rows,
    scrollback,
    maxScrollback: scrollback,
    debounceMs: 1,
    maxPendingBytes: 256 * 1024,
  });
  try {
    let pos = 0;
    let eventIndex = 0;
    while (eventIndex < events.length && events[eventIndex].offset <= 0) {
      await mirror.resize(events[eventIndex].cols, events[eventIndex].rows);
      eventIndex += 1;
    }
    while (pos < capture.length) {
      const nextEvent = eventIndex < events.length ? events[eventIndex] : null;
      const end = nextEvent ? Math.min(capture.length, nextEvent.offset) : capture.length;
      if (end > pos) {
        await feedRange(mirror, capture, pos, end);
        pos = end;
      }
      if (nextEvent && nextEvent.offset <= pos) {
        await mirror.resize(nextEvent.cols, nextEvent.rows);
        eventIndex += 1;
        continue;
      }
      if (end <= pos) break;
    }
    await mirror.flush();
    const serialized = await mirror.snapshot();
    const text = await mirror.snapshotText();
    const stats = mirror.getStats();
    return {
      serialized,
      text,
      cols: stats.cols,
      rows: stats.rows,
      inferred: inferred === true,
      geometrySource: geometrySource || (inferred ? 'inferred' : 'recorded'),
    };
  } finally {
    try { mirror.dispose(); } catch { /* replay teardown is local */ }
  }
}

export async function replayFinishedPtyCapture(rawPtyPath) {
  const bytes = readFileSync(rawPtyPath);
  const recorded = readPtyGeometryEvents(rawPtyPath);
  if (recorded.length) {
    return replayPtyCapture({
      bytes,
      sizes: recorded,
      inferred: false,
      geometrySource: 'recorded',
    });
  }
  const inferred = inferPtyGeometryFromCapture(bytes);
  return replayPtyCapture({
    bytes,
    sizes: [{ offset: 0, cols: inferred.cols, rows: inferred.rows }],
    inferred: true,
    geometrySource: 'inferred',
  });
}
