import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from './instrumented-child-process.js';
import { loadConfig } from './config.js';
import { queueDb } from './paths.js';
import { getDatabase } from './db-driver.js';
import {
  isCompletionLogOnlyCommit,
  resolveNonLogAttributedCommit,
} from './queue-finalization.js';
import { readCompletionLog } from './completion-log.js';

const LOG_GAP_MOJIBAKE_RE = /â|Ã|ï¸|�/;
const COMMITISH_RE = /^[0-9a-f]{7,40}$/i;

function openReadonlyDb(dbPath) {
  const db = getDatabase(dbPath, { readonly: true });
  try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* best-effort */ }
  return db;
}

function normalizePromptNumber(value) {
  return String(value || '').replace(/^#/, '').trim().toLowerCase();
}

function parsePromptNumber(content) {
  const firstLine = String(content || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  const match = firstLine.match(/(?:^|\b)Prompt\s+#(\d+[a-z]*)/i) || firstLine.match(/#(\d+[a-z]*)/i);
  return match ? normalizePromptNumber(match[1]) : null;
}

function promptTitle(content) {
  return String(content || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '(untitled)';
}

function normalizeStatus(value) {
  const text = String(value || '').toLowerCase();
  if (/✅|âœ…|shipped|completed/.test(text)) return 'completed';
  if (/⚠|âš|partial|needs input/.test(text)) return 'partial';
  if (/❌|âŒ|failed|failure/.test(text)) return 'failed';
  return null;
}

function containsMojibake(value) {
  return LOG_GAP_MOJIBAKE_RE.test(String(value || ''));
}

function parseCompactRows(content, source) {
  const entries = new Map();
  const rowRe = /^\|\s*#(\d+[a-z]*)\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*$/gim;
  let match;
  while ((match = rowRe.exec(String(content || ''))) !== null) {
    const number = normalizePromptNumber(match[1]);
    const raw = match[0];
    if (!number) continue;
    entries.set(number, {
      number,
      status: normalizeStatus(match[2]),
      description: match[3].trim(),
      commit: match[4].trim(),
      date: match[5].trim(),
      source,
      garbled: containsMojibake(raw),
    });
  }
  return entries;
}

function parseFullBlocks(content, source) {
  const entries = new Map();
  const normalized = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const headingRe = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+[a-z]*)[^\n]*$/gim;
  const matches = [...normalized.matchAll(headingRe)];
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index];
    const start = match.index;
    const end = index + 1 < matches.length ? matches[index + 1].index : normalized.length;
    const block = normalized.slice(start, end);
    const number = normalizePromptNumber(match[1]);
    if (!number) continue;
    entries.set(number, {
      number,
      status: normalizeStatus(block.match(/^\*\*Status:\*\*\s*([^\n]+)/im)?.[1]),
      description: block.match(/^\*\*Description:\*\*\s*([^\n]+)/im)?.[1]?.trim()
        || match[0].match(/#\d+[a-z]*\s*(?:—|-|:)\s*(.+)$/i)?.[1]?.trim()
        || '',
      commit: block.match(/^\*\*Commit:\*\*\s*([^\n]+)/im)?.[1]?.trim() || '',
      date: block.match(/^\*\*Date:\*\*\s*([^\n]+)/im)?.[1]?.trim() || '',
      source,
      garbled: containsMojibake(block),
    });
  }
  return entries;
}

export function readCompletionLogEntries(project) {
  const logPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');
  const entries = new Map();
  for (const file of readCompletionLog(logPath).existingFiles) {
    const parsedSets = [parseFullBlocks(file.content, file.path), parseCompactRows(file.content, file.path)];
    for (const parsed of parsedSets) {
      for (const [number, entry] of parsed) {
        const prior = entries.get(number);
        entries.set(number, prior ? { ...entry, garbled: prior.garbled || entry.garbled } : entry);
      }
    }
  }

  return entries;
}

function runGit(projectPath, args, timeout = 15000) {
  const res = spawnSync('git', args, {
    cwd: projectPath,
    encoding: 'utf8',
    timeout,
    maxBuffer: 100 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    ...(process.platform === 'win32' && { windowsHide: true }),
  });
  if (res.status !== 0) return '';
  return res.stdout || '';
}

function readGitHistory(projectPath, { since = null, maxCommits = null } = {}) {
  if (!projectPath || !existsSync(join(projectPath, '.git'))) return [];
  const args = ['log', '--no-merges'];
  if (since) args.push(`--since=${since}`);
  if (Number(maxCommits) > 0) args.push('-n', String(Math.floor(Number(maxCommits))));
  args.push('--name-only', '--format=%x1e%H%x1f%h%x1f%cI%x1f%s');
  const out = runGit(projectPath, args, 30000);
  const commits = [];
  for (const rec of out.split('\x1e')) {
    const lines = rec.replace(/^[\s\r\n]+/, '').split(/\r?\n/);
    const meta = lines.shift() || '';
    if (!meta.trim()) continue;
    const [hash = '', shortHash = '', committedAt = '', message = ''] = meta.split('\x1f');
    if (!hash.trim()) continue;
    commits.push({
      hash: hash.trim(),
      shortHash: shortHash.trim() || hash.trim().slice(0, 8),
      committedAt: committedAt.trim(),
      message: message.trim(),
      files: lines.map(file => file.trim()).filter(Boolean),
    });
  }
  return commits;
}

function hydrateCommitFiles(projectPath, commit, cache) {
  if (!commit?.hash) return commit;
  if (Array.isArray(commit.files)) return commit;
  const key = commit.hash.toLowerCase();
  if (!cache.has(key)) {
    const out = runGit(projectPath, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit.hash], 8000);
    cache.set(key, out.trim().split(/\r?\n/).map(file => file.trim()).filter(Boolean));
  }
  return { ...commit, files: cache.get(key) };
}

function sameCommitHash(a, b) {
  const left = String(a || '').trim().toLowerCase();
  const right = String(b || '').trim().toLowerCase();
  return !!left && !!right && (left === right || left.startsWith(right) || right.startsWith(left));
}

function findCommit(commits, hash) {
  const value = String(hash || '').trim().toLowerCase();
  if (!COMMITISH_RE.test(value)) return null;
  return commits.find(commit => sameCommitHash(commit.hash, value) || sameCommitHash(commit.shortHash, value)) || null;
}

function promptTagRegex(promptNumber) {
  const label = normalizePromptNumber(promptNumber);
  if (!label) return null;
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\W)(?:Prompt\\s*#|prompt\\s*#|#)${escaped}(?![a-z\\d])`, 'i');
}

function foreignTagNumber(message, promptNumber) {
  const current = normalizePromptNumber(promptNumber);
  const match = String(message || '').match(/(?:^|\W)(?:Prompt\s*#|#)(\d+[a-z]*)(?![a-z\d])/i);
  if (!match) return null;
  const found = normalizePromptNumber(match[1]);
  return found && found !== current ? found : null;
}

function toIsoMaybe(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  return /Z|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`;
}

function timeMs(value) {
  const ms = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function rowWindow(row) {
  const startIso = toIsoMaybe(row.started_at);
  const endIso = toIsoMaybe(row.completed_at);
  const start = timeMs(startIso);
  const end = timeMs(endIso);
  return {
    startIso,
    start,
    end: end == null ? null : end + 5 * 60_000,
  };
}

function sortRowsMostRecentFirst(a, b) {
  const at = timeMs(toIsoMaybe(a.completedAt)) || 0;
  const bt = timeMs(toIsoMaybe(b.completedAt)) || 0;
  if (bt !== at) return bt - at;
  return Number(b.queueRowId || 0) - Number(a.queueRowId || 0);
}

function uniqueCommits(commits) {
  const seen = new Set();
  const out = [];
  for (const commit of commits) {
    const key = String(commit?.hash || '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(commit);
  }
  return out;
}

function rowToItem({ row, projectSlug, projectName, promptNumber, classification, commit, source, logEntry, evidenceCategory, evidence }) {
  return {
    project: projectSlug,
    projectName,
    queueRowId: row.id,
    promptNumber,
    classification,
    commit: commit || 'none',
    source: source || 'none',
    log: logEntry ? (logEntry.garbled ? 'garbled' : 'present') : 'missing',
    evidenceCategory: evidenceCategory || null,
    evidence,
    completedAt: row.completed_at || null,
    title: promptTitle(row.content),
  };
}

function buildClaimPredicate(logEntries, currentPromptNumber) {
  const current = normalizePromptNumber(currentPromptNumber);
  const byHash = new Map();
  for (const [number, entry] of logEntries) {
    const hash = String(entry?.commit || '').trim().toLowerCase();
    if (!COMMITISH_RE.test(hash)) continue;
    const short = hash.slice(0, 8);
    if (!byHash.has(short)) byHash.set(short, new Set());
    byHash.get(short).add(normalizePromptNumber(number));
  }
  return (hash) => {
    const owners = byHash.get(String(hash || '').trim().toLowerCase().slice(0, 8));
    if (!owners) return false;
    for (const owner of owners) if (owner && owner !== current) return true;
    return false;
  };
}

function classifyRow({ row, project, slug, logEntries, commits, filesCache, knownPromptNumbers }) {
  const promptNumber = normalizePromptNumber(row.prompt_number) || parsePromptNumber(row.content) || `row-${row.id}`;
  const logEntry = logEntries.get(promptNumber) || null;
  const tagRe = promptTagRegex(promptNumber);
  const window = rowWindow(row);
  const isTagOwnerKnown = (num) => knownPromptNumbers.has(normalizePromptNumber(num));
  const isClaimedByOther = buildClaimPredicate(logEntries, promptNumber);

  const tagged = tagRe
    ? commits.filter(commit => tagRe.test(String(commit.message || '')))
    : [];
  const hydratedTagged = tagged.map(commit => hydrateCommitFiles(project.path, commit, filesCache));
  const logCommit = findCommit(commits, logEntry?.commit);
  const hydratedLogCommit = logCommit ? hydrateCommitFiles(project.path, logCommit, filesCache) : null;

  const directAttributionCommits = uniqueCommits([
    ...hydratedTagged,
    ...(hydratedLogCommit ? [hydratedLogCommit] : []),
  ]);
  let ambiguousWindow = false;
  let hydratedWindow = [];
  let realWindow = [];
  let attributionCommits = directAttributionCommits;
  let resolved = resolveNonLogAttributedCommit({
    promptNumber,
    confirmed: hydratedLogCommit ? { hash: hydratedLogCommit.hash } : null,
    recentCommits: directAttributionCommits,
    spawnTimeIso: window.startIso,
    isClaimedByOther,
    isTagOwnerKnown,
  });

  if (!resolved.hash) {
    const windowCommits = commits.filter(commit => {
      if (window.start == null || window.end == null) return false;
      const t = timeMs(commit.committedAt);
      if (t == null || t < window.start || t > window.end) return false;
      const foreign = foreignTagNumber(commit.message, promptNumber);
      return !(foreign && isTagOwnerKnown(foreign));
    });
    hydratedWindow = windowCommits.map(commit => hydrateCommitFiles(project.path, commit, filesCache));
    realWindow = hydratedWindow.filter(commit => !isCompletionLogOnlyCommit(commit));
    ambiguousWindow = realWindow.length > 1;
    attributionCommits = uniqueCommits([
      ...directAttributionCommits,
      ...(ambiguousWindow ? [] : hydratedWindow),
    ]);
    resolved = ambiguousWindow
      ? { hash: null, source: 'none', logOnlyCommits: attributionCommits.filter(commit => isCompletionLogOnlyCommit(commit)) }
      : resolveNonLogAttributedCommit({
          promptNumber,
          confirmed: hydratedLogCommit ? { hash: hydratedLogCommit.hash } : null,
          recentCommits: attributionCommits,
          spawnTimeIso: window.startIso,
          isClaimedByOther,
          isTagOwnerKnown,
        });
  }

  const resolvedCommit = resolved.hash
    ? hydrateCommitFiles(project.path, findCommit(commits, resolved.hash) || { hash: resolved.hash }, filesCache)
    : null;

  if (resolvedCommit && !isCompletionLogOnlyCommit(resolvedCommit)) {
    const classification = !logEntry || logEntry.garbled ? 'LOG-GAP' : 'SHIPPED';
    return rowToItem({
      row,
      projectSlug: slug,
      projectName: project.display_name || slug,
      promptNumber,
      classification,
      commit: resolvedCommit.shortHash || resolvedCommit.hash.slice(0, 8),
      source: resolved.source,
      logEntry,
      evidence: `${resolved.source}; ${logEntry ? (logEntry.garbled ? 'log garbled' : 'log present') : 'missing from log'}`,
    });
  }

  const logOnlyCommits = uniqueCommits([
    ...(resolved.logOnlyCommits || []),
    ...hydratedTagged.filter(commit => isCompletionLogOnlyCommit(commit)),
    ...hydratedWindow.filter(commit => isCompletionLogOnlyCommit(commit)),
    ...(hydratedLogCommit && isCompletionLogOnlyCommit(hydratedLogCommit) ? [hydratedLogCommit] : []),
  ]);
  let evidenceCategory = 'no-commit';
  let evidence = 'no matching real git commit';
  let commit = 'none';

  if (ambiguousWindow) {
    evidenceCategory = 'ambiguous-run-window';
    evidence = `no unambiguous real git commit (ambiguous-run-window:${realWindow.length})`;
  } else if (logOnlyCommits.length > 0) {
    evidenceCategory = 'log-only-commit';
    commit = logOnlyCommits[0].shortHash || logOnlyCommits[0].hash.slice(0, 8);
    evidence = 'matching commit is log-only/empty';
  }

  return rowToItem({
    row,
    projectSlug: slug,
    projectName: project.display_name || slug,
    promptNumber,
    classification: 'GHOST',
    commit,
    source: 'none',
    logEntry,
    evidenceCategory,
    evidence,
  });
}

export function classifyProject(slug, options = {}) {
  const config = options.config || loadConfig();
  const project = config.projects?.[slug];
  if (!project) throw new Error(`Unknown project: ${slug}`);

  const ownDb = !options.db;
  const db = options.db || openReadonlyDb(options.queueDbPath || queueDb);

  // Optional bounding (used by the queue/all ledger-badge path): only classify prompts
  // and scan git history within the recent window, so a project with thousands of
  // completed rows (e.g. orbit) doesn't trigger a multi-second full-history git scan.
  // When unset (e.g. the standalone audit dry-run), behaviour is unchanged — full history.
  const maxHistoryDays = Number(options.maxHistoryDays) > 0 ? Number(options.maxHistoryDays) : null;
  const maxCommits = Number(options.maxCommits) > 0 ? Number(options.maxCommits) : null;
  const sinceFloorMs = maxHistoryDays != null ? Date.now() - maxHistoryDays * 24 * 60 * 60 * 1000 : null;
  const sinceFloorIso = sinceFloorMs != null ? new Date(sinceFloorMs).toISOString() : null;

  try {
    const rows = sinceFloorIso
      ? db.prepare(`
          SELECT id, project, content, prompt_number, status, created_at, started_at, completed_at
            FROM prompts
           WHERE project = ?
             AND status = 'completed'
             AND datetime(COALESCE(completed_at, created_at)) >= datetime(?)
           ORDER BY datetime(COALESCE(completed_at, created_at)) DESC, id DESC
        `).all(slug, sinceFloorIso)
      : db.prepare(`
          SELECT id, project, content, prompt_number, status, created_at, started_at, completed_at
            FROM prompts
           WHERE project = ?
             AND status = 'completed'
           ORDER BY datetime(COALESCE(completed_at, created_at)) DESC, id DESC
        `).all(slug);
    const allNumbers = db.prepare(`
      SELECT prompt_number, content
        FROM prompts
       WHERE project = ?
    `).all(slug);
    const knownPromptNumbers = new Set(allNumbers
      .map(row => normalizePromptNumber(row.prompt_number) || parsePromptNumber(row.content))
      .filter(Boolean));
    const logEntries = readCompletionLogEntries(project);
    const earliestMs = rows.reduce((min, row) => {
      const window = rowWindow(row);
      return window.start == null ? min : Math.min(min, window.start);
    }, Number.POSITIVE_INFINITY);
    let sinceMs = Number.isFinite(earliestMs) ? Math.max(0, earliestMs - 24 * 60 * 60 * 1000) : null;
    if (sinceFloorMs != null) sinceMs = sinceMs == null ? sinceFloorMs : Math.max(sinceMs, sinceFloorMs);
    const since = sinceMs != null ? new Date(sinceMs).toISOString() : null;
    const commits = readGitHistory(project.path, { since, maxCommits });
    const filesCache = new Map();
    const shipped = [];
    const logGap = [];
    const ghost = [];

    for (const row of rows) {
      const item = classifyRow({ row, project, slug, logEntries, commits, filesCache, knownPromptNumbers });
      if (item.classification === 'SHIPPED') shipped.push(item);
      else if (item.classification === 'LOG-GAP') logGap.push(item);
      else ghost.push(item);
    }

    for (const list of [shipped, logGap, ghost]) list.sort(sortRowsMostRecentFirst);
    return {
      slug,
      project: project.display_name || slug,
      path: project.path,
      counts: { rows: rows.length, shipped: shipped.length, logGap: logGap.length, ghost: ghost.length },
      shipped,
      logGap,
      ghost,
    };
  } finally {
    if (ownDb) db.close();
  }
}

export function classifyAllProjects(options = {}) {
  const config = options.config || loadConfig();
  const ownDb = !options.db;
  const db = options.db || openReadonlyDb(options.queueDbPath || queueDb);
  try {
    return Object.keys(config.projects || {})
      .sort((a, b) => a.localeCompare(b))
      .map(slug => classifyProject(slug, { ...options, config, db }));
  } finally {
    if (ownDb) db.close();
  }
}

function mdEscape(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function detailRow(item, includeCategory = false) {
  const cells = [
    item.projectName,
    `#${item.promptNumber}`,
    `q${item.queueRowId}`,
    item.completedAt || '',
    item.commit || 'none',
  ];
  if (includeCategory) cells.push(item.evidenceCategory || '');
  cells.push(item.log || '', item.evidence || '', item.title || '');
  return `| ${cells.map(mdEscape).join(' | ')} |`;
}

export function buildClassificationDryRunReport(results, options = {}) {
  const date = options.date || new Date().toISOString().slice(0, 10);
  const allLogGap = results.flatMap(result => result.logGap).sort(sortRowsMostRecentFirst);
  const allGhost = results.flatMap(result => result.ghost).sort(sortRowsMostRecentFirst);
  const lookup = new Map();
  for (const result of results) {
    for (const item of [...result.shipped, ...result.logGap, ...result.ghost]) {
      lookup.set(`${item.project}:${item.promptNumber}`, item);
    }
  }
  const spotChecks = [
    ['orbit', '3219', 'SHIPPED'],
    ['danceos', '287', 'GHOST'],
    ['danceos', '288', 'GHOST'],
    ['danceos', '289', 'GHOST'],
    ['imagestudio', '236', 'LOG-GAP'],
  ].map(([slug, number, expected]) => {
    const item = lookup.get(`${slug}:${number}`);
    const actual = item?.classification || 'MISSING';
    return `| ${slug} | #${number} | ${expected} | ${actual} | ${actual === expected ? 'agree' : 'mismatch'} |`;
  });

  const lines = [
    '# Audit #3219 — Completion Classifier Dry Run',
    `**Date:** ${date}`,
    '**Status:** Read-only classification report',
    '',
    '## Summary',
    'Classifier scanned every completed queue.db row for every registered project. SHIPPED rows are counted only; LOG-GAP and GHOST rows are detailed below.',
    '',
    '| Project | Slug | Rows | SHIPPED | LOG-GAP | GHOST |',
    '| --- | --- | ---: | ---: | ---: | ---: |',
    ...results.map(result => `| ${mdEscape(result.project)} | ${mdEscape(result.slug)} | ${result.counts.rows} | ${result.counts.shipped} | ${result.counts.logGap} | ${result.counts.ghost} |`),
    '',
    '## Spot Checks',
    '| Project | Prompt | Expected | Actual | Result |',
    '| --- | --- | --- | --- | --- |',
    ...spotChecks,
    '',
    '## LOG-GAP Rows',
    '| Project | Prompt | Queue Row | Completed At | Commit | Log | Evidence | Title |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...(allLogGap.length ? allLogGap.map(item => detailRow(item, false)) : ['| none |  |  |  |  |  |  |  |']),
    '',
    '## GHOST Rows',
    '| Project | Prompt | Queue Row | Completed At | Commit | Evidence Category | Log | Evidence | Title |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...(allGhost.length ? allGhost.map(item => detailRow(item, true)) : ['| none |  |  |  |  |  |  |  |  |']),
    '',
    '## Determinism',
    'The report intentionally omits wall-clock timestamps and volatile runtime data so repeated dry-runs over unchanged inputs produce identical output.',
    '',
  ];
  return lines.join('\n');
}

export function writeClassificationDryRunReport(reportPath, options = {}) {
  const results = classifyAllProjects(options);
  const report = buildClassificationDryRunReport(results, options);
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, report, 'utf8');
  return { reportPath, results, report };
}
