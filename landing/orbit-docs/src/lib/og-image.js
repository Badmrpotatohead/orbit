// ============================================================
// Build-time share cards for Glossary terms and Atlas paths
// ============================================================
// Same card as the site-wide og-default.png (dark amber glow, white rocket,
// "Orbit"), with the page's own title. Text is set by sharp from the bundled
// Geist font file, so the build never depends on fonts installed on the host.

import { existsSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const WIDTH = 1200;
const HEIGHT = 630;
const ASSET_DIR = path.resolve(process.cwd(), 'src', 'og');
const FONT_FILE = path.join(ASSET_DIR, 'geist-600.ttf');
const ROCKET_FILE = path.join(ASSET_DIR, 'orbit-rocket-white.png');

for (const file of [FONT_FILE, ROCKET_FILE]) {
  if (!existsSync(file)) throw new Error(`[og-image] missing ${file}; build the docs from landing/orbit-docs.`);
}

const BACKGROUND = Buffer.from(`<svg width="${WIDTH}" height="${HEIGHT}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <radialGradient id="glow" cx="20%" cy="50%" r="60%">
      <stop offset="0%" stop-color="#3A2818"/>
      <stop offset="100%" stop-color="#1A1611"/>
    </radialGradient>
  </defs>
  <rect width="100%" height="100%" fill="url(#glow)"/>
  <rect x="80" y="214" width="64" height="4" rx="2" fill="#C98A2E"/>
</svg>`);

let rocket;

function escapeMarkup(value) {
  return String(value).replace(/[&<>]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]);
}

async function textLayer(text, { size, color, width }) {
  const { data, info } = await sharp({
    text: {
      text: `<span foreground="${color}">${escapeMarkup(text)}</span>`,
      font: `Geist ${size}`,
      fontfile: FONT_FILE,
      rgba: true,
      width,
      wrap: 'word',
      dpi: 72,
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
  return { input: data, height: info.height };
}

/**
 * @param {{ kicker: string, title: string, footer?: string }} card
 * @returns {Promise<Buffer>} a 1200x630 PNG
 */
export async function renderOgImage({ kicker, title, footer = '' }) {
  rocket ??= await sharp(ROCKET_FILE).resize(72, 72).png().toBuffer();
  const titleSize = title.length > 60 ? 54 : title.length > 32 ? 64 : 80;
  const brand = await textLayer('Orbit', { size: 44, color: '#F5F0E8', width: 400 });
  const kickerLayer = await textLayer(kicker, { size: 30, color: '#C9BB9D', width: 1040 });
  const titleLayer = await textLayer(title, { size: titleSize, color: '#F5F0E8', width: 1040 });
  const layers = [
    { input: rocket, top: 80, left: 80 },
    { input: brand.input, top: 116 - Math.round(brand.height / 2), left: 172 },
    { input: kickerLayer.input, top: 244, left: 80 },
    { input: titleLayer.input, top: 300, left: 80 },
  ];
  if (footer) {
    const footerLayer = await textLayer(footer, { size: 26, color: '#C9BB9D', width: 1040 });
    layers.push({ input: footerLayer.input, top: HEIGHT - 80 - footerLayer.height, left: 80 });
  }
  return sharp(BACKGROUND).composite(layers).png({ compressionLevel: 9 }).toBuffer();
}

export function pngResponse(buffer) {
  return new Response(buffer, { headers: { 'Content-Type': 'image/png' } });
}
