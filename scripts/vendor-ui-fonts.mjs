// Maintenance only: download the complete Google Fonts responses used by Orbit.
// Runtime never calls this script. Commit the generated CSS, binaries and licenses.
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const directory = new URL('../vendor/fonts/', import.meta.url);
const requests = [
  ['plus-jakarta-sans', 'Plus+Jakarta+Sans:ital,wght@0,300;0,400;0,500;0,600;0,700;0,800;1,300;1,400;1,500;1,600;1,700;1,800', 'swap'],
  ['material-symbols-outlined', 'Material+Symbols+Outlined:wght,FILL@100..700,0..1', 'block'],
  ['geist', 'Geist:wght@400;500;600;700', 'swap'],
  ['geist-mono', 'Geist+Mono:wght@400;500', 'swap'],
  ['material-symbols-rounded', 'Material+Symbols+Rounded:opsz,wght,FILL,GRAD@20..48,100..700,0..1,-50..200', 'block'],
  ['inter', 'Inter:wght@400;500;600;700', 'swap'],
  ['jetbrains-mono', 'JetBrains+Mono:wght@300;400;500;600', 'swap'],
];
const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' };
async function download(url) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`${response.status}: ${url}`);
  return Buffer.from(await response.arrayBuffer());
}
await mkdir(directory, { recursive: true });
await mkdir(new URL('licenses/', directory), { recursive: true });
const manifest = { description: 'Full CSS API responses; no text or icon_names subsets. URLs are provenance, not runtime dependencies.', fonts: [], licenses: [] };
const styles = ['/* Vendored by scripts/vendor-ui-fonts.mjs. See sources.json and licenses/. */'];
for (const [slug, family, display] of requests) {
  const stylesheet = `https://fonts.googleapis.com/css2?family=${family}&display=${display}`;
  let css = (await download(stylesheet)).toString('utf8');
  const files = [];
  for (const url of new Set([...css.matchAll(/url\((https:[^)]+)\)/g)].map(match => match[1]))) {
    const bytes = await download(url);
    if (bytes.toString('ascii', 0, 4) !== 'wOF2') throw new Error(`Expected WOFF2: ${url}`);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const file = `${slug}-${sha256.slice(0, 16)}.woff2`;
    await writeFile(new URL(file, directory), bytes);
    css = css.replaceAll(url, `./${file}`);
    files.push({ file, url, sha256, bytes: bytes.length });
  }
  styles.push(css);
  manifest.fonts.push({ family: slug, stylesheet, files });
  console.log(`${slug}: ${files.length} WOFF2 assets`);
}
for (const family of ['plusjakartasans', 'geist', 'geistmono', 'inter', 'jetbrainsmono']) {
  const url = `https://raw.githubusercontent.com/google/fonts/main/ofl/${family}/OFL.txt`;
  const file = `licenses/${family}-OFL.txt`;
  await writeFile(new URL(file, directory), await download(url));
  manifest.licenses.push({ file, url });
}
const iconLicense = 'https://raw.githubusercontent.com/google/material-design-icons/master/LICENSE';
await writeFile(new URL('licenses/material-symbols-APACHE.txt', directory), await download(iconLicense));
manifest.licenses.push({ file: 'licenses/material-symbols-APACHE.txt', url: iconLicense });
await writeFile(new URL('fonts.css', directory), styles.join('\n\n'));
await writeFile(new URL('sources.json', directory), JSON.stringify(manifest, null, 2) + '\n');
