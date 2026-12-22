import { open, realpath, readdir } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeReferenceProjectSlug, referenceRegistryPatternForSlug, resolveReferenceDeltaPath,
  stripForeignGitImportReferenceBlocks } from '../reference-delta.js';

// #8148: fixed read authority and bounded context for private meeting lookups.
const MAX_FILE_BYTES = 256 * 1024;
const MAX_EXCERPT_CHARS = 2600;
const MAX_TOTAL_CHARS = 8000;
function inside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
function excerptFor(text, query, limit) {
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])].slice(0, 32);
  const sections = text.split(/\n(?=#{1,3}\s)/).filter(section => section.trim());
  const ranked = sections.map((text, index) => ({ text, index,
    score: terms.reduce((score, term) => score + (text.toLowerCase().includes(term) ? 1 : 0), 0) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  return ranked.map(section => section.text.trim()).join('\n\n').slice(0, limit);
}

export function createMeetingProjectKnowledgeReader({ getConfig }) {
  return async function readProjectKnowledge({ project, query = '', signal } = {}) {
    const unavailable = () => ({ status: 'unavailable', sources: [] });
    try {
      if (signal?.aborted || typeof project !== 'string' || typeof query !== 'string' || query.length > 1000) return unavailable();
      const slug = normalizeReferenceProjectSlug(project);
      const projects = getConfig()?.projects || {};
      if (slug !== project || !Object.hasOwn(projects, slug)) return unavailable();
      const configured = projects[slug];
      if (!configured || typeof configured.path !== 'string' || !configured.path.trim()) return unavailable();
      const root = resolve(configured.path);
      const contextDir = typeof configured.context_dir === 'string' && configured.context_dir.trim()
        ? configured.context_dir.trim() : 'context';
      if (isAbsolute(contextDir)) return unavailable();
      const context = resolve(root, contextDir);
      if (!inside(root, context) || context === root) return unavailable();
      const realRoot = await realpath(root);
      const realContext = await realpath(context);
      if (!inside(realRoot, realContext)) return unavailable();
      const core = join(context, 'core');
      const candidates = [];
      try {
        if (!inside(realRoot, await realpath(core))) return unavailable();
        const pattern = referenceRegistryPatternForSlug(slug);
        const entries = await readdir(core, { withFileTypes: true });
        const latest = entries.map(entry => ({ entry, match: entry.name.match(pattern) }))
          .filter(item => item.match && (item.entry.isFile() || item.entry.isSymbolicLink()))
          .sort((a, b) => Number(b.match[1]) - Number(a.match[1]))[0];
        if (latest) candidates.push(join(core, latest.entry.name));
      } catch (error) { if (error.code !== 'ENOENT') return unavailable(); }
      candidates.push(resolve(root, resolveReferenceDeltaPath(slug, contextDir)), join(context, 'meeting-brief.md'));
      const sources = [];
      let total = 0;
      for (const candidate of candidates) {
        if (signal?.aborted) return unavailable();
        let handle;
        try {
          if (!inside(root, candidate) || !inside(realRoot, await realpath(candidate))) return unavailable();
          handle = await open(candidate, 'r');
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
          // A fixed buffer also bounds reads when a file grows after stat().
          const bytes = Buffer.alloc(MAX_FILE_BYTES + 1);
          const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
          if (bytesRead > MAX_FILE_BYTES || signal?.aborted) return unavailable();
          const text = stripForeignGitImportReferenceBlocks(bytes.subarray(0, bytesRead).toString('utf8')).trim();
          const excerpt = excerptFor(text, query, Math.min(MAX_EXCERPT_CHARS, MAX_TOTAL_CHARS - total));
          if (!excerpt) continue;
          const path = relative(root, candidate).replace(/\\/g, '/');
          const id = 'project-' + createHash('sha256').update(slug + '\0' + path + '\0' + text).digest('hex').slice(0, 24);
          sources.push({ id, path, excerpt });
          total += excerpt.length;
          if (sources.length >= 4 || total >= MAX_TOTAL_CHARS) break;
        } catch (error) { if (error.code !== 'ENOENT') return unavailable(); }
        finally { await handle?.close(); }
      }
      return { status: sources.length ? 'ok' : 'empty', sources };
    } catch { return unavailable(); }
  };
}
