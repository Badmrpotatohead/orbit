import { isQaIgnored, loadQaIgnore, printResult, readSources } from './qa-utils.mjs';

const CHECK_NAMES = ['qa-duplicate-ids', 'duplicate-ids', 'duplicate'];
const started = Date.now();
const sources = readSources(process.cwd(), { runtimeOnly: true });
const ignore = loadQaIgnore();
const htmlSources = sources.filter(record => !record.inline && /\.html?$/i.test(record.rel));
const duplicates = [];

for (const record of htmlSources) {
  const ids = new Map();
  const html = record.source.replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<style\b[\s\S]*?<\/style>/gi, '');
  for (const match of html.matchAll(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi)) {
    const id = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!id) continue;
    ids.set(id, (ids.get(id) ?? 0) + 1);
  }
  for (const [id, count] of ids.entries()) {
    if (count <= 1) continue;
    if (isQaIgnored(ignore, CHECK_NAMES, id, record.rel, `${record.rel}:${id}`)) continue;
    duplicates.push({ file: record.rel, id, count });
  }
}

duplicates.sort((a, b) => a.file.localeCompare(b.file) || a.id.localeCompare(b.id));

const failed = duplicates.map(item => ({
  file: item.file,
  id: item.id,
  count: item.count,
}));

printResult(failed.length === 0, failed, {
  script: 'qa-duplicate-ids',
  filesScanned: htmlSources.length,
  duplicates,
  duration_ms: Date.now() - started,
});
