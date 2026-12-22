// Generates electron/icon.png — run: node electron/make-icon.mjs
// Used by electron-builder at build time. No external dependencies.
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync, readdirSync, copyFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from '../src/managed-child-process.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export function generateOrbitIcon(W = 256, H = 256) {
  // CRC32 for PNG chunk integrity
  function crc32(buf) {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) c = c & 1 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c;
    }
    let crc = 0xFFFFFFFF;
    for (const b of buf) crc = table[(crc ^ b) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function pngChunk(type, data) {
    const t = Buffer.from(type, 'ascii');
    const d = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(d.length);
    const td = Buffer.concat([t, d]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(td));
    return Buffer.concat([lenBuf, td, crcBuf]);
  }

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA

  const raw = Buffer.alloc(H * (1 + W * 4));
  const cx = W / 2;
  const cy = H / 2;
  const outerR = W * 0.46;  // teal circle
  const innerR = W * 0.12;  // white center dot

  for (let y = 0; y < H; y++) {
    raw[y * (1 + W * 4)] = 0; // filter: None
    for (let x = 0; x < W; x++) {
      const dx = x - cx + 0.5;
      const dy = y - cy + 0.5;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const pos = y * (1 + W * 4) + 1 + x * 4;

      if (dist < innerR) {
        // White center dot
        raw[pos] = 0xFF; raw[pos + 1] = 0xFF; raw[pos + 2] = 0xFF; raw[pos + 3] = 0xFF;
      } else if (dist < outerR) {
        // Teal fill: #53d7ef
        raw[pos] = 0x53; raw[pos + 1] = 0xd7; raw[pos + 2] = 0xef; raw[pos + 3] = 0xFF;
      } else {
        // Transparent background
        raw[pos] = 0x13; raw[pos + 1] = 0x13; raw[pos + 2] = 0x18; raw[pos + 3] = 0x00;
      }
    }
  }

  const idat = deflateSync(raw);

  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// When run directly, write icon.png
const buf = generateOrbitIcon(256, 256);
writeFileSync(join(__dirname, 'icon.png'), buf);
console.log('electron/icon.png generated (256x256)');

// On macOS: generate assets/icons/mac/icon.icns from the existing PNG iconset
if (process.platform === 'darwin') {
  const repoRoot = dirname(__dirname);
  const macIconDir = join(repoRoot, 'assets', 'icons', 'mac');
  const iconsetDir = join(repoRoot, 'assets', 'icons', 'mac.iconset');
  const icnsOut = join(macIconDir, 'icon.icns');

  if (existsSync(macIconDir)) {
    mkdirSync(iconsetDir, { recursive: true });
    const pngs = readdirSync(macIconDir).filter(f => f.endsWith('.png'));
    for (const png of pngs) {
      copyFileSync(join(macIconDir, png), join(iconsetDir, png));
    }
    execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsOut], { stdio: 'inherit' });
    rmSync(iconsetDir, { recursive: true });
    console.log('assets/icons/mac/icon.icns generated');
  } else {
    console.warn('WARNING: assets/icons/mac/ not found — icon.icns not generated');
  }
}
