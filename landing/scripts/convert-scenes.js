import sharp from 'sharp';
import fs from 'fs';
import path from 'path';

const LANDING_DIR = path.resolve('landing');
const SCENES_DIR = path.join(LANDING_DIR, 'public', 'images', 'scenes');

const scenes = [
  'scene-01-couch.png',
  'scene-02-kitchen-table.png',
  'scene-03-monitors.png',
  'scene-04-whiteboards.png'
];

async function convertScenes() {
  console.log('Converting scene images to WebP...');

  for (const scene of scenes) {
    const inputPath = path.join(SCENES_DIR, scene);
    if (!fs.existsSync(inputPath)) {
      console.warn(`File not found: ${inputPath}`);
      continue;
    }

    const outputName = scene.replace(/\.png$/, '.webp');
    const outputPath = path.join(SCENES_DIR, outputName);

    console.log(`Processing ${scene} -> ${outputName}...`);
    
    // Resize to max width 1600px, quality 80
    await sharp(inputPath)
      .resize({ width: 1600, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toFile(outputPath);

    const stats = fs.statSync(outputPath);
    const sizeKB = (stats.size / 1024).toFixed(2);
    console.log(`Saved ${outputName} (${sizeKB} KB)`);

    // Verify under 300KB
    if (stats.size > 300 * 1024) {
      console.warn(`WARNING: ${outputName} is larger than 300KB! Size: ${sizeKB} KB`);
    }

    // Delete the original PNG file
    fs.unlinkSync(inputPath);
    console.log(`Deleted original PNG: ${scene}`);
  }

  console.log('Scene conversion complete.');
}

convertScenes().catch(err => {
  console.error('Error during conversion:', err);
  process.exit(1);
});
