// Pin the same Windows x64 executable used by the private checkout.
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, link, unlink } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const version = '2026.3.0';
const sha256 = '59b12880b24af581cf5b1013db601c7d843b9b097e9c78aa5957c7f39f741885';
const url = 'https://github.com/cloudflare/cloudflared/releases/download/' + version + '/cloudflared-windows-amd64.exe';
const binary = fileURLToPath(new URL('../cloudflared.exe', import.meta.url));

function verify(bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error('cloudflared ' + version + ' SHA-256 mismatch');
  }
}
export async function ensureCloudflared() {
  try {
    verify(await readFile(binary));
    return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error('cloudflared download failed: HTTP ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  verify(bytes);
  const temp = binary + '.' + randomUUID() + '.tmp';
  await writeFile(temp, bytes, { flag: 'wx' });
  try {
    // Publish complete, verified bytes without replacing a concurrent writer.
    await link(temp, binary);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    verify(await readFile(binary));
  } finally {
    await unlink(temp);
  }
  console.log('Verified cloudflared ' + version + ' SHA-256 ' + sha256);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await ensureCloudflared();
