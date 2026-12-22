/**
 * A minimal stored (uncompressed) ZIP writer for frozen compute artifacts
 * (prompt #8624). turntable@1 in PNG_ZIP format: Orbit, never Blender, bundles
 * the frames it already accepted and copied during trusted packaging. PNG is
 * already compressed, so entries are stored. Every entry is read from Orbit's
 * own copies; names are plain file names (no folders), so nothing in the zip
 * can point outside the folder it is unpacked into.
 */
import { closeSync, openSync, readSync, writeSync, fstatSync } from 'node:fs';
import { basename } from 'node:path';

const NAME_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_ZIP32 = 0xffffffff - 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer, previous = 0) {
  let crc = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

/**
 * Write `files` ([{path, name}]) into a new zip at `destination` (opened with
 * 'wx', so an existing file is never overwritten). Returns {bytes, entries}.
 */
export function writeStoredZip(destination, files, { now = new Date() } = {}) {
  const { time, day } = dosTime(now);
  const out = openSync(destination, 'wx', 0o600);
  const central = [];
  let offset = 0;
  const write = (buffer) => {
    let written = 0;
    while (written < buffer.length) written += writeSync(out, buffer, written, buffer.length - written);
    offset += buffer.length;
  };
  try {
    for (const file of files) {
      const name = file.name || basename(file.path);
      if (!NAME_RX.test(name)) throw new Error(`refusing zip entry name ${name}`);
      const fd = openSync(file.path, 'r');
      let data;
      try {
        const size = fstatSync(fd).size;
        if (size > MAX_ZIP32) throw new Error('zip entry too large');
        data = Buffer.allocUnsafe(size);
        let read = 0;
        while (read < size) {
          const n = readSync(fd, data, read, size - read, read);
          if (n === 0) throw new Error('file shrank while zipping');
          read += n;
        }
      } finally {
        closeSync(fd);
      }
      const nameBytes = Buffer.from(name, 'utf8');
      const crc = crc32(data);
      if (offset + data.length + 30 + nameBytes.length > MAX_ZIP32) throw new Error('zip too large');
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6); // UTF-8 names
      local.writeUInt16LE(0, 8); // stored
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(day, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      local.writeUInt16LE(0, 28);
      const headerOffset = offset;
      write(local);
      write(nameBytes);
      write(data);
      central.push({ nameBytes, crc, size: data.length, headerOffset });
    }
    const start = offset;
    for (const entry of central) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(0x0800, 8);
      header.writeUInt16LE(0, 10);
      header.writeUInt16LE(time, 12);
      header.writeUInt16LE(day, 14);
      header.writeUInt32LE(entry.crc, 16);
      header.writeUInt32LE(entry.size, 20);
      header.writeUInt32LE(entry.size, 24);
      header.writeUInt16LE(entry.nameBytes.length, 28);
      header.writeUInt32LE(0, 38); // external attributes
      header.writeUInt32LE(entry.headerOffset, 42);
      write(header);
      write(entry.nameBytes);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(offset - start, 12);
    end.writeUInt32LE(start, 16);
    write(end);
  } finally {
    closeSync(out);
  }
  return { bytes: offset, entries: central.length };
}
