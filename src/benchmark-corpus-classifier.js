// Pure local classification for corpus labels (#6754). These functions have no
// I/O dependencies and never retain the prompt or file names they inspect.

import {
  CORPUS_LANGUAGES,
  CORPUS_PROMPT_CATEGORIES,
  CORPUS_PROMPT_LENGTH_BUCKETS,
} from './benchmark-corpus-schema.js';

const EXTENSION_LANGUAGE = Object.freeze({
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  py: 'python', rs: 'rust', go: 'go', java: 'java', kt: 'kotlin', kts: 'kotlin',
  swift: 'swift', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp',
  cs: 'csharp', rb: 'ruby', php: 'php', sh: 'shell', bash: 'shell', zsh: 'shell',
  ps1: 'shell', html: 'html', htm: 'html', css: 'css', scss: 'css', less: 'css',
  sql: 'sql', md: 'markdown', mdx: 'markdown', json: 'json', json5: 'json',
  yaml: 'yaml', yml: 'yaml',
});

export function countPromptTokensLocally(prompt) {
  return (String(prompt || '').match(/[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g) || []).length;
}

export function classifyPromptLength(prompt) {
  const count = countPromptTokensLocally(prompt);
  const value = count < 128 ? '0-127'
    : count < 512 ? '128-511'
      : count < 2048 ? '512-2047'
        : count < 8192 ? '2048-8191'
          : '8192+';
  return CORPUS_PROMPT_LENGTH_BUCKETS.includes(value) ? value : '8192+';
}

export function classifyPromptCategory(prompt) {
  const text = String(prompt || '').toLowerCase();
  let value = 'other';
  if (/\b(refactor|restructure|extract|rename|simplif(?:y|ication)|cleanup|clean up)\b/.test(text)) value = 'refactor';
  else if (/\b(fix|bug|defect|regression|broken|crash|incorrect|flaky)\b/.test(text)) value = 'bug-fix';
  else if (/\b(test|tests|spec|coverage|assertion|fixture)\b/.test(text)) value = 'test';
  else if (/\b(doc|docs|documentation|readme|guide|copy edit)\b/.test(text)) value = 'doc';
  else if (/\b(add|build|create|implement|feature|support|introduce)\b/.test(text)) value = 'feature';
  return CORPUS_PROMPT_CATEGORIES.includes(value) ? value : 'other';
}

export function classifyLanguage(fileNames) {
  const languages = new Set();
  for (const name of Array.isArray(fileNames) ? fileNames : []) {
    const match = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/);
    if (!match) continue;
    languages.add(EXTENSION_LANGUAGE[match[1]] || 'other');
  }
  const value = languages.size === 0 ? 'unknown'
    : languages.size === 1 ? [...languages][0]
      : 'mixed';
  return CORPUS_LANGUAGES.includes(value) ? value : 'other';
}
