import fs from 'node:fs/promises';
import { dirname } from 'node:path';

// Gemini tokenizes code-heavy content (diffs, identifiers, operators) at roughly
// 1.5 chars/token — not the 4 chars/token typical of English prose. Using the
// correct ratio ensures semanticDiffTargetTokens / presenceCheckTargetTokens are
// actual Gemini token caps rather than ~2.7× undercounts.
const GEMINI_CODE_CHARS_PER_TOKEN = 1.5;

const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally',
  'for', 'from', 'function', 'if', 'import', 'in', 'let', 'new', 'null',
  'return', 'static', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
  'undefined', 'var', 'void', 'while', 'yield',
]);

export function estimateInputTokens(text) {
  return Math.ceil(String(text || '').length / GEMINI_CODE_CHARS_PER_TOKEN);
}

export function normalizeApiUsageCallType(value) {
  const text = String(value || 'other').trim().toLowerCase();
  return (text || 'other').replace(/-/g, '_');
}

export function extractReferencedSymbols(text) {
  const symbols = new Set();
  const source = String(text || '');
  const patterns = [
    /\b([A-Za-z_$][A-Za-z0-9_$]{2,})\b/g,
    /\.([a-z][a-z0-9-]{1,}[a-z0-9])\b/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const value = String(match[1] || '').trim();
      if (!value || JS_KEYWORDS.has(value) || /^\d+$/.test(value)) continue;
      symbols.add(value);
    }
  }
  return symbols;
}

export function extractDiffStats(diffText) {
  const lines = String(diffText || '').split(/\r?\n/);
  let hunkLines = 0;
  let changedLines = 0;
  let boilerplateLines = 0;
  for (const line of lines) {
    if (!line) continue;
    if (/^(diff --git|index |--- |\+\+\+ |@@ )/.test(line)) {
      boilerplateLines += 1;
      continue;
    }
    hunkLines += 1;
    if (/^[+-](?![+-]{2})/.test(line)) changedLines += 1;
  }
  return { hunkLines, changedLines, boilerplateLines };
}

export function extractChangedFilesFromDiff(diffText) {
  const files = [];
  for (const match of String(diffText || '').matchAll(/^diff --git a\/(.+?) b\/(.+?)\s*$/gm)) {
    files.push(match[2].trim());
  }
  return [...new Set(files)];
}

export function extractImportDependencyHeaders(content, referencedSymbols = new Set()) {
  const lines = String(content || '').split(/\r?\n/);
  const refs = referencedSymbols instanceof Set ? referencedSymbols : new Set(referencedSymbols || []);
  const candidates = [];
  let inImportBlock = false;
  let importBlock = [];

  const flushImportBlock = () => {
    if (importBlock.length === 0) return;
    candidates.push(importBlock.join('\n'));
    importBlock = [];
    inImportBlock = false;
  };

  for (let i = 0; i < Math.min(lines.length, 120); i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;

    if (inImportBlock) {
      importBlock.push(line);
      if (/;\s*$/.test(trimmed) || /\bfrom\s+['"][^'"]+['"]\s*;?\s*$/.test(trimmed)) flushImportBlock();
      continue;
    }

    if (/^import\b/.test(trimmed)) {
      importBlock = [line];
      if (/;\s*$/.test(trimmed) || /\bfrom\s+['"][^'"]+['"]\s*;?\s*$/.test(trimmed)) flushImportBlock();
      else inImportBlock = true;
      continue;
    }

    if (/^(const|let|var)\s+[^=]+=\s*require\(/.test(trimmed) || /^export\s+.+\s+from\s+['"]/.test(trimmed)) {
      candidates.push(line);
    }
  }
  flushImportBlock();

  // Same hoist as extractImmediateSignatures: compile once per ref, not once
  // per (candidate x ref).
  const refMatchers = [...refs].map((ref) => new RegExp(`\\b${escapeRegExp(ref)}\\b`));
  const selected = candidates.filter((entry) => {
    if (refMatchers.length === 0) return true;
    for (const refRe of refMatchers) {
      if (refRe.test(entry)) return true;
    }
    return false;
  });
  return (selected.length > 0 ? selected : candidates.slice(0, 12)).join('\n');
}

export const SEMANTIC_DIFF_SYSTEM_PROMPT = `You review whether a git diff matches its described intent. Return JSON only, with no markdown fences, in this exact shape: { "match": "full|partial|mismatch|unreadable", "missing": ["described thing not found in diff"], "unintentional_deletions": ["function/export deleted but likely shouldn't be"], "notes": "one sentence summary" }. Use only the match values full, partial, mismatch, or unreadable. If the diff is entirely binary blobs or otherwise completely opaque with no readable text hunks, use unreadable; never report mismatch for that case.`;

export function buildSemanticDiffInput({
  promptDescription = '',
  completionNotes = '',
  diffOutput = '',
  fileHeadersByPath = new Map(),
  targetTokenCap = 3000,
} = {}) {
  const referencedSymbols = extractReferencedSymbols(`${promptDescription}\n${completionNotes}\n${diffOutput}`);
  const files = extractChangedFilesFromDiff(diffOutput);
  const headerBlocks = [];
  for (const file of files) {
    const headers = fileHeadersByPath.get(file) || fileHeadersByPath.get(file.replace(/\\/g, '/')) || '';
    if (headers.trim()) headerBlocks.push(`=== ${file} dependency headers ===\n${headers.trim()}`);
  }
  const stats = extractDiffStats(diffOutput);
  const prefix = `Prompt description: ${promptDescription}

Dependency headers:
${headerBlocks.join('\n\n') || '(none)'}

Completion notes:\n`;
  const variable = `${completionNotes || ''}\n\nGit diff (-U5 hunks only):\n${String(diffOutput || '').trim()}`;
  const uncapped = `${prefix}${variable}`;
  const remainingCharacters = Math.max(0, Math.max(1, Number(targetTokenCap) || 1) * GEMINI_CODE_CHARS_PER_TOKEN - prefix.length);
  const raw = `${prefix}${capTextByTokens(variable, remainingCharacters / GEMINI_CODE_CHARS_PER_TOKEN)}`;
  const capped = capTextByTokens(raw, targetTokenCap);
  return {
    text: capped,
    systemPrompt: SEMANTIC_DIFF_SYSTEM_PROMPT,
    tokenCount: estimateInputTokens(uncapped),
    cappedTokenCount: estimateInputTokens(capped),
    headersIncluded: headerBlocks.length,
    referencedSymbols: [...referencedSymbols],
    ...stats,
  };
}

export function buildPresenceCheckInput({
  promptNumber = '',
  notes = '',
  fileContents = [],
  hunkByRelPath = new Map(),
  targetTokenCap = 4000,
} = {}) {
  const allHunks = [...hunkByRelPath.values()].join('\n');
  const targetSymbols = extractReferencedSymbols(`${notes}\n${allHunks}`);
  const blocks = [];
  let headersIncluded = 0;

  for (const file of fileContents) {
    const content = String(file?.content || '');
    const rel = String(file?.rel || file?.path || 'unknown').replace(/\\/g, '/');
    const headers = extractImportDependencyHeaders(content, targetSymbols);
    const signatures = extractImmediateSignatures(content, targetSymbols);
    if (!headers.trim() && signatures.length === 0) continue;
    headersIncluded += headers.trim() ? 1 : 0;
    blocks.push(`=== ${rel} ===
--- dependency headers ---
${headers.trim() || '(none)'}
--- target signatures ---
${signatures.length ? signatures.join('\n...\n') : '(none)'}`);
  }

  const raw = `Completion notes for Prompt #${promptNumber}:
${notes}

Target symbols/functions and immediate signatures:
${blocks.join('\n\n') || '(none)'}

Return JSON: { "verified": ["item"], "missing": ["item"], "partial": ["item"] }`;
  const stats = extractDiffStats(allHunks);
  return {
    text: capTextByTokens(raw, targetTokenCap),
    tokenCount: estimateInputTokens(raw),
    cappedTokenCount: estimateInputTokens(capTextByTokens(raw, targetTokenCap)),
    headersIncluded,
    referencedSymbols: [...targetSymbols],
    ...stats,
  };
}

export function createVerificationTrimAuditLogger({ auditPath, flushDelayMs = 50 } = {}) {
  const buffer = [];
  let timer = null;
  let scheduledAt = 0;
  let flushing = false;

  const flush = async () => {
    if (flushing || buffer.length === 0) return;
    flushing = true;
    const started = Date.now();
    const lagMs = scheduledAt ? Math.max(0, started - scheduledAt - flushDelayMs) : 0;
    const batch = buffer.splice(0, buffer.length);
    try {
      await fs.mkdir(dirname(auditPath), { recursive: true });
      const body = batch.map((entry) => {
        const details = [
          `tokens=${entry.tokens}`,
          `cap=${entry.cap}`,
          `diff_hunk_lines=${entry.diffHunkLines}`,
          `boilerplate_lines=${entry.boilerplateLines}`,
          `headers_included=${entry.headersIncluded}`,
          `event_loop_lag_ms=${lagMs}`,
          `flush_ms=${Date.now() - started}`,
        ].join(' ');
        return `- ${new Date().toISOString()} ${entry.callType} mode=${entry.mode} ${details}`;
      }).join('\n') + '\n';
      await fs.appendFile(auditPath, body, 'utf8');
    } catch {
      // Measurement must never block or fail verification.
    } finally {
      flushing = false;
      if (buffer.length > 0) schedule();
    }
  };

  const schedule = () => {
    if (timer) return;
    scheduledAt = Date.now();
    timer = setTimeout(() => {
      timer = null;
      setImmediate(() => { flush().catch(() => {}); });
    }, flushDelayMs);
    timer.unref?.();
  };

  return {
    record(entry) {
      if (!auditPath) return;
      buffer.push(entry);
      schedule();
    },
    flush,
    size() {
      return buffer.length;
    },
  };
}

function extractImmediateSignatures(content, targetSymbols) {
  const lines = String(content || '').split(/\r?\n/);
  const symbols = [...targetSymbols].filter(Boolean);
  const ranges = [];
  if (!symbols.length) return [];

  // Compile once, not once per (line x symbol). Building the RegExp inside the
  // inner loop meant lines*symbols constructions: on src/server.js (~55k lines)
  // with a few hundred target symbols that is millions of compilations, run
  // synchronously on the server event loop. It wedged the server on 2026-07-22
  // — a paused-stack capture showed the loop parked in this function, reached
  // via buildPresenceCheckInput -> checkFunctionalPresence, with the HTTP
  // server unresponsive for minutes while the main process kept logging.
  const symbolMatchers = symbols.map((symbol) => new RegExp(`\\b${escapeRegExp(symbol)}\\b`));

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const symbolRe of symbolMatchers) {
      if (!symbolRe.test(line)) continue;
      if (!/^\s*(export\s+)?(async\s+)?(function|class|const|let|var)\b/.test(line) && !/[A-Za-z0-9_$]\s*[:=]\s*(async\s*)?(\([^)]*\)|function\b)/.test(line)) continue;
      let end = i;
      while (end < Math.min(lines.length - 1, i + 5) && !/[{;]\s*$/.test(lines[end]) && !/=>/.test(lines[end])) end += 1;
      ranges.push({ start: Math.max(0, i - 1), end });
    }
  }

  ranges.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const range of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && range.start <= prev.end + 1) prev.end = Math.max(prev.end, range.end);
    else merged.push({ ...range });
  }
  return merged.slice(0, 30).map((range) => lines.slice(range.start, range.end + 1).join('\n'));
}

function capTextByTokens(text, tokenCap) {
  const cap = Math.max(1, Number(tokenCap) || 1) * GEMINI_CODE_CHARS_PER_TOKEN;
  const value = String(text || '');
  if (value.length <= cap) return value;
  return `${value.slice(0, Math.max(0, cap - 80))}\n[...trimmed to ${tokenCap} token cap...]`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
