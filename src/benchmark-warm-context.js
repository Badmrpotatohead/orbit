// Warm-context preloading for API-mode benchmarks.
//
// "Cold" runs start from an empty context. A warm run starts from real context
// already loaded — here, the project's own tracked source files, read as they
// would be early in a working session — so a model is measured under the load
// it actually works under. Nothing is filler and nothing is invented.
//
// Honesty rules:
//   • The preload is built ONCE per job and reused verbatim by every run, so
//     the fan-out shares one identical prefix (providers that cache repeated
//     prefixes read it at their cached rate; others bill full input price).
//   • The budget is a target, not a label: a repo that cannot supply at least
//     WARM_CONTEXT_MIN_FILL of it fails the job up front rather than running a
//     "500k" benchmark on 40k of context.
//   • Token counts are estimates (chars / 4, the same approximation the cost
//     projection uses) and are reported as estimates.

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import { runGitInWorker } from './git-executor.js';
import { WARM_CONTEXT_LEVELS, isWarmContextLoad } from './benchmark-schema.js';

export { WARM_CONTEXT_LEVELS, isWarmContextLoad };
export const WARM_CONTEXT_MIN_FILL = 0.9;
export const WARM_CONTEXT_CHARS_PER_TOKEN = 4;
const MAX_FILE_BYTES = 256 * 1024;

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.py', '.rb', '.go', '.rs', '.java',
  '.kt', '.kts', '.swift', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.php', '.sh', '.ps1', '.sql',
  '.html', '.css', '.scss', '.vue', '.svelte', '.md', '.json', '.yaml', '.yml', '.toml', '.gd', '.lua',
]);
const SKIPPED_NAMES = new Set([
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'poetry.lock', 'composer.lock', 'Gemfile.lock',
]);
const SKIPPED_SEGMENTS = ['node_modules/', 'dist/', 'build/', 'vendor/', '.min.', 'generated'];

export function estimateTokens(text) {
  return Math.ceil(String(text || '').length / WARM_CONTEXT_CHARS_PER_TOKEN);
}

function eligible(path) {
  const normalized = path.replace(/\\/g, '/');
  const name = posix.basename(normalized);
  if (SKIPPED_NAMES.has(name)) return false;
  if (SKIPPED_SEGMENTS.some((segment) => normalized.includes(segment))) return false;
  return TEXT_EXTENSIONS.has(extname(name).toLowerCase());
}

/**
 * Deterministic read order: files the task names, then their directory
 * neighbours, then everything else by path. Same repo + task = same preload.
 */
export function orderPreloadFiles(files, taskFiles = []) {
  const named = new Set(taskFiles.map((file) => String(file).replace(/\\/g, '/')));
  const namedDirs = new Set([...named].map((file) => posix.dirname(file)));
  const rank = (file) => (named.has(file) ? 0 : namedDirs.has(posix.dirname(file)) ? 1 : 2);
  return files
    .map((file) => file.replace(/\\/g, '/'))
    .filter(eligible)
    // Codepoint order, not localeCompare: the preload (and its cache prefix)
    // must be byte-identical on every machine.
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

async function listTrackedFiles(projectRoot) {
  const result = await runGitInWorker(projectRoot, ['ls-files', '-z'], { label: 'benchmark-warm-context', timeout: 30_000 });
  if (result?.status !== 0) throw new Error('warm context: could not list the project\'s tracked files');
  return String(result.stdout || '').split('\0').filter(Boolean);
}

function readTextFile(projectRoot, file) {
  const full = join(projectRoot, file);
  const stats = statSync(full);
  if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return null;
  const buffer = readFileSync(full);
  if (buffer.includes(0)) return null; // binary despite its extension
  return buffer.toString('utf8');
}

/**
 * Build the job's preload. Returns
 *   { contextLoad, targetTokens, estimatedTokens, fileCount, digest, text }
 * or throws when the repo cannot honestly fill the requested load.
 */
export async function buildWarmContext({
  projectRoot,
  contextLoad,
  taskFiles = [],
  listFiles = listTrackedFiles,
  readFile = readTextFile,
} = {}) {
  const level = String(contextLoad || '').trim().toLowerCase();
  const targetTokens = WARM_CONTEXT_LEVELS[level];
  if (!targetTokens) throw new TypeError(`warm context: unknown context load '${contextLoad}'`);
  if (!projectRoot) throw new TypeError('warm context: projectRoot is required');

  const header = 'Session context: the files below were read from this repository earlier in this working '
    + 'session. They are background, not the task. The task follows after them.\n\n';
  const budgetChars = targetTokens * WARM_CONTEXT_CHARS_PER_TOKEN;
  const parts = [header];
  let used = header.length;
  let fileCount = 0;
  for (const file of orderPreloadFiles(await listFiles(projectRoot), taskFiles)) {
    if (used >= budgetChars) break;
    let content;
    try { content = readFile(projectRoot, file); } catch { content = null; }
    if (!content || !content.trim()) continue;
    const block = `===== ${file} =====\n${content.endsWith('\n') ? content : content + '\n'}\n`;
    // Whole files only: a half-file mid-function is not something a session reads.
    if (used + block.length > budgetChars) continue;
    parts.push(block);
    used += block.length;
    fileCount += 1;
  }
  const text = parts.join('');
  const estimatedTokens = estimateTokens(text);
  if (estimatedTokens < targetTokens * WARM_CONTEXT_MIN_FILL) {
    const have = Math.round(estimatedTokens / 1000);
    throw new Error(`This project only has about ${have}k tokens of readable source, not enough for the `
      + `${level} context load. Pick a smaller load or benchmark a larger project.`);
  }
  return {
    contextLoad: level,
    targetTokens,
    estimatedTokens,
    fileCount,
    digest: createHash('sha256').update(text).digest('hex').slice(0, 16),
    text,
  };
}

/**
 * Prepend the preload to the first user message as its own content part,
 * tagged `cacheBreakpoint: true`. The task's own content follows in separate
 * part(s) after it.
 *
 * The preload is always emitted as a leading part in an array — never
 * concatenated into a string — so a provider conversion that understands the
 * marker (Anthropic: src/provider-message-format.js) can place a prompt-cache
 * breakpoint on exactly that block. Conversions that don't understand the
 * marker (OpenAI, Gemini, the OpenAI-compatible providers) just drop it and
 * read `.text` like any other part; where the whole message is plain text
 * they flatten it back to a single string, so their wire bodies are
 * byte-identical to before this marker existed.
 */
export function withWarmContext(messages, preload) {
  if (!preload?.text || !Array.isArray(messages) || !messages.length) return messages;
  const [first, ...rest] = messages;
  const taskParts = typeof first.content === 'string'
    ? (first.content ? [{ type: 'text', text: first.content }] : [])
    : (Array.isArray(first.content) ? first.content : []);
  const content = [{ type: 'text', text: preload.text, cacheBreakpoint: true }, ...taskParts];
  return [{ ...first, content }, ...rest];
}

/** Metadata stamped on each run record — never the preload text itself. */
export function warmContextSummary(preload) {
  if (!preload) return null;
  return {
    source: 'repo-files',
    targetTokens: preload.targetTokens,
    estimatedTokens: preload.estimatedTokens,
    fileCount: preload.fileCount,
    digest: preload.digest,
  };
}
