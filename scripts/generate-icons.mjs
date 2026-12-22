/**
 * Generates all required app icon sizes from the master 1024x1024 PNG.
 * Run: node scripts/generate-icons.mjs
 */
import sharp from 'sharp';
import { writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const SOURCE = join(ROOT, 'assets', 'images', 'Untitled design__16_.png');
const MASTER = join(ROOT, 'assets', 'images', 'orbit-icon-master.png');

// ── Remove white background via flood-fill, then square up ───────────────────
console.log('Removing white background from source PNG...');

const { data: srcData, info: srcInfo } = await sharp(SOURCE)
  .ensureAlpha()
  .raw()
  .toBuffer({ resolveWithObject: true });

const { width: W, height: H } = srcInfo;
const pixels = new Uint8Array(srcData.buffer);

// Flood-fill BFS from all 4 edges to identify background pixels (near-white or transparent)
const WHITE_DIST = 50; // max Euclidean distance from pure white to count as background
const visited = new Uint8Array(W * H);
const queue = [];

function isBackground(idx4) {
  const a = pixels[idx4 + 3];
  if (a < 128) return true; // already transparent
  const dr = 255 - pixels[idx4], dg = 255 - pixels[idx4 + 1], db = 255 - pixels[idx4 + 2];
  return Math.sqrt(dr * dr + dg * dg + db * db) <= WHITE_DIST;
}

function seed(row, col) {
  const idx = row * W + col;
  if (!visited[idx] && isBackground(idx * 4)) {
    visited[idx] = 1;
    queue.push(idx);
  }
}

for (let c = 0; c < W; c++) { seed(0, c); seed(H - 1, c); }
for (let r = 0; r < H; r++) { seed(r, 0); seed(r, W - 1); }

const DIRS = [-W, W, -1, 1];
while (queue.length > 0) {
  const idx = queue.shift();
  const row = Math.floor(idx / W);
  const col = idx % W;
  for (const d of DIRS) {
    const n = idx + d;
    if (n < 0 || n >= W * H) continue;
    const nr = Math.floor(n / W), nc = n % W;
    if (Math.abs(nc - col) > 1) continue; // prevent wrap-around on row boundary
    if (!visited[n] && isBackground(n * 4)) {
      visited[n] = 1;
      queue.push(n);
    }
  }
}

// Zero out alpha for all background pixels
for (let i = 0; i < W * H; i++) {
  if (visited[i]) pixels[i * 4 + 3] = 0;
}

// Convert back to PNG, trim remaining transparent border, and square up
const removedBuf = await sharp(Buffer.from(pixels), {
  raw: { width: W, height: H, channels: 4 }
}).trim({ threshold: 1 }).png().toBuffer();

const trimMeta = await sharp(removedBuf).metadata();
const squareSize = Math.max(trimMeta.width, trimMeta.height);
const left = Math.floor((squareSize - trimMeta.width) / 2);
const top  = Math.floor((squareSize - trimMeta.height) / 2);

await sharp(removedBuf)
  .extend({ top, bottom: squareSize - trimMeta.height - top, left, right: squareSize - trimMeta.width - left, background: { r: 0, g: 0, b: 0, alpha: 0 } })
  .png()
  .toFile(MASTER);

const trimmedMeta = await sharp(MASTER).metadata();
console.log(`  ✓ orbit-icon-master.png saved (${trimmedMeta.width}x${trimmedMeta.height})`);


const MAC_DIR  = join(ROOT, 'assets', 'icons', 'mac');
const WIN_DIR  = join(ROOT, 'assets', 'icons', 'win');
const PNG_DIR  = join(ROOT, 'assets', 'icons', 'png');

mkdirSync(MAC_DIR, { recursive: true });
mkdirSync(WIN_DIR, { recursive: true });
mkdirSync(PNG_DIR, { recursive: true });

// ── Mac PNGs ──────────────────────────────────────────────────────────────────
const macSizes = [
  { file: 'icon_16x16.png',        size: 16   },
  { file: 'icon_16x16@2x.png',     size: 32   },
  { file: 'icon_32x32.png',        size: 32   },
  { file: 'icon_32x32@2x.png',     size: 64   },
  { file: 'icon_128x128.png',      size: 128  },
  { file: 'icon_128x128@2x.png',   size: 256  },
  { file: 'icon_256x256.png',      size: 256  },
  { file: 'icon_256x256@2x.png',   size: 512  },
  { file: 'icon_512x512.png',      size: 512  },
  { file: 'icon_512x512@2x.png',   size: 1024 },
];

console.log('Generating Mac PNGs...');
for (const { file, size } of macSizes) {
  const out = join(MAC_DIR, file);
  await sharp(MASTER).resize(size, size).png().toFile(out);
  console.log(`  ✓ ${file} (${size}x${size})`);
}

// ── Windows ICO ───────────────────────────────────────────────────────────────
// Modern ICO: embed PNG data directly (Vista+ supports PNG-in-ICO).
const icoSizes = [16, 32, 48, 64, 128, 256];
console.log('\nGenerating Windows ICO...');

const pngBuffers = await Promise.all(
  icoSizes.map(s => sharp(MASTER).resize(s, s).png().toBuffer())
);

function buildIco(pngBufs) {
  const count = pngBufs.length;
  const headerSize  = 6;
  const entrySize   = 16;
  const dirSize     = headerSize + count * entrySize;

  // Calculate offsets
  const offsets = [];
  let offset = dirSize;
  for (const buf of pngBufs) {
    offsets.push(offset);
    offset += buf.length;
  }

  const totalSize = offset;
  const out = Buffer.alloc(totalSize);

  // ICONDIR header
  out.writeUInt16LE(0, 0); // reserved
  out.writeUInt16LE(1, 2); // type: 1 = icon
  out.writeUInt16LE(count, 4);

  // ICONDIRENTRY for each image
  for (let i = 0; i < count; i++) {
    const base   = headerSize + i * entrySize;
    const size   = icoSizes[i];
    const width  = size === 256 ? 0 : size; // 0 = 256 in ICO spec
    const height = size === 256 ? 0 : size;
    out.writeUInt8(width,  base);
    out.writeUInt8(height, base + 1);
    out.writeUInt8(0,      base + 2); // color count (0 = no palette)
    out.writeUInt8(0,      base + 3); // reserved
    out.writeUInt16LE(1,   base + 4); // planes
    out.writeUInt16LE(32,  base + 6); // bit count
    out.writeUInt32LE(pngBufs[i].length, base + 8);
    out.writeUInt32LE(offsets[i],        base + 12);
  }

  // Image data
  for (let i = 0; i < count; i++) {
    pngBufs[i].copy(out, offsets[i]);
  }

  return out;
}

const icoBuffer = buildIco(pngBuffers);
writeFileSync(join(WIN_DIR, 'icon.ico'), icoBuffer);
console.log(`  ✓ icon.ico (${icoSizes.join(', ')}px)`);

// ── Linux PNG ─────────────────────────────────────────────────────────────────
console.log('\nGenerating Linux PNG...');
await sharp(MASTER).resize(512, 512).png().toFile(join(PNG_DIR, '512x512.png'));
console.log('  ✓ 512x512.png');

console.log('\nAll icons generated successfully.');
console.log(`  Mac:   ${MAC_DIR}`);
console.log(`  Win:   ${WIN_DIR}`);
console.log(`  Linux: ${PNG_DIR}`);
