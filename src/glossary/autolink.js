// ============================================================
// Orbit Glossary — autoLink classification (Subtask A)
// ============================================================
//
// Per glossary-system-spec-v1.md §"False positive control":
//
//   'always'                 — Orbit-specific terms / proper nouns that are
//                              unlikely to collide with everyday English.
//   'technical_context_only' — Terms with strong everyday English meaning
//                              that are sometimes technical (push, branch,
//                              fetch, ...). Linked only when surrounding
//                              context is technical.
//   'manual_only'            — Reserved; never auto-linked (v1 ships with
//                              none of these).
//
// The list of `technical_context_only` defaults below comes from the
// integration prompt for v1. Editors can override per-entry by passing
// an explicit `autoLink` field in the parsed entry; this module only
// supplies the default classification at parse time.

// v1 list (Subtask A) — terms whose surface form is also a common
// English word in pure git/agent prose.
//
// #1853b expansion (May 2026, post-hardening audit) — adds ~30 more
// terms identified by the false-positive stress test in
// `context/audits/glossary-v1-hardening-audit.md` §5:
//   - English verbs/nouns that collide on every occurrence (HEAD,
//     Refs, Tags, Reset, Revert, Seed, Session, Bolt, Hex, Bash)
//   - Framework names that are everyday English (React, Solid, Remix,
//     Bun, Deno, Astro, Vue, Expo)
//   - Proper-noun / foreign-word brand names that read as English in
//     prose (Haiku, Opus, Phi, Gemma, Pika, Sora, Veo, Suno, Udio,
//     Kling)
//   - Acronyms that lowercase into common English (Rag, Flux)
//
// None of these are Orbit-internal brand names — Apollo, MCP, Memtrace,
// Capacitor, Vercel, Fastlane, Sivants, Coordinator, etc. remain
// `'always'` because they don't collide with everyday English.
export const TECHNICAL_CONTEXT_ONLY_TERMS = new Set([
  // v1 originals
  'branch',
  'push',
  'pull',
  'fetch',
  'stash',
  'queue',
  'pipeline',
  'sandbox',
  'commit',
  'merge',
  'conflict',
  'fork',
  'tag',
  'ref',
  'repository',
  'remote',
  'completion',
  'token',
  'embedding',
  'prompt',
  'agent',
  'worktree',
  'deploy',
  'build',
  'model',
  'function',
  'tool',
  'gate',
  // #1853b — English verbs / nouns
  'head',
  'refs',
  'tags',
  'reset',
  'revert',
  'seed',
  'session',
  'bolt',
  'hex',
  'bash',
  // #1853b — frameworks that are everyday words
  'react',
  'solid',
  'remix',
  'bun',
  'deno',
  'astro',
  'vue',
  'expo',
  // #1853b — proper-noun / foreign-word collisions
  'haiku',
  'opus',
  'phi',
  'gemma',
  'pika',
  'sora',
  'veo',
  'suno',
  'udio',
  'kling',
  // #1853b — acronyms whose lowercase form is common English
  'rag',
  'flux',
]);

export const AUTO_LINK_VALUES = Object.freeze(['always', 'technical_context_only', 'manual_only']);

/**
 * Default autoLink classification for a glossary term.
 * Case-insensitive comparison against TECHNICAL_CONTEXT_ONLY_TERMS.
 *
 * @param {string} term canonical term (the entry's `term` field)
 * @returns {'always' | 'technical_context_only' | 'manual_only'}
 */
export function classifyAutoLink(term) {
  if (typeof term !== 'string') return 'always';
  const normalized = term.trim().toLowerCase();
  if (!normalized) return 'always';
  return TECHNICAL_CONTEXT_ONLY_TERMS.has(normalized) ? 'technical_context_only' : 'always';
}

/**
 * Validate an autoLink value coming from external data.
 * Falls back to the default classification if missing/invalid.
 */
export function normalizeAutoLink(value, term) {
  if (typeof value === 'string' && AUTO_LINK_VALUES.includes(value)) {
    return value;
  }
  return classifyAutoLink(term);
}
