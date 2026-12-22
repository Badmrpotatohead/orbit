// #8613 — Watch mode 1: record Claude Code and Codex sessions Orbit did not run.
//
// Reads the harnesses' own local transcripts, read-only, on this machine:
//   Claude Code: <CLAUDE_CONFIG_DIR or ~/.claude>/projects/<encoded cwd>/<session id>.jsonl
//   Codex:       <CODEX_HOME or ~/.codex>/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl
// (the same layout on Windows and macOS). The encoded Claude folder name is
// lossy (separators, dots and spaces all become "-"), so the working folder is
// taken from the `cwd` field the records carry, never decoded from the name.
//
// Field names below were read from real transcripts on the operator's machine
// (Claude Code desktop 2026-11, Codex Desktop 2026-11):
//   Claude record:  type ('user' | 'assistant' | 'custom-title' | ...), sessionId,
//                   cwd, timestamp, entrypoint, isSidechain, isMeta,
//                   isCompactSummary, origin.kind, promptSource,
//                   message.content (string | [{type:'text'|'tool_use'|'tool_result'}]),
//                   message.model, tool_use.name/input.file_path, customTitle
//   Codex record:   type ('session_meta' | 'turn_context' | 'response_item' | 'event_msg'),
//                   timestamp, payload.{id, cwd, originator, source, thread_source}
//                   (session_meta), payload.model (turn_context),
//                   payload.{type:'message', role:'user', content:[{type:'input_text', text}]},
//                   payload.{type:'task_complete', last_agent_message},
//                   payload.item.{type:'FileChange', changes:{<path>: {...}}} (item_completed)
//
// Nothing is sent anywhere. Every captured text passes scrubWatchedSessionText
// — Orbit's existing redaction chain (vault values, src/redact.js, the
// app-read inline scrubber, i.e. scrubImportedCommitText from the #8560 git
// import) followed by the Apollo secret scan (src/apollo/secret-scan.js) — before
// it is stored or indexed. A text the scan still flags is withheld whole.
// Sessions Orbit itself launched (their prompt is Orbit's queued prompt file or
// carries Orbit's run contract) are skipped, so nothing is recorded twice.
import { createReadStream, promises as fsp } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { PATTERNS as SECRET_SCAN_PATTERNS, scanForSecrets } from './apollo/secret-scan.js';
import { scrubImportedCommitText } from './git-bootstrap.js';
import { WIKI_CURATOR_MAX_OUTPUT_TOKENS } from './project-findings-curation.js';
import { hasWatchedCaptureAttempt } from './project-findings-auto-capture.js';
import { createPhysicalPathCache } from './physical-path-identity.js';
import {
  WATCHED_SESSION_MAX_FILES,
  WATCHED_SESSION_MAX_PROMPTS,
  WATCHED_SESSION_PROMPT_CHARS,
  WATCHED_SESSION_SCRUB_MARKER,
  WATCHED_SESSION_SUMMARY_CHARS,
  ensureWatchedSessionSchema,
  getWatchedSession,
  getWatchedSessionSource,
  recordWatchedSessionSource,
  upsertWatchedSession,
} from './watched-session-store.js';

const CAPTURE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const FIRST_PROMPTS_KEPT = 30;
const LAST_PROMPTS_KEPT = WATCHED_SESSION_MAX_PROMPTS - FIRST_PROMPTS_KEPT;
// Text is cut to this before the secret pass (at a whitespace boundary, so a
// token is never split and half-scanned), then clipped to the stored size.
const PRE_SCRUB_CHARS = 6_000;
// Records read before giving up on finding a working folder.
const CWD_PROBE_RECORDS = 400;
// Orbit's pointer prompt ("Read the complete task prompt from the absolute
// file path ...orbit-prompt-<row>-<uuid>.txt ...") is a few hundred characters.
const ORBIT_POINTER_PROMPT_CHARS = 1_500;
const FILE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const ENVELOPE_RE = /^<\/?[a-z][a-z0-9_-]*(?:[\s>]|$)/i;
const CODEX_PREAMBLE_RE = /^(?:# AGENTS\.md instructions|# Files (?:mentioned|pasted) by)/i;
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
const ORBIT_PROMPT_FILE_RE = /orbit-prompt-(\d+)(?:-[0-9a-f-]{8,})?\.(?:txt|md)/i;
const ORBIT_RUN_CONTRACT_RE = /^\[ORBIT SYSTEM\b/;
const ORBIT_PROMPT_NUMBER_RE = /AUTHORITATIVE PROMPT NUMBER:\s*#([A-Za-z0-9]+)/;
const REDACTION_MARKER_RE = /\[REDACTED(?::[a-z0-9-]+)?\]|\[secret removed\]|\*\*\*@/gi;

let activeScan = null;

// ── Secret pass ────────────────────────────────────────────────────────────

function countMarkers(text) {
  return (String(text).match(REDACTION_MARKER_RE) || []).length;
}

function cutAtWhitespace(text, max) {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const space = head.search(/\s\S*$/);
  return `${space > max / 2 ? head.slice(0, space) : head.slice(0, max)} …`;
}

/**
 * Every captured text goes through here before it is stored or indexed.
 * Returns the redacted text and how many secrets were replaced. When the
 * secret scan still finds something after redaction (or could not scan), the
 * whole text is withheld rather than stored.
 */
export function scrubWatchedSessionText(value, { max = Infinity } = {}) {
  if (value == null) return { text: null, redactions: 0 };
  const original = cutAtWhitespace(String(value), Math.max(PRE_SCRUB_CHARS, Number.isFinite(max) ? max : 0));
  if (!original.trim()) return { text: null, redactions: 0 };
  const initial = scanForSecrets(original);
  if (initial.matches?.some((match) => match.label === 'private-key-header')) {
    return { text: '[REDACTED:private-key]', redactions: 1 };
  }
  let text = scrubImportedCommitText(original);
  for (const { re, label } of SECRET_SCAN_PATTERNS) {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    text = text.replace(new RegExp(re.source, flags), `[REDACTED:${label}]`);
  }
  const after = scanForSecrets(text);
  if (after.found || after.scanned === false) return { text: '[REDACTED:secret-scan]', redactions: 1 };
  const redactions = Math.max(0, countMarkers(text) - countMarkers(original));
  const clipped = text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
  return { text: clipped, redactions };
}

// ── Transcript locations ───────────────────────────────────────────────────

function uniquePaths(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (!value) continue;
    const absolute = resolve(value);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(absolute);
  }
  return out;
}

export function defaultTranscriptRoots({ env = process.env, home = homedir() } = {}) {
  return {
    claude: uniquePaths([
      env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, 'projects') : null,
      join(home, '.claude', 'projects'),
    ]),
    codex: uniquePaths([
      env.CODEX_HOME ? join(env.CODEX_HOME, 'sessions') : null,
      join(home, '.codex', 'sessions'),
    ]),
  };
}

async function listDir(dir) {
  try { return await fsp.readdir(dir, { withFileTypes: true }); } catch { return []; }
}

async function listClaudeTranscripts(root) {
  const files = [];
  for (const entry of await listDir(root)) {
    if (!entry.isDirectory()) continue;
    // Top-level <session>.jsonl only; <session>/subagents/ belong to a parent.
    for (const file of await listDir(join(root, entry.name))) {
      if (file.isFile() && file.name.endsWith('.jsonl')) files.push(join(root, entry.name, file.name));
    }
  }
  return files;
}

async function listCodexTranscripts(root, depth = 0) {
  const files = [];
  for (const entry of await listDir(root)) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && depth < 4) files.push(...await listCodexTranscripts(path, depth + 1));
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) files.push(path);
  }
  return files;
}

// ── Project matching ───────────────────────────────────────────────────────

function aliasKey(value) {
  const normalized = String(value || '').replace(/\\/g, '/').replace(/^c:\/sivants projects(?=\/|$)/i, 'd:').replace(/\/$/, '');
  return /^[a-z]:/i.test(normalized) ? win32.normalize(normalized).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase() : normalized;
}

function isInside(parentKey, childKey) {
  return Boolean(parentKey && childKey) && (childKey === parentKey || childKey.startsWith(`${parentKey}/`));
}

async function readText(path) {
  try { return await fsp.readFile(path, 'utf8'); } catch { return null; }
}

// A linked worktree outside the project folder: its `.git` file names a
// gitdir under the main repository's .git/worktrees/, whose `commondir`
// leads back to the main .git. Returns the main checkout folder, or null.
async function worktreeMainCheckout(cwd) {
  let current = resolve(cwd);
  for (let depth = 0; depth < 12; depth += 1) {
    const dotGit = join(current, '.git');
    let stat = null;
    try { stat = await fsp.stat(dotGit); } catch { stat = null; }
    if (stat?.isDirectory()) return null;
    if (stat?.isFile()) {
      const match = /^gitdir:\s*(.+)$/m.exec(await readText(dotGit) || '');
      if (!match) return null;
      const gitdir = resolve(current, match[1].trim());
      const common = (await readText(join(gitdir, 'commondir')))?.trim();
      const commonDir = common ? resolve(gitdir, common) : null;
      return commonDir && basename(commonDir).toLowerCase() === '.git' ? dirname(commonDir) : null;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

export function createProjectMatcher(projects = [], { pathCache = createPhysicalPathCache(), mainCheckout = worktreeMainCheckout } = {}) {
  const entries = Promise.all(projects.map(async (project) => ({
    slug: project.slug,
    path: project.path,
    key: await pathCache.key(project.path) || aliasKey(project.path),
    alias: aliasKey(project.path),
  }))).then((list) => list.filter((item) => item.key).sort((a, b) => b.key.length - a.key.length));
  const cache = new Map();
  async function match(cwd) {
    if (typeof cwd !== 'string' || !cwd.trim() || !(isAbsolute(cwd) || /^[a-z]:[\\/]/i.test(cwd))) return null;
    if (cache.has(cwd)) return cache.get(cwd);
    const promise = (async () => {
      const list = await entries;
      const key = await pathCache.key(cwd);
      const direct = list.find(item => isInside(item.key, key)) || list.find(item => isInside(item.alias, aliasKey(cwd)));
      if (direct) return { slug: direct.slug, path: direct.path, via: 'folder' };
      const main = await mainCheckout(cwd);
      if (!main) return null;
      const mainKey = await pathCache.key(main);
      const viaWorktree = list.find((item) => isInside(item.key, mainKey));
      return viaWorktree ? { slug: viaWorktree.slug, path: viaWorktree.path, via: 'worktree' } : null;
    })();
    cache.set(cwd, promise);
    return promise;
  }
  // Unregistered project folders are competing evidence too. Otherwise a
  // session working on an unregistered repo can be filed under a registered
  // repo it merely consulted a few times.
  function unknownRoot(path, list) {
    const normalized = aliasKey(path);
    if (list.some(item => isInside(item.alias, normalized))) return null;
    const match = /^d:\/([^/.][^/]*)(?:\/|$)/i.exec(normalized);
    return match ? `unregistered:${match[1]}` : null;
  }
  async function attribute(signals) {
    const list = await entries;
    const votes = new Map();
    for (const signal of signals) {
      const owners = new Set();
      if (typeof signal.project === 'string' && signal.project) owners.add(list.some(item => item.slug === signal.project) ? signal.project : `unregistered:${signal.project.toLowerCase()}`);
      for (const path of signal.paths) {
        const owner = await match(path);
        if (owner) owners.add(owner.slug);
        else { const unknown = unknownRoot(path, list); if (unknown) owners.add(unknown); }
      }
      if (signal.command) {
        const command = signal.command.replace(/\\/g, '/').replace(/c:\/sivants projects(?=\/|$)/gi, 'd:');
        // Quoted paths may contain spaces; an unquoted absolute folder is
        // bounded by the next slash or shell delimiter.
        for (const match of command.matchAll(/(?:^|[\s"'=(,:])d:\/([^/\s"'()]+)(?:\/|[\s"']|$)/gi)) {
          const unknown = unknownRoot(`d:/${match[1]}`, list);
          if (unknown && !list.some(item => item.alias.startsWith(`d:/${match[1].toLowerCase()}/`) || item.alias.startsWith(`d:/${match[1].toLowerCase()} `))) owners.add(unknown);
        }
        for (const item of list) {
          const root = item.alias;
          // Only command arguments containing a complete registered root count.
          const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (new RegExp(`(?:^|[\\s"'=(,:])${escaped}(?=$|[\\s/"'])`, (/^[a-z]:/i.test(root) ? 'i' : '')).test(command)) owners.add(item.slug);
        }
      }
      for (const owner of owners) votes.set(owner, (votes.get(owner) || 0) + 1);
    }
    const ranked = [...votes].sort((a, b) => b[1] - a[1]);
    const [slug, count] = ranked[0] || [];
    const total = ranked.reduce((sum, item) => sum + item[1], 0);
    if (count < 3 || count / total < 0.6 || !slug) return null;
    const item = list.find(entry => entry.slug === slug);
    return item ? { slug, path: item.path, via: 'tool_calls' } : null;
  }
  return { match, attribute, fingerprint: entries.then((list) => createHash('sha256').update('tool-attribution-v1\n' + list.map((item) => `${item.slug}=${item.key}`).join('\n')).digest('hex').slice(0, 12)) };
}

// ── Transcript parsing ─────────────────────────────────────────────────────

function newSummary(harness, file) {
  return {
    harness,
    file,
    sessionId: null,
    cwd: null,
    startedAt: null,
    endedAt: null,
    entrypoint: null,
    title: null,
    models: new Map(),
    firstPrompts: [],
    lastPrompts: [],
    promptCount: 0,
    finalSummary: null,
    files: new Set(),
    subagent: false,
    signals: [],
    captureText: '',
    commitCandidates: new Set(),
    captureSecret: false,
    lastFinal: null,
  };
}

function noteTime(summary, value) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return;
  const iso = new Date(ms).toISOString();
  if (!summary.startedAt || iso < summary.startedAt) summary.startedAt = iso;
  if (!summary.endedAt || iso > summary.endedAt) summary.endedAt = iso;
}

function notePrompt(summary, text) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return;
  const kept = cutAtWhitespace(cleaned, PRE_SCRUB_CHARS);
  const previous = summary.lastPrompts.at(-1) ?? summary.firstPrompts.at(-1);
  if (previous === kept) return;
  summary.promptCount += 1;
  if (summary.firstPrompts.length < FIRST_PROMPTS_KEPT) {
    summary.firstPrompts.push(kept);
    return;
  }
  summary.lastPrompts.push(kept);
  if (summary.lastPrompts.length > LAST_PROMPTS_KEPT) summary.lastPrompts.shift();
}

function noteModel(summary, model) {
  const name = String(model || '').trim();
  if (!name || name.startsWith('<')) return;
  summary.models.set(name, (summary.models.get(name) || 0) + 1);
}

function noteFile(summary, path) {
  const value = String(path || '').trim();
  if (value) summary.files.add(value);
}

// Retain only Git-shaped commit references from tool results, never the
// result body. The capture path resolves each candidate against the repo.
function noteCommitCandidates(summary, text) {
  if (typeof text !== 'string') return;
  for (const match of text.matchAll(/(?:\bcommit\s+|\[[^\]\r\n]{1,120}\s+)([0-9a-f]{7,64})(?=\b)/gi)) {
    summary.commitCandidates.add(match[1]);
    // Bound candidate metadata by the same input ceiling as the final text.
    if (summary.commitCandidates.size * 65 > WIKI_CURATOR_MAX_OUTPUT_TOKENS) {
      summary.commitCandidates.delete(summary.commitCandidates.values().next().value);
    }
  }
}

function noteFinal(summary, text) {
  if (!text || text === summary.lastFinal) return;
  summary.lastFinal = text;
  const scan = scanForSecrets(text);
  const scrub = scrubWatchedSessionText(text, { max: WIKI_CURATOR_MAX_OUTPUT_TOKENS });
  if (scan.found || scan.scanned === false || scrub.redactions) summary.captureSecret = true;
  if (scrub.text) {
    const combined = [summary.captureText, scrub.text].filter(Boolean).join('\n');
    const excess = combined.length - WIKI_CURATOR_MAX_OUTPUT_TOKENS;
    const boundary = excess > 0 ? combined.indexOf('\n', excess) : -1;
    summary.captureText = excess <= 0 ? combined : boundary >= 0 ? combined.slice(boundary + 1) : scrub.text;
  }
}

function noteTool(summary, name, input) {
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { return; }
  }
  if (summary.folderMatched || !input || typeof input !== 'object') return;
  const paths = ['file_path', 'notebook_path', 'path', 'workdir', 'cwd', 'directory', 'filePath', 'absolute_path']
    .map(key => input[key]).filter(value => typeof value === 'string');
  const project = /(?:^|__|_)orbit_/.test(name) ? input.project : null;
  const command = typeof input.command === 'string' ? input.command : typeof input.cmd === 'string' ? input.cmd : null;
  const code = typeof input.code === 'string' ? input.code : null;
  if (code && /(?:^|__)(?:exec|js)$/.test(name)) {
    // Codex's JS tool orchestrator wraps calls in code; examine argument
    // literals without evaluating the code or reading tool results.
    const decoded = code.replace(/\\\\/g, '\\');
    const projects = /orbit_[a-z_]+\s*\(/i.test(decoded) ? [...decoded.matchAll(/\b(?:project|project_slug)\s*:\s*["']([^"']+)["']/g)].map(match => match[1]) : [];
    const args = [...decoded.matchAll(/\b(?:cmd|command|workdir|cwd|file_path|path)\s*:\s*(["'`])([\s\S]*?)\1/g)].map(match => match[2]);
    summary.signals.push({ project: projects.length === 1 ? projects[0] : null, paths: [], command: args.join(' ') });
  }
  if (paths.length || project || command) summary.signals.push({ project, paths, command });
}

function humanText(raw) {
  const text = String(raw || '').replace(SYSTEM_REMINDER_RE, '').trim();
  if (!text || ENVELOPE_RE.test(text) || CODEX_PREAMBLE_RE.test(text) || /^Caveat: The messages below/i.test(text)) return '';
  return text;
}

function claudeUserPrompt(record) {
  if (record.isMeta || record.isSidechain || record.isCompactSummary || record.isVisibleInTranscriptOnly) return '';
  const origin = record.origin?.kind;
  if (origin && origin !== 'human') return '';
  if (record.promptSource === 'system') return '';
  const content = record.message?.content;
  if (typeof content === 'string') return humanText(content);
  if (!Array.isArray(content)) return '';
  if (content.some((block) => block?.type === 'tool_result')) return '';
  return humanText(content.filter((block) => block?.type === 'text').map((block) => block.text || '').join('\n'));
}

function applyClaudeRecord(summary, record) {
  if (record.isSidechain) return;
  if (!summary.sessionId && typeof record.sessionId === 'string') summary.sessionId = record.sessionId;
  if (!summary.cwd && typeof record.cwd === 'string' && record.cwd) summary.cwd = record.cwd;
  if (record.timestamp) noteTime(summary, record.timestamp);
  if (record.type === 'custom-title' && typeof record.customTitle === 'string') summary.title = record.customTitle;
  if (record.type === 'user') {
    if (!summary.entrypoint && record.entrypoint) summary.entrypoint = String(record.entrypoint);
    const prompt = claudeUserPrompt(record);
    if (prompt && summary.pendingFinal) { noteFinal(summary, summary.pendingFinal); summary.pendingFinal = null; }
    notePrompt(summary, prompt);
    if (Array.isArray(record.message?.content)) {
      for (const block of record.message.content) {
        if (block.type !== 'tool_result') continue;
        if (typeof block.content === 'string') noteCommitCandidates(summary, block.content);
        else if (Array.isArray(block.content)) for (const part of block.content) noteCommitCandidates(summary, part.text);
      }
    }
  } else if (record.type === 'assistant' && !record.isSidechain) {
    if (!summary.entrypoint && record.entrypoint) summary.entrypoint = String(record.entrypoint);
    noteModel(summary, record.message?.model);
    const content = Array.isArray(record.message?.content) ? record.message.content : [];
    const text = content.filter((block) => block?.type === 'text').map((block) => block.text || '').join('\n').trim();
    if (text && !record.isApiErrorMessage) {
      summary.finalSummary = text;
      summary.pendingFinal = !content.some(block => block.type === 'tool_use') && record.message?.stop_reason !== 'tool_use' ? text : null;
    }
    if (content.some(block => block.type === 'tool_use')) summary.pendingFinal = null;
    for (const block of content) {
      if (block?.type === 'tool_use') noteTool(summary, block.name, block.input);
      if (block?.type === 'tool_use' && FILE_EDIT_TOOLS.has(block.name)) {
        noteFile(summary, block.input?.file_path || block.input?.notebook_path);
      }
    }
  }
}

function applyCodexRecord(summary, record) {
  const payload = record.payload && typeof record.payload === 'object' ? record.payload : {};
  if (record.timestamp) noteTime(summary, record.timestamp);
  if (record.type === 'session_meta') {
    if (payload.id) summary.sessionId = String(payload.id);
    if (payload.cwd) summary.cwd = String(payload.cwd);
    if (payload.originator) summary.entrypoint = String(payload.originator);
    if (payload.thread_source === 'subagent' || payload.source?.subagent) summary.subagent = true;
    if (payload.timestamp) noteTime(summary, payload.timestamp);
    return;
  }
  if (record.type === 'turn_context') {
    noteModel(summary, payload.model);
    if (!summary.cwd && payload.cwd) summary.cwd = String(payload.cwd);
    return;
  }
  if (record.type === 'response_item' && payload.type === 'message') {
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    if (payload.role === 'user') {
      const text = blocks.filter((block) => block?.type === 'input_text').map((block) => humanText(block.text)).filter(Boolean).join('\n');
      notePrompt(summary, text);
    } else if (payload.role === 'assistant' && payload.phase === 'final_answer') {
      const text = blocks.filter((block) => block?.type === 'output_text').map((block) => block.text || '').join('\n').trim();
      if (text) { summary.finalSummary = text; noteFinal(summary, text); }
    }
    return;
  }
  if (record.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(payload.type)) {
    noteTool(summary, payload.name, payload.type === 'custom_tool_call' ? { code: payload.input } : payload.arguments);
  }
  if (record.type === 'response_item' && payload.type === 'function_call_output') noteCommitCandidates(summary, payload.output);
  if (record.type === 'event_msg') {
    if (payload.type === 'task_complete' && typeof payload.last_agent_message === 'string' && payload.last_agent_message.trim()) {
      summary.finalSummary = payload.last_agent_message;
      noteFinal(summary, payload.last_agent_message);
    } else if (payload.type === 'item_completed' && payload.item?.type === 'FileChange' && payload.item.changes && typeof payload.item.changes === 'object') {
      for (const path of Object.keys(payload.item.changes)) { noteFile(summary, path); noteTool(summary, 'FileChange', { path }); }
    }
  }
}

/**
 * Stream one transcript. Match cwd first; if unmatched, collect tool-call
 * signals and attribute after reading the session.
 * Returns { summary, decision } or { summary: null, reason }.
 */
export async function readTranscript(file, harness, { decide = async () => true, attribute = null, signal } = {}) {
  const summary = newSummary(harness, file);
  const apply = harness === 'codex' ? applyCodexRecord : applyClaudeRecord;
  const stream = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let decision;
  let records = 0;
  let stopped = null;
  try {
    for await (const line of lines) {
      if (signal?.aborted) { stopped = 'cancelled'; break; }
      if (!line || line.charCodeAt(0) !== 123) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      records += 1;
      apply(summary, record);
      if (decision === undefined) {
        if (summary.cwd) {
          decision = await decide(summary.cwd, summary);
          summary.folderMatched = Boolean(decision);
          if (!decision && !attribute) { stopped = 'no_project'; break; }
        } else if (!attribute && records >= CWD_PROBE_RECORDS) {
          stopped = 'no_cwd';
          break;
        }
      }
      // Once a directly matched session is known to be excluded we need no
      // more of its transcript, including large queued tool outputs.
      if (summary.subagent || orbitLaunchEvidence(summary.firstPrompts)) break;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  if (stopped) return { summary: null, reason: stopped };
  if (summary.pendingFinal) noteFinal(summary, summary.pendingFinal);
  decision ||= await attribute?.(summary.signals);
  if (!decision) return { summary: null, reason: summary.subagent ? 'subagent' : orbitLaunchEvidence(summary.firstPrompts) ? 'orbit_launched' : summary.cwd ? 'no_project' : 'no_cwd', launch: orbitLaunchEvidence(summary.firstPrompts) };
  if (!summary.sessionId && harness === 'claude-code') summary.sessionId = basename(file, '.jsonl');
  return { summary, decision };
}

// ── Orbit-launched sessions ────────────────────────────────────────────────

/**
 * Evidence, read from the session's first prompt, that Orbit launched it:
 * Orbit's short pointer at its queued prompt file, or a prompt that opens
 * with Orbit's run contract. Only the opening counts, so a person pasting a
 * queued prompt into their own session later is not mistaken for a run.
 */
export function orbitLaunchEvidence(prompts = []) {
  const value = String(prompts[0] || '').trim();
  if (!value) return null;
  const file = value.length <= ORBIT_POINTER_PROMPT_CHARS ? ORBIT_PROMPT_FILE_RE.exec(value) : null;
  const contract = ORBIT_RUN_CONTRACT_RE.test(value.slice(0, 200));
  if (!file && !contract) return null;
  return {
    queueRowId: file ? Number(file[1]) : null,
    promptNumber: ORBIT_PROMPT_NUMBER_RE.exec(value)?.[1] || null,
    marker: file ? 'orbit-prompt-file' : 'orbit-run-contract',
  };
}

function tableHas(db, table) {
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)); } catch { return false; }
}

/** The queue row (live or archived) this Orbit-launched session belongs to. */
export function findQueueRowForEvidence(db, project, evidence) {
  if (!evidence) return null;
  for (const table of ['prompts', 'prompts_archive']) {
    if (!tableHas(db, table)) continue;
    try {
      if (evidence.queueRowId) {
        const row = db.prepare(`SELECT id, project, prompt_number FROM ${table} WHERE id = ?`).get(evidence.queueRowId);
        if (row) return { table, id: row.id, project: row.project, promptNumber: row.prompt_number };
      }
      if (evidence.promptNumber) {
        const row = db.prepare(`SELECT id, project, prompt_number FROM ${table} WHERE project = ? AND prompt_number = ? ORDER BY id DESC LIMIT 1`).get(project, evidence.promptNumber);
        if (row) return { table, id: row.id, project: row.project, promptNumber: row.prompt_number };
      }
    } catch { /* a missing column only means no tie through that table */ }
  }
  return null;
}

// ── Scan ───────────────────────────────────────────────────────────────────

function displayFile(path, cwd) {
  if (cwd && isAbsolute(path)) {
    const rel = relative(resolve(cwd), resolve(path));
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/');
  }
  return String(path).replace(/\\/g, '/');
}

function topModel(models) {
  return [...models.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

/** Turn a parsed summary into the scrubbed record that may be stored. */
export function buildWatchedSessionRecord(summary, project) {
  let redactions = 0;
  const scrub = (value, max) => {
    const out = scrubWatchedSessionText(value, { max });
    redactions += out.redactions;
    return out.text;
  };
  const prompts = [...summary.firstPrompts, ...summary.lastPrompts]
    .map((text) => scrub(text, WATCHED_SESSION_PROMPT_CHARS))
    .filter(Boolean);
  const allFiles = [...summary.files].map((path) => displayFile(path, summary.cwd));
  const files = allFiles.slice(0, WATCHED_SESSION_MAX_FILES).map((path) => scrub(path, 400)).filter(Boolean);
  return {
    project,
    harness: summary.harness,
    sessionId: scrub(summary.sessionId, 120) || summary.sessionId,
    startedAt: summary.startedAt,
    endedAt: summary.endedAt,
    model: scrub(topModel(summary.models), 80),
    models: [...summary.models.keys()].map(model => scrub(model, 80)).filter(Boolean),
    entrypoint: scrub(summary.entrypoint, 60),
    cwd: scrub(summary.cwd, 400),
    title: scrub(summary.title, 200),
    prompts,
    promptCount: summary.promptCount,
    finalSummary: scrub(summary.finalSummary, WATCHED_SESSION_SUMMARY_CHARS),
    files,
    filesTotal: allFiles.length,
    sourceFile: scrub(summary.file, 400),
    secretsRedacted: redactions,
    scrubbedBy: WATCHED_SESSION_SCRUB_MARKER,
  };
}

function sourceKeyFor(harness, file) {
  const absolute = resolve(file);
  return `${harness}:${process.platform === 'win32' ? absolute.toLowerCase() : absolute}`;
}

function emptyCounts() {
  return {
    transcripts: 0,
    unchanged: 0,
    noProject: 0,
    sessionsFound: 0,
    recorded: 0,
    updated: 0,
    skippedOrbitLaunched: 0,
    skippedOrbitLaunchedUnmatched: 0,
    skippedNoPrompt: 0,
    skippedSubagent: 0,
    otherProject: 0,
    errors: 0,
    secretsRedacted: 0,
  };
}

function registeredProjects(config, onlyProject) {
  return Object.entries(config?.projects || {})
    .filter(([slug, project]) => project?.path && (!onlyProject || slug === onlyProject))
    .map(([slug, project]) => ({ slug, path: project.path }));
}

/**
 * Scan this machine's Claude Code and Codex transcripts and record sessions
 * whose working folder is a registered project. Read-only to the transcripts.
 * dryRun writes nothing (no records, no scan cursor).
 */
export async function scanWatchedSessions({
  db,
  config,
  project = null,
  dryRun = false,
  force = false,
  roots = defaultTranscriptRoots(),
  signal,
  log = () => {},
  now = () => new Date().toISOString(),
  examples = 3,
  capture = null,
  recentOnly = false,
} = {}) {
  if (!db) throw new Error('db is required.');
  const onlyProject = project ? String(project).trim() : null;
  if (onlyProject && !config?.projects?.[onlyProject]?.path) {
    return { ok: false, outcome: 'unknown_project', error: `Project '${onlyProject}' is not registered or has no folder.` };
  }
  // Match against every project so a session is attributed to its real
  // project even when the scan is limited to one.
  const matcher = createProjectMatcher(registeredProjects(config, null));
  const fingerprint = await matcher.fingerprint;
  if (!dryRun) ensureWatchedSessionSchema(db);
  const scanRunId = randomUUID();
  const counts = emptyCounts();
  const perProject = {};
  const sample = [];
  const files = [];
  for (const root of roots.claude || []) for (const file of await listClaudeTranscripts(root)) files.push({ harness: 'claude-code', file });
  for (const root of roots.codex || []) for (const file of await listCodexTranscripts(root)) files.push({ harness: 'codex', file });

  for (const { harness, file } of files) {
    if (signal?.aborted) break;
    counts.transcripts += 1;
    await yieldToEventLoop();
    let stat;
    try { stat = await fsp.stat(file); } catch { counts.errors += 1; continue; }
    const sourceKey = sourceKeyFor(harness, file);
    const cursor = !force ? getWatchedSessionSource(db, sourceKey) : null;
    const recent = stat.mtimeMs >= Date.parse(now()) - CAPTURE_WINDOW_MS;
    if (recentOnly && !recent) continue;
    const stable = cursor && Number(cursor.size_bytes) === stat.size && Number(cursor.mtime_ms) === Math.trunc(stat.mtimeMs);
    const ready = capture && !dryRun && recent && stable && cursor.outcome === 'recorded' &&
      !hasWatchedCaptureAttempt(db, harness, cursor.session_id, stat.size);
    if (!ready && stable
      && (!String(cursor.outcome).startsWith('no_project') || cursor.outcome === `no_project:${fingerprint}` || !recent)
      && cursor.outcome !== 'error') {
      if (!onlyProject || cursor.project === onlyProject) counts.unchanged += 1;
      continue;
    }
    const remember = (outcome, extra = {}) => {
      if (dryRun) return;
      recordWatchedSessionSource(db, { sourceKey, harness, sizeBytes: stat.size, mtimeMs: stat.mtimeMs, outcome, now: now(), ...extra });
    };
    let read;
    try {
      read = await readTranscript(file, harness, { decide: (cwd) => matcher.match(cwd), attribute: recent ? matcher.attribute : null, signal });
    } catch (error) {
      counts.errors += 1;
      log(`[session-watch] could not read a ${harness} transcript: ${String(error?.code || error?.message || error).slice(0, 120)}`);
      remember('error');
      continue;
    }
    if (!read.summary) {
      if (read.reason === 'cancelled') break;
      if (read.reason === 'subagent') { counts.skippedSubagent += 1; remember('subagent'); continue; }
      if (read.reason === 'orbit_launched') {
        const row = findQueueRowForEvidence(db, null, read.launch);
        if (row) counts.skippedOrbitLaunched += 1;
        else counts.skippedOrbitLaunchedUnmatched += 1;
        remember(row ? 'orbit_launched' : 'orbit_launched_unmatched');
        continue;
      }
      counts.noProject += 1;
      remember(`no_project:${fingerprint}`);
      continue;
    }
    const { summary, decision } = read;
    if (onlyProject && decision.slug !== onlyProject) {
      counts.otherProject += 1;
      continue;
    }
    counts.sessionsFound += 1;
    const tally = perProject[decision.slug] ||= { found: 0, recorded: 0, updated: 0, skippedOrbitLaunched: 0 };
    tally.found += 1;
    if (summary.subagent) {
      counts.skippedSubagent += 1;
      remember('subagent', { project: decision.slug, sessionId: summary.sessionId });
      continue;
    }
    const evidence = orbitLaunchEvidence([...summary.firstPrompts]);
    if (evidence) {
      const row = findQueueRowForEvidence(db, decision.slug, evidence);
      if (row) counts.skippedOrbitLaunched += 1;
      else counts.skippedOrbitLaunchedUnmatched += 1;
      tally.skippedOrbitLaunched += 1;
      remember(row ? 'orbit_launched' : 'orbit_launched_unmatched', { project: decision.slug, sessionId: summary.sessionId });
      continue;
    }
    if (!summary.promptCount) {
      counts.skippedNoPrompt += 1;
      remember('no_prompt', { project: decision.slug, sessionId: summary.sessionId });
      continue;
    }
    if (ready && !signal?.aborted) {
      // A writer may have appended while the scan was reading.
      const after = await fsp.stat(file).catch(() => null);
      if (after?.size === stat.size && Math.trunc(after.mtimeMs) === Math.trunc(stat.mtimeMs)) {
        await capture({ project: decision.slug, harness, sessionId: scrubWatchedSessionText(summary.sessionId, { max: 120 }).text, size: stat.size,
          text: summary.captureText, secret: summary.captureSecret, commitCandidates: [...summary.commitCandidates] });
      }
    }
    const record = buildWatchedSessionRecord(summary, decision.slug);
    counts.secretsRedacted += record.secretsRedacted;
    const existed = Boolean(getWatchedSession(db, decision.slug, harness, record.sessionId));
    if (!dryRun) {
      upsertWatchedSession(db, { ...record, scanRunId, now: now() });
      remember('recorded', { project: decision.slug, sessionId: record.sessionId });
    }
    if (existed) { counts.updated += 1; tally.updated += 1; } else { counts.recorded += 1; tally.recorded += 1; }
    if (sample.length < examples) sample.push({ ...record, attribution: decision.via });
  }
  return {
    ok: true,
    outcome: signal?.aborted ? 'cancelled' : 'ok',
    dryRun: Boolean(dryRun),
    ...(onlyProject ? { project: onlyProject } : {}),
    scanRunId,
    roots,
    counts,
    perProject,
    examples: sample,
  };
}

/** One scan at a time; a second caller joins the running one. */
export function startWatchedSessionScan(options = {}) {
  if (activeScan) return { started: false, alreadyRunning: true, promise: activeScan };
  const promise = scanWatchedSessions(options).finally(() => { activeScan = null; });
  activeScan = promise;
  return { started: true, alreadyRunning: false, promise };
}

export function isWatchedSessionScanRunning() {
  return Boolean(activeScan);
}
