import sharp from 'sharp';
import fs from 'fs';
import path from 'path';

const LANDING_DIR = path.resolve('landing');
const PUBLIC_DIR = path.join(LANDING_DIR, 'public');
const ASSETS_DIR = path.join(PUBLIC_DIR, 'assets');

// Colors from tokens.css
// --ink: #1A1611
// --bg: #F5F0E8
// --border-hi: #C9BB9D
// --amber: #7B4F1E

async function generateOgImage() {
  console.log('Generating og-default.png...');
  const width = 1200;
  const height = 630;

  // Create dark background with a subtle radial gradient/glow using SVG
  const backgroundSvg = `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <radialGradient id="glow" cx="20%" cy="50%" r="60%">
          <stop offset="0%" stop-color="#3A2818" stop-opacity="1" />
          <stop offset="100%" stop-color="#1A1611" stop-opacity="1" />
        </radialGradient>
      </defs>
      <rect width="100%" height="100%" fill="url(#glow)" />
      <!-- Text -->
      <text x="420" y="300" font-family="system-ui, -apple-system, sans-serif" font-size="96" font-weight="700" fill="#F5F0E8">Orbit</text>
      <!-- Keep the tagline at 30px: sharp falls back to a monospace face here, so
           36px ran the line to the right edge and clipped the final period. -->
      <text x="420" y="370" font-family="system-ui, -apple-system, sans-serif" font-size="30" font-weight="500" fill="#C9BB9D">The office your agents go to work at.</text>
    </svg>
  `;

  const backgroundBuffer = Buffer.from(backgroundSvg);

  // Resize the rocket white icon
  const rocketPath = path.join(ASSETS_DIR, 'orbit-rocket-white.png');
  const resizedRocketBuffer = await sharp(rocketPath)
    .resize(200, 200)
    .toBuffer();

  // Composite rocket onto background
  await sharp(backgroundBuffer)
    .composite([
      {
        input: resizedRocketBuffer,
        top: 215,
        left: 160,
      }
    ])
    .png()
    .toFile(path.join(PUBLIC_DIR, 'og-default.png'));

  console.log('Generated og-default.png successfully.');
}

async function generateFavicons() {
  console.log('Generating favicons...');
  const iconSource = path.join(ASSETS_DIR, 'orbit-icon-512.png');

  // Generate 180x180 apple-touch-icon.png
  await sharp(iconSource)
    .resize(180, 180)
    .toFile(path.join(PUBLIC_DIR, 'apple-touch-icon.png'));
  console.log('Generated apple-touch-icon.png');

  // Generate 32x32 favicon.ico (as PNG inside .ico)
  // Standard ICO format header helper for a single PNG image
  const png32 = await sharp(iconSource)
    .resize(32, 32)
    .png()
    .toBuffer();

  // Simple ICO file writer (1 image, PNG format)
  // Header: 2 bytes reserved (0), 2 bytes type (1 for ico), 2 bytes number of images (1)
  // Directory entry: 1 byte width (32), 1 byte height (32), 1 byte color palette (0), 1 byte reserved (0),
  // 2 bytes color planes (1), 2 bytes bits per pixel (32), 4 bytes size of image data, 4 bytes offset of image data (22)
  const icoHeader = Buffer.alloc(22);
  icoHeader.writeUInt16LE(0, 0);     // Reserved
  icoHeader.writeUInt16LE(1, 2);     // Type (1 = ICO)
  icoHeader.writeUInt16LE(1, 4);     // Image count (1)

  icoHeader.writeUInt8(32, 6);       // Width
  icoHeader.writeUInt8(32, 7);       // Height
  icoHeader.writeUInt8(0, 8);        // Color palette
  icoHeader.writeUInt8(0, 9);        // Reserved
  icoHeader.writeUInt16LE(1, 10);    // Color planes
  icoHeader.writeUInt16LE(32, 12);   // Bits per pixel
  icoHeader.writeUInt32LE(png32.length, 14); // Image size
  icoHeader.writeUInt32LE(22, 18);   // Offset of image data

  const icoBuffer = Buffer.concat([icoHeader, png32]);
  fs.writeFileSync(path.join(PUBLIC_DIR, 'favicon.ico'), icoBuffer);
  console.log('Generated favicon.ico');

  // Generate favicon.svg
  // We can convert the PNG to a simplified inline SVG image element so it's a valid SVG favicon
  const pngBase64 = png32.toString('base64');
  const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">
  <image width="32" height="32" href="data:image/png;base64,${pngBase64}"/>
</svg>`;
  fs.writeFileSync(path.join(PUBLIC_DIR, 'favicon.svg'), svgContent);
  console.log('Generated favicon.svg');
}

async function main() {
  try {
    await generateOgImage();
    await generateFavicons();
  } catch (err) {
    console.error('Error generating assets:', err);
    process.exit(1);
  }
}

main();
