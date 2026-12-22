import { readdirSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const projectRoot = process.cwd();
const auditsDir = join(projectRoot, 'context', 'audits');

if (!existsSync(auditsDir)) {
  console.log(`[cleanup-audit-dupes] missing directory: ${auditsDir}`);
  process.exitCode = 0;
  process.exit(0);
}

const files = readdirSync(auditsDir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name);
let deleted = 0;

for (const filename of files) {
  const match = filename.match(/^audit-([^/]+)\.md$/i);
  if (!match) continue;
  const slug = match[1];
  if (/^\d/.test(slug)) continue;
  const numberedExists = files.some(other => new RegExp(`^audit-\\d+-${escapeRegExp(slug)}\\.md$`, 'i').test(other));
  if (!numberedExists) continue;
  const fullPath = join(auditsDir, filename);
  unlinkSync(fullPath);
  deleted += 1;
  console.log(`[cleanup-audit-dupes] deleted ${filename}`);
}

console.log(`[cleanup-audit-dupes] deleted ${deleted} file(s)`);

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
