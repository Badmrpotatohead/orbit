import { appendFileSync, mkdirSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

// Replaces the client's 256KiB volatile reconnect buffer. The journal covers
// gaps larger than the ring; offsets always count UTF-8 bytes, not characters.
export class RunnerOutputRing {
  constructor(path, limitBytes = 256 * 1024) {
    this.path = path;
    this.limitBytes = limitBytes;
    try { this.offset = statSync(path).size; } catch (error) { if (error.code !== 'ENOENT') throw error; this.offset = 0; }
    this.startOffset = this.offset;
    this.chunks = [];
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }
  append(data) {
    const buffer = Buffer.from(data);
    const fromOffset = this.offset;
    appendFileSync(this.path, buffer, { mode: 0o600 });
    this.offset += buffer.length;
    this.chunks.push(buffer);
    while (this.offset - this.startOffset > this.limitBytes && this.chunks.length) {
      const excess = this.offset - this.startOffset - this.limitBytes;
      const first = this.chunks[0];
      if (first.length <= excess) { this.chunks.shift(); this.startOffset += first.length; }
      else { this.chunks[0] = Buffer.from(first.subarray(excess)); this.startOffset += excess; }
    }
    return { fromOffset, toOffset: this.offset, data: buffer.toString('base64') };
  }
  replay(fromOffset, emit) {
    const start = Number(fromOffset);
    if (!Number.isSafeInteger(start) || start < 0 || start > this.offset) throw new Error('runner-offset-invalid');
    const end = this.offset;
    if (start >= this.startOffset) {
      const buffer = Buffer.concat(this.chunks).subarray(start - this.startOffset);
      if (buffer.length) emit({ fromOffset: start, toOffset: end, data: buffer.toString('base64') });
    } else {
      const fd = openSync(this.path, 'r');
      try {
        let cursor = start;
        const buffer = Buffer.alloc(this.limitBytes);
        while (cursor < end) {
          const size = readSync(fd, buffer, 0, Math.min(buffer.length, end - cursor), cursor);
          if (!size) throw new Error('runner-transcript-truncated');
          emit({ fromOffset: cursor, toOffset: cursor + size, data: buffer.subarray(0, size).toString('base64') });
          cursor += size;
        }
      } finally { closeSync(fd); }
    }
    return end;
  }
}
