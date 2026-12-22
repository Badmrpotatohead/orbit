import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

export const PTY_GEOMETRY_MAX_COLS = 400;
export const PTY_GEOMETRY_MAX_ROWS = 120;
export const PTY_GEOMETRY_DEFAULT_COLS = 80;
export const PTY_GEOMETRY_DEFAULT_ROWS = 24;

const ALT_ENTER = [
  Buffer.from('\x1b[?1049h'),
  Buffer.from('\x1b[?1047h'),
  Buffer.from('\x1b[?47h'),
];
const ALT_LEAVE = [
  Buffer.from('\x1b[?1049l'),
  Buffer.from('\x1b[?1047l'),
  Buffer.from('\x1b[?47l'),
];
const SYNC_BEGIN = Buffer.from('\x1b[?2026h');
const SYNC_END = Buffer.from('\x1b[?2026l');

export function ptyGeometrySidecarPath(rawPtyPath) {
  return `${String(rawPtyPath || '')}.geometry.json`;
}

export function normalizePtySize(cols, rows) {
  const nextCols = Math.max(1, Math.min(PTY_GEOMETRY_MAX_COLS, Math.floor(Number(cols) || 0)));
  const nextRows = Math.max(1, Math.min(PTY_GEOMETRY_MAX_ROWS, Math.floor(Number(rows) || 0)));
  if (!Number.isInteger(nextCols) || !Number.isInteger(nextRows) || nextCols <= 0 || nextRows <= 0) {
    return { cols: PTY_GEOMETRY_DEFAULT_COLS, rows: PTY_GEOMETRY_DEFAULT_ROWS };
  }
  return { cols: nextCols, rows: nextRows };
}

export function normalizePtyGeometryEvents(events, byteLength = Number.MAX_SAFE_INTEGER) {
  const bound = Number.isSafeInteger(byteLength) && byteLength >= 0 ? byteLength : Number.MAX_SAFE_INTEGER;
  const sizes = [];
  for (const event of Array.isArray(events) ? events : []) {
    const offset = Math.max(0, Math.floor(Number(event?.offset) || 0));
    if (offset > bound) continue;
    const size = normalizePtySize(event?.cols, event?.rows);
    const last = sizes[sizes.length - 1];
    if (last && last.cols === size.cols && last.rows === size.rows) continue;
    sizes.push({ offset, cols: size.cols, rows: size.rows });
  }
  sizes.sort((a, b) => a.offset - b.offset);
  return sizes;
}

export function readPtyGeometryEvents(rawPtyPath) {
  const sidecarPath = ptyGeometrySidecarPath(rawPtyPath);
  try {
    const parsed = JSON.parse(readFileSync(sidecarPath, 'utf8'));
    return normalizePtyGeometryEvents(parsed?.sizes || parsed?.events || parsed);
  } catch {
    return [];
  }
}

export function writePtyGeometryEvents(rawPtyPath, events) {
  const sidecarPath = ptyGeometrySidecarPath(rawPtyPath);
  const sizes = normalizePtyGeometryEvents(events);
  const dir = dirname(sidecarPath);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(sidecarPath, `${JSON.stringify({ version: 1, sizes }, null, 2)}\n`, 'utf8');
  return sizes;
}

export function appendPtyGeometryEvent(rawPtyPath, { offset, cols, rows } = {}) {
  const existing = readPtyGeometryEvents(rawPtyPath);
  const next = normalizePtyGeometryEvents([...existing, { offset, cols, rows }]);
  if (next.length === existing.length
    && next.every((event, index) => event.offset === existing[index].offset
      && event.cols === existing[index].cols
      && event.rows === existing[index].rows)) {
    return existing;
  }
  return writePtyGeometryEvents(rawPtyPath, next);
}

function lastIndexOfAny(buffer, sequences) {
  let found = -1;
  for (const sequence of sequences) {
    const index = buffer.lastIndexOf(sequence);
    if (index > found) found = index;
  }
  return found;
}

function indexOfAnyFrom(buffer, sequences, start) {
  let found = -1;
  for (const sequence of sequences) {
    const index = buffer.indexOf(sequence, start);
    if (index >= 0 && (found < 0 || index < found)) found = index;
  }
  return found;
}

export function alternateScreenSlice(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  const enterAt = lastIndexOfAny(bytes, ALT_ENTER);
  const altStart = enterAt < 0 ? 0 : enterAt;
  const leaveAt = indexOfAnyFrom(bytes, ALT_LEAVE, altStart + 1);
  const altEnd = leaveAt >= 0 ? leaveAt : bytes.length;
  return bytes.subarray(altStart, altEnd);
}

export function finalAlternateScreenSlice(buffer) {
  const altSlice = alternateScreenSlice(buffer);
  const syncAt = altSlice.lastIndexOf(SYNC_BEGIN);
  if (syncAt >= 0) {
    const syncEndAt = altSlice.indexOf(SYNC_END, syncAt + SYNC_BEGIN.length);
    const frameEnd = syncEndAt >= 0 ? syncEndAt : altSlice.length;
    return altSlice.subarray(syncAt, frameEnd);
  }
  return altSlice;
}

function takeCsiNumber(buffer, index) {
  let value = 0;
  let digits = 0;
  let cursor = index;
  while (cursor < buffer.length && buffer[cursor] >= 0x30 && buffer[cursor] <= 0x39) {
    value = (value * 10) + (buffer[cursor] - 0x30);
    digits += 1;
    cursor += 1;
  }
  return { value: digits ? value : 1, next: cursor, digits };
}

function measureCupAddresses(slice) {
  let maxRow = 1;
  let maxCol = 1;
  for (let index = 0; index < slice.length - 2; index += 1) {
    if (slice[index] !== 0x1b || slice[index + 1] !== 0x5b) continue;
    let cursor = index + 2;
    if (slice[cursor] === 0x38) {
      const afterEight = cursor + 1;
      if (slice[afterEight] === 0x3b) {
        const rows = takeCsiNumber(slice, afterEight + 1);
        if (slice[rows.next] === 0x3b) {
          const cols = takeCsiNumber(slice, rows.next + 1);
          if (slice[cols.next] === 0x74) {
            if (rows.value > maxRow) maxRow = rows.value;
            if (cols.value > maxCol) maxCol = cols.value;
            index = cols.next;
            continue;
          }
        }
      }
    }
    const first = takeCsiNumber(slice, cursor);
    cursor = first.next;
    if (slice[cursor] === 0x3b) {
      const second = takeCsiNumber(slice, cursor + 1);
      cursor = second.next;
      if (slice[cursor] === 0x48 || slice[cursor] === 0x66) {
        if (first.value > maxRow) maxRow = first.value;
        if (second.value > maxCol) maxCol = second.value;
        index = cursor;
      }
      continue;
    }
    if (slice[cursor] === 0x48 || slice[cursor] === 0x66) {
      if (first.value > maxRow) maxRow = first.value;
      index = cursor;
    }
  }
  return { cols: maxCol, rows: maxRow };
}

export function inferPtyGeometryFromCapture(buffer) {
  const lastFrame = finalAlternateScreenSlice(buffer);
  const fromFrame = measureCupAddresses(lastFrame);
  if (fromFrame.cols >= 40 && fromFrame.rows >= 10) {
    return normalizePtySize(fromFrame.cols, fromFrame.rows);
  }
  const fromAlt = measureCupAddresses(alternateScreenSlice(buffer));
  return normalizePtySize(fromAlt.cols, fromAlt.rows);
}
