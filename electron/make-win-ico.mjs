// Generates assets/icons/win/icon.ico from trimmed master PNG
// Uses sharp to resize, then packs PNGs into ICO binary format
// Run: node electron/make-win-ico.mjs

import sharp from 'sharp';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(__dirname);

const MASTER = join(repoRoot, 'assets', 'images', 'orbit-icon-master.png');
const OUT_DIR = join(repoRoot, 'assets', 'icons', 'win');
const OUT_ICO = join(OUT_DIR, 'icon.ico');

const SIZES = [16, 32, 48, 64, 128, 256];

async function buildIco() {
  mkdirSync(OUT_DIR, { recursive: true });

  // Resize master to each size, get raw PNG buffers
  const pngBuffers = await Promise.all(
    SIZES.map(size =>
      sharp(MASTER)
        .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .png()
        .toBuffer()
    )
  );

  // ICO format:
  // Header: 6 bytes (reserved=0, type=1, count=N)
  // Directory: N * 16 bytes
  // Image data: concatenated PNG buffers

  const count = SIZES.length;
  const headerSize = 6;
  const dirEntrySize = 16;
  const dirSize = count * dirEntrySize;
  const dataOffset = headerSize + dirSize;

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);     // reserved
  header.writeUInt16LE(1, 2);     // type: 1 = ICO
  header.writeUInt16LE(count, 4); // image count

  const dirEntries = [];
  let currentOffset = dataOffset;
  for (let i = 0; i < count; i++) {
    const size = SIZES[i];
    const buf = pngBuffers[i];
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size === 256 ? 0 : size, 0);  // width (0 = 256)
    entry.writeUInt8(size === 256 ? 0 : size, 1);  // height (0 = 256)
    entry.writeUInt8(0, 2);                          // color count (0 = no palette)
    entry.writeUInt8(0, 3);                          // reserved
    entry.writeUInt16LE(1, 4);                       // planes
    entry.writeUInt16LE(32, 6);                      // bits per pixel
    entry.writeUInt32LE(buf.length, 8);              // size of image data
    entry.writeUInt32LE(currentOffset, 12);          // offset of image data
    dirEntries.push(entry);
    currentOffset += buf.length;
  }

  const ico = Buffer.concat([header, ...dirEntries, ...pngBuffers]);
  writeFileSync(OUT_ICO, ico);

  const stats = ico.length;
  console.log(`Written: ${OUT_ICO}`);
  console.log(`File size: ${stats} bytes (${(stats / 1024).toFixed(1)} KB)`);
  console.log(`Sizes included: ${SIZES.join(', ')}`);
  for (let i = 0; i < SIZES.length; i++) {
    console.log(`  ${SIZES[i]}x${SIZES[i]}: ${pngBuffers[i].length} bytes`);
  }
}

buildIco().catch(err => { console.error(err); process.exit(1); });
