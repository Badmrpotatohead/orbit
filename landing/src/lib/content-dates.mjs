import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, isAbsolute, relative } from 'node:path';
import { createHash } from 'node:crypto';
// import.meta.url is rewritten to a dist/chunks URL by Astro. Find the source
// project from the build cwd instead, so dates are identical before/after bundling.
const root = [resolve(process.cwd()), resolve(process.cwd(), 'landing'), resolve(process.cwd(), '..')]
  .find((candidate) => existsSync(resolve(candidate, 'orbit-docs/astro.config.mjs')) && existsSync(resolve(candidate, 'src/pages/index.astro')))
  ?? process.cwd();
const cache = new Map();
const revisionFile = resolve(root, 'src/content/content-revisions.json');
const revisions = existsSync(revisionFile) ? JSON.parse(readFileSync(revisionFile, 'utf8')) : {};
const git = (args) => {
  try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return ''; }
};
const shallowFile = git(['rev-parse', '--git-path', 'shallow']);
const shallow = new Set(shallowFile && existsSync(resolve(root, shallowFile)) ? readFileSync(resolve(root, shallowFile), 'utf8').trim().split(/\s+/) : []);

/** Omit unknown dates: a shallow boundary is not a page's publication date. */
export function contentDates(source) {
  const file = isAbsolute(source) ? source : resolve(root, source);
  if (cache.has(file)) return cache.get(file);
  if (!existsSync(file)) return {};
  const saved = revisions[relative(root, file).replaceAll('\\', '/')];
  if (saved?.sha256 === createHash('sha256').update(readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).digest('hex')) {
    const known = { published: saved.published, updated: saved.updated };
    cache.set(file, known);
    return known;
  }
  const date = (args) => {
    const [sha, value] = git(['log', ...args, '--format=%H|%aI', '--', file]).split('\n')[0].split('|');
    return sha && value && !shallow.has(sha) ? value.slice(0, 10) : undefined;
  };
  const result = { published: date(['--follow', '--diff-filter=A', '-1']) ?? saved?.published, updated: date(['-1']) ?? saved?.updated };
  cache.set(file, result);
  return result;
}

export function docsDateSource(source, pathname) {
  const file = resolve(source);
  if (existsSync(file)) return file;
  const data = pathname.includes('/glossary') ? 'public-glossary.json' : pathname.includes('/atlas') ? 'public-atlas-paths.json' : null;
  return data ? resolve(root, 'orbit-docs/src/data', data) : file;
}
