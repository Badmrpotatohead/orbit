// Orbit Memtrace preflight — runs an impact check against an indexed Memtrace
// repo whenever a prompt is queued, and persists the result on the queue row.
//
// Backend only — UI is a follow-up. See prompt #1632 for context.

import { existsSync, statSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { beginMemtraceActivity } from './memtrace-activity.js';
import { parseImpactPayload, impactRiskFromPayload } from './memtrace-impact.js';
import { parseCoordinatorPrompt } from './coordinator-prompt-parser.js';

const DEFAULT_PREFLIGHT_TIMEOUT_MS = 30_000;
const SLOW_OK_THRESHOLD_MS = 5_000;
const SLOW_PREFLIGHT_WARNING = 'Memtrace answered too slowly (busy indexing) — analysis skipped.';
const SECONDARY_TOOL_MIN_REMAINING_MS = 3_000;
const MAX_LIKELY_FILES = 8;
const MAX_LIKELY_SYMBOLS = 8;
const MAX_COMMUNITIES = 3;
const MIN_SCORE = 0.04;
const SUMMARY_MAX_CHARS = 200;
const STALE_RATIO_THRESHOLD = 0.25;
const STALE_COUNT_THRESHOLD = 2;
const QUERY_MAX_CHARS = 500;

// Code Impact v2 (Memtrace 0.8.55): real blast radius via /api/impact on the top
// candidate symbols find_code surfaced. Strictly best-effort within the preflight
// budget — if impact can't be computed, we keep the find_code result (v2 >= v1).
const MAX_IMPACT_SYMBOLS = 3;
const IMPACT_CALL_TIMEOUT_MS = DEFAULT_PREFLIGHT_TIMEOUT_MS;
const IMPACT_MIN_REMAINING_MS = 3_000;   // don't start impact with less budget than this
const IMPACT_PER_CALL_MIN_MS = 1_500;    // margin left before the hard preflight abort
const MAX_IMPACTED_FILES = 12;
const BLAST_RISK_HIGH = 20;              // impacted-symbol count → high
const BLAST_RISK_MEDIUM = 6;             // → medium
const MAX_GOVERNANCE_SYMBOLS = 2;
const GOVERNANCE_CALL_TIMEOUT_MS = 3_000;
const GOVERNANCE_MIN_REMAINING_MS = 4_000;

// Files where any single-file match should bump risk to medium and 2+ matches to high.
// Mirrors prompt #1614 + the explicit list called out in #1632.
const PROTECTED_LIKELY_FILES = new Set([
  'src/server.js',
  'src/dashboard.html',
  'src/queue.js',
  'electron/main.js',
  'electron/preload.cjs',
  'completion_log.md',
  'claude.md',
]);

// Files in context/ are append-only protected too.
function isProtectedLikelyFile(relPath) {
  const lower = String(relPath || '').toLowerCase().replace(/\\/g, '/');
  if (PROTECTED_LIKELY_FILES.has(lower)) return true;
  if (lower === 'context/roadmap.md' || lower === 'context/backlog.md') return true;
  if (lower === 'context/business-model.md' || lower === 'context/plugin-ecosystem.md') return true;
  return false;
}

function clampSummary(text) {
  const s = String(text || '');
  if (s.length <= SUMMARY_MAX_CHARS) return s;
  return s.slice(0, SUMMARY_MAX_CHARS - 1) + '…';
}

function unavailableResult(warnings, repoId = null) {
  return {
    status: 'unavailable',
    repoId,
    likelyFiles: [],
    likelySymbols: [],
    communities: [],
    governingDecisions: [],
    blastRadius: null,
    impactedFiles: [],
    risk: 'unknown',
    warnings: Array.isArray(warnings) ? warnings.slice(0, 8) : [],
    summary: '',
  };
}

function parseToolPayload(result) {
  if (!result) return null;
  if (result.error) return null;
  if (Array.isArray(result.content)) {
    const text = result.content.map(part => part?.text || '').filter(Boolean).join('\n').trim();
    if (!text) return result;
    try { return JSON.parse(text); } catch { return null; }
  }
  return result;
}

async function fetchReposViaHttpFallback(proxy, { signal = null, log = () => {}, timeoutMs = 5_000 } = {}) {
  if (typeof proxy?.getReposViaHttpFallback !== 'function') return null;
  try {
    return await proxy.getReposViaHttpFallback({ signal, timeoutMs });
  } catch (err) {
    log(`[memtrace-preflight] HTTP repo fallback failed: ${err.message}`);
    return null;
  }
}

function parseTimeoutMs(value) {
  const timeoutMs = Number(value);
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(1, Math.floor(timeoutMs)) : null;
}

export function resolvePreflightTimeoutMs({ preflightTimeoutMs, settings, totalBudgetMs } = {}) {
  const configured = [
    preflightTimeoutMs,
    settings?.memtracePreflightTimeoutMs,
    process.env.ORBIT_MEMTRACE_PREFLIGHT_TIMEOUT_MS,
    totalBudgetMs,
  ];
  for (const value of configured) {
    const parsed = parseTimeoutMs(value);
    if (parsed != null) return parsed;
  }
  return DEFAULT_PREFLIGHT_TIMEOUT_MS;
}

function isTimeoutReason(value) {
  return /(?:timeout|timed out|too slowly)/i.test(String(value || ''));
}

// Strip routing tags and the [Project] Prompt #N — Title prefix from prompt
// text so the find_code query is about code intent, not metadata.
export function buildPreflightQuery(promptContent) {
  const coordinator = parseCoordinatorPrompt(promptContent);
  if (coordinator?.subtasks?.length) {
    // Coordinator headers are orchestration metadata, not code intent. Analyze
    // the concrete subtask instructions now; per-subtask results are refined as
    // children enter the queue.
    return coordinator.subtasks.map(subtask => subtask.prompt).join('\n').trim().slice(0, QUERY_MAX_CHARS);
  }
  const text = String(promptContent || '');
  const lines = text.split(/\r?\n/);
  const cleaned = [];
  let firstLineDropped = false;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!firstLineDropped) {
      firstLineDropped = true;
      // Drop the title line if it matches `[Project] Prompt #N — Title`
      if (/^\[[^\]]+\]\s*(?:Prompt\s*)?#\S+\s*[—–-]/i.test(trimmed)) continue;
    }
    if (/^(complexity|model|depends_on|coordinator)\s*:/i.test(trimmed)) continue;
    cleaned.push(raw);
  }

  // Find the first non-boilerplate section — prefer content after the first
  // ## Context / ## Task header. If neither exists, just use the cleaned body.
  const joined = cleaned.join('\n');
  const headerMatch = joined.match(/^\s*##\s+(?:Context|Task)\b[^\n]*\n([\s\S]+)$/im);
  const body = headerMatch ? headerMatch[1] : joined;

  return body.trim().slice(0, QUERY_MAX_CHARS);
}

// Repo mapping precedence: explicit memtraceRepoId, exact display name, slug,
// absolute path. Refuses to pick when multiple repos tie at the same precedence.
export function resolveRepoIdFromList(repos, { slug, displayName, projectPath, configuredRepoId }) {
  const list = Array.isArray(repos) ? repos : [];
  const candidates = list
    .map(r => ({
      raw: r,
      repoId: r?.repo_id || r?.repoId || r?.id || null,
      name: r?.name || r?.display_name || null,
      path: r?.path || r?.repo_path || null,
    }))
    .filter(c => c.repoId);

  if (candidates.length === 0) {
    return { repoId: null, ambiguous: false, candidates: [] };
  }

  const normalize = (value) => String(value || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/g, '')
    .toLowerCase();
  // Case-insensitive equality for repo-id / name matching. Configs store
  // capitalized memtraceRepoId values ("Orbit", "BLC") while the daemon reports
  // lowercase repo_ids ("orbit") — exact === never matched (2026-06-03).
  const ciEq = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
  const pathMatchScore = (projectPathValue, repoPathValue) => {
    const projectNorm = normalize(projectPathValue);
    const repoNorm = normalize(repoPathValue);
    if (!projectNorm || !repoNorm) return 0;
    if (projectNorm === repoNorm) return 3;
    if (projectNorm.endsWith(`/${repoNorm}`) || repoNorm.endsWith(`/${projectNorm}`)) return 2;
    return 0;
  };

  const matchExact = (predicate) => candidates.filter(predicate);

  if (projectPath) {
    const wanted = normalize(projectPath);
    const matches = candidates.filter(c => pathMatchScore(wanted, c.path) > 0);
    if (matches.length === 1) return { repoId: matches[0].repoId, ambiguous: false, candidates: [] };
    if (matches.length > 1) {
      const bestScore = Math.max(...matches.map(c => pathMatchScore(wanted, c.path)));
      const best = matches.filter(c => pathMatchScore(wanted, c.path) === bestScore);
      if (best.length === 1) return { repoId: best[0].repoId, ambiguous: false, candidates: [] };
      return { repoId: null, ambiguous: true, candidates: best.map(c => c.repoId) };
    }
  }

  if (configuredRepoId) {
    const matches = matchExact(c => ciEq(c.repoId, configuredRepoId) && pathMatchScore(projectPath, c.path) > 0);
    if (matches.length === 1) return { repoId: matches[0].repoId, ambiguous: false, candidates: [] };
    if (matches.length > 1) {
      return { repoId: null, ambiguous: true, candidates: matches.map(c => c.repoId) };
    }
  }

  if (displayName) {
    const matches = matchExact(c =>
      ciEq(c.repoId, displayName) ||
      ciEq(c.name, displayName),
    );
    if (matches.length === 1) return { repoId: matches[0].repoId, ambiguous: false, candidates: [] };
    if (matches.length > 1) {
      return { repoId: null, ambiguous: true, candidates: matches.map(c => c.repoId) };
    }
  }

  if (slug) {
    const matches = matchExact(c => ciEq(c.repoId, slug) || ciEq(c.name, slug));
    if (matches.length === 1) return { repoId: matches[0].repoId, ambiguous: false, candidates: [] };
    if (matches.length > 1) {
      return { repoId: null, ambiguous: true, candidates: matches.map(c => c.repoId) };
    }
  }

  return { repoId: null, ambiguous: false, candidates: [] };
}

function classifyRisk(likelyFiles) {
  if (!Array.isArray(likelyFiles) || likelyFiles.length === 0) return 'low';
  const protectedHits = likelyFiles.filter(isProtectedLikelyFile).length;
  if (protectedHits >= 2) return 'high';
  if (protectedHits === 1) return 'medium';
  const srcCount = likelyFiles.filter(p => /^src\//i.test(p) || /\\src\\/i.test(p)).length;
  if (srcCount >= 3) return 'medium';
  return 'low';
}

function buildSummary(risk, likelyFiles) {
  if (likelyFiles.length === 0) return 'No strong code matches found.';
  const label = risk.charAt(0).toUpperCase() + risk.slice(1);
  return clampSummary(`${label} impact: touches ${likelyFiles.length} file(s) including ${likelyFiles[0]}.`);
}

const RISK_ORDER = { low: 0, medium: 1, high: 2 };
// Return the higher of two risk labels ('low' | 'medium' | 'high'); ignores nulls.
function maxRisk(a, b) {
  const ra = RISK_ORDER[a] ?? -1;
  const rb = RISK_ORDER[b] ?? -1;
  if (ra < 0 && rb < 0) return 'low';
  return rb > ra ? (b || 'low') : (a || 'low');
}
function capitalize(s) {
  const t = String(s || '');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function extractFileMatches(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.results)) return payload.results;
  if (Array.isArray(payload.matches)) return payload.matches;
  if (Array.isArray(payload.hits)) return payload.hits;
  return [];
}

function normalizeRelPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

function projectFileExists(projectPath, relFile) {
  if (!projectPath || !relFile) return false;
  try {
    const abs = resolvePath(projectPath, relFile);
    return existsSync(abs);
  } catch {
    return false;
  }
}

function collectGovernanceEntries(payload, { source, symbol } = {}) {
  const results = [];
  const seenObjects = new Set();
  const visit = value => {
    if (!value || typeof value !== 'object' || seenObjects.has(value)) return;
    seenObjects.add(value);
    if (String(value.answer || '').toLowerCase() === 'cannot_prove') return;
    const title = value.title || value.guidance || value.text || value.statement || value.decision || value.description || null;
    const decisionId = value.decision_id ?? value.decisionId ?? (value.kind === 'Decision' ? value.id : null);
    if (title || decisionId) {
      results.push({
        title: title ? String(title) : `Decision ${decisionId}`,
        decision_id: decisionId != null ? String(decisionId) : null,
        source,
        symbol,
      });
    }
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object') visit(child);
    }
  };
  visit(payload);
  return results;
}

// Run the preflight against Memtrace. Returns the result object and never
// throws — failures translate into an `unavailable` result.
export async function runPreflight({
  proxy,
  log = () => {},
  projectSlug,
  projectDisplayName,
  projectPath,
  configuredRepoId = null,
  promptContent,
  controller,
  totalBudgetMs = DEFAULT_PREFLIGHT_TIMEOUT_MS,
}) {
  const startedAt = Date.now();
  const remaining = () => Math.max(0, totalBudgetMs - (Date.now() - startedAt));
  const signal = controller?.signal || null;

  if (!proxy) return unavailableResult(['Memtrace proxy not configured.']);

  // Step 0: ensure proxy is initialized + reachable.
  // Use 'get_repos' (NOT 'list_indexed_repositories'): the daemon exposes the
  // repo list via the REST /api/repos endpoint, which the proxy maps to the
  // get_repos builtin. 'list_indexed_repositories' is not a registered daemon
  // tool, so callTool returned { unsupported: true } → an empty repo list →
  // EVERY preflight failed with "repo not mapped" (2026-06-03).
  let listed;
  try {
    const repoListResp = await proxy.callTool('get_repos', {}, { signal });
    if (repoListResp?.unavailable) {
      listed = await fetchReposViaHttpFallback(proxy, { signal, log, timeoutMs: remaining() });
      if (!listed) {
        return unavailableResult(['Memtrace daemon not reachable.']);
      }
    } else {
      listed = parseToolPayload(repoListResp);
    }
  } catch (err) {
    log(`[memtrace-preflight] get_repos failed: ${err.message}`);
    listed = await fetchReposViaHttpFallback(proxy, { signal, log, timeoutMs: remaining() });
    if (!listed) {
      return unavailableResult(['Memtrace daemon unavailable.']);
    }
  }
  if (signal?.aborted) return unavailableResult(['Memtrace preflight aborted.']);

  const repos = Array.isArray(listed)
    ? listed
    : (Array.isArray(listed?.repositories) ? listed.repositories : []);

  const mapping = resolveRepoIdFromList(repos, {
    slug: projectSlug,
    displayName: projectDisplayName,
    projectPath,
    configuredRepoId,
  });

  if (!mapping.repoId) {
    if (mapping.ambiguous) {
      return unavailableResult([`Memtrace repo not mapped — candidates: ${mapping.candidates.join(', ')}`]);
    }
    return unavailableResult(['Memtrace repo not mapped — no matching indexed repository.']);
  }

  if (remaining() <= 0) return unavailableResult(['Memtrace preflight exceeded budget before search.'], mapping.repoId);

  // Step 1: find_code.
  const query = buildPreflightQuery(promptContent);
  if (!query) {
    return {
      status: 'ready',
      repoId: mapping.repoId,
      likelyFiles: [],
      likelySymbols: [],
      communities: [],
      governingDecisions: [],
      blastRadius: null,
      impactedFiles: [],
      risk: 'low',
      warnings: [],
      summary: 'No strong code matches found.',
    };
  }

  let searchPayload;
  try {
    const searchResp = await proxy.search({
      query,
      limit: 24,
      repo_id: mapping.repoId,
      signal,
      timeoutMs: Math.max(1, remaining()),
    });
    if (searchResp?.unavailable) {
      const reason = searchResp.reason || searchResp.error || 'unknown';
      return unavailableResult([isTimeoutReason(reason) ? SLOW_PREFLIGHT_WARNING : `Memtrace search unavailable: ${reason}.`], mapping.repoId);
    }
    searchPayload = parseToolPayload(searchResp);
  } catch (err) {
    log(`[memtrace-preflight] find_code failed: ${err.message}`);
    return unavailableResult([isTimeoutReason(err.message) ? SLOW_PREFLIGHT_WARNING : `Memtrace search failed: ${err.message}`], mapping.repoId);
  }
  if (signal?.aborted) return unavailableResult(['Memtrace preflight aborted.'], mapping.repoId);

  // proxy.search() returns a DIGESTED { likelyFiles, likelySymbols } (already
  // relevance-ordered by the daemon), NOT raw scored match objects.
  // extractFileMatches() + the old score loop expected a {results|matches|hits}/
  // array shape the proxy never produces, so it always saw 0 matches and bailed to
  // 'unavailable' — the Code Impact Check never returned a real result even after
  // the repo mapped (2026-06-03). Consume the proxy's actual output directly.
  const sortedFiles = [...new Set(
    (Array.isArray(searchPayload?.likelyFiles) ? searchPayload.likelyFiles : [])
      .map(f => normalizeRelPath(f))
      .filter(Boolean),
  )];
  const sortedSymbols = [];
  const seenSymbols = new Set();
  for (const symbol of Array.isArray(searchPayload?.likelySymbols) ? searchPayload.likelySymbols : []) {
    if (sortedSymbols.length >= MAX_LIKELY_SYMBOLS) break;
    const name = typeof symbol === 'string' ? symbol : (typeof symbol?.name === 'string' ? symbol.name : '');
    const rawFile = typeof symbol === 'object' && symbol ? symbol.file : '';
    const file = rawFile ? resolvePath(projectPath || process.cwd(), rawFile) : '';
    if (!file || !name) continue;
    const key = `${normalizeRelPath(file).toLowerCase()}\0${name}`;
    if (seenSymbols.has(key)) continue;
    seenSymbols.add(key);
    const symbolId = typeof symbol === 'object' && symbol
      ? (symbol.symbol_id ?? symbol.symbolId ?? symbol.node_id ?? symbol.nodeId ?? symbol.id ?? null)
      : null;
    sortedSymbols.push({ file, name, ...(symbolId != null ? { symbol_id: String(symbolId) } : {}) });
  }

  // No matches for THIS prompt's query is a low-impact result, not a failure —
  // an empty search ≠ a missing index (the old code conflated the two).
  if (sortedFiles.length === 0 && sortedSymbols.length === 0) {
    return {
      status: 'ready',
      repoId: mapping.repoId,
      likelyFiles: [],
      likelySymbols: [],
      communities: [],
      governingDecisions: [],
      blastRadius: null,
      impactedFiles: [],
      risk: 'low',
      warnings: [],
      summary: 'No strong code matches found.',
    };
  }

  // Step 3: validate file paths.
  const warnings = [];
  const validated = [];
  let staleCount = 0;
  for (const file of sortedFiles) {
    if (validated.length >= MAX_LIKELY_FILES) break;
    if (projectFileExists(projectPath, file)) {
      validated.push(file);
    } else {
      staleCount++;
    }
  }
  const totalCount = sortedFiles.length;
  if (totalCount >= STALE_COUNT_THRESHOLD && staleCount >= STALE_COUNT_THRESHOLD &&
      staleCount / totalCount > STALE_RATIO_THRESHOLD) {
    warnings.push('Memtrace index may be stale — consider running memtrace index');
  }

  // Step 4: try a secondary tool for communities only if we have time.
  let communities = [];
  if (remaining() > SECONDARY_TOOL_MIN_REMAINING_MS && !signal?.aborted) {
    try {
      const blastResp = await proxy.callTool('list_communities', { repo_id: mapping.repoId, limit: MAX_COMMUNITIES }, { signal, timeoutMs: Math.max(1, remaining()) });
      if (blastResp?.unavailable === true) {
        warnings.push('Memtrace daemon does not advertise list_communities — community context skipped.');
      } else {
        const blastPayload = parseToolPayload(blastResp);
        const list = Array.isArray(blastPayload)
          ? blastPayload
          : (Array.isArray(blastPayload?.communities) ? blastPayload.communities : []);
        communities = list.slice(0, MAX_COMMUNITIES).map(c => String(c?.name || c?.label || c?.id || '')).filter(Boolean);
      }
    } catch (err) {
      log('[memtrace-preflight] list_communities failed: ' + err.message);
      warnings.push('Memtrace daemon does not advertise list_communities — community context skipped.');
    }
  }

  // Step 4b: REAL blast radius (Memtrace 0.8.55 GET /api/impact) on the top
  // candidate symbols find_code surfaced. This is the difference between guessing
  // "files the prompt mentions" and knowing "what actually breaks if you change
  // this". Strictly best-effort within the remaining budget; on pending/unavailable
  // we keep the find_code result untouched (v2 is never worse than v1).
  let blastRadius = null;
  let impactedFiles = [];
  let impactRisk = null;
  if (typeof proxy.getImpact === 'function' && sortedSymbols.length > 0
      && remaining() > IMPACT_MIN_REMAINING_MS && !signal?.aborted) {
    const impactedSymbolKeys = new Set();
    const impactedFileSet = new Set();
    let anyComputed = false;
    let anyPending = false;
    let anyTimedOut = false;
    let payloadRisk = null;
    for (const sym of sortedSymbols.slice(0, MAX_IMPACT_SYMBOLS)) {
      if (remaining() < IMPACT_PER_CALL_MIN_MS || signal?.aborted) break;
      let resp;
      try {
        resp = await proxy.getImpact({
          symbol: sym.name,
          repo_id: mapping.repoId,
          file_path: sym.file,
          signal,
          timeoutMs: Math.min(IMPACT_CALL_TIMEOUT_MS, Math.max(1_000, remaining() - IMPACT_PER_CALL_MIN_MS)),
        });
      } catch (err) {
        log('[memtrace-preflight] get_impact failed for ' + sym.name + ': ' + err.message);
        continue;
      }
      if (!resp?.ok) {
        if (isTimeoutReason(resp?.error || resp?.reason)) anyTimedOut = true;
        continue;
      }
      const parsed = parseImpactPayload(resp.data);
      if (parsed.state === 'pending') { anyPending = true; continue; }
      if (parsed.state !== 'ok') continue; // notFound / unsupported → nothing to add
      anyComputed = true;
      payloadRisk = maxRisk(payloadRisk || 'low', impactRiskFromPayload(resp.data) || 'low');
      for (const s of parsed.symbols) impactedSymbolKeys.add(s.key);
      for (const f of parsed.files) if (f) impactedFileSet.add(f);
    }
    if (anyComputed) {
      blastRadius = impactedSymbolKeys.size;
      impactedFiles = [...impactedFileSet].slice(0, MAX_IMPACTED_FILES);
      impactRisk = maxRisk(
        payloadRisk,
        blastRadius >= BLAST_RISK_HIGH ? 'high' : blastRadius >= BLAST_RISK_MEDIUM ? 'medium' : 'low',
      );
    } else if (anyPending) {
      warnings.push('Blast radius still computing — Memtrace is warming its index.');
    }
    if (anyTimedOut) warnings.push(SLOW_PREFLIGHT_WARNING);
  }

  // Step 4c: fetch the WHY for the highest-ranked symbol ids. This is strictly
  // additive: failures and old daemons never downgrade or delay the impact result.
  const governingDecisions = [];
  const governanceKeys = new Set();
  const governanceSymbols = sortedSymbols
    .filter(symbol => /^\d+$/.test(String(symbol.symbol_id || '')) && String(symbol.symbol_id) !== '0')
    .slice(0, MAX_GOVERNANCE_SYMBOLS);
  if (governanceSymbols.length > 0 && remaining() > GOVERNANCE_MIN_REMAINING_MS && !signal?.aborted) {
    for (const symbol of governanceSymbols) {
      if (remaining() <= GOVERNANCE_MIN_REMAINING_MS || signal?.aborted) break;
      const timeoutMs = Math.min(GOVERNANCE_CALL_TIMEOUT_MS, Math.max(1_000, remaining() - 1_000));
      const calls = [];
      if (typeof proxy.whyIsThisHere === 'function') {
        calls.push(['why_is_this_here', proxy.whyIsThisHere({ symbol_id: symbol.symbol_id, timeoutMs })]);
      }
      if (typeof proxy.governingContracts === 'function') {
        calls.push(['governing_contracts', proxy.governingContracts({ symbol_id: symbol.symbol_id, timeoutMs })]);
      }
      const settled = await Promise.allSettled(calls.map(([, promise]) => promise));
      settled.forEach((outcome, index) => {
        if (outcome.status !== 'fulfilled' || !outcome.value?.ok) {
          const reason = outcome.status === 'rejected' ? outcome.reason?.message : outcome.value?.error;
          if (reason) log(`[memtrace-preflight] ${calls[index][0]} skipped for ${symbol.name}: ${reason}`);
          return;
        }
        for (const entry of collectGovernanceEntries(outcome.value.data, { source: calls[index][0], symbol: symbol.name })) {
          const key = `${entry.decision_id || ''}\0${entry.title.toLowerCase()}`;
          if (governanceKeys.has(key) || governingDecisions.length >= 6) continue;
          governanceKeys.add(key);
          governingDecisions.push(entry);
        }
      });
    }
  }

  const heuristicRisk = classifyRisk(validated);
  const risk = impactRisk ? maxRisk(heuristicRisk, impactRisk) : heuristicRisk;
  const impactSummary = blastRadius != null
    ? clampSummary(`${capitalize(risk)} impact: changing ${sortedSymbols[0]?.name || 'this'} affects ${blastRadius} symbol(s) across ${impactedFiles.length} file(s).`)
    : buildSummary(risk, validated);
  const governanceSummary = governingDecisions.length
    ? ` This code is governed by: ${governingDecisions.map(entry => entry.title).join('; ')}.`
    : '';
  const summary = clampSummary(`${impactSummary}${governanceSummary}`);

  return {
    status: 'ready',
    repoId: mapping.repoId,
    likelyFiles: validated,
    likelySymbols: sortedSymbols,
    communities,
    governingDecisions,
    blastRadius,
    impactedFiles,
    risk,
    warnings: warnings.slice(0, 8),
    summary,
  };
}

// Run preflight under a dedicated timeout via Promise.race + AbortController.
// Always resolves (never throws). Caller is responsible for persisting the result
// and emitting the SSE event.
export async function runPreflightWithTimeout(opts) {
  const finishActivity = beginMemtraceActivity('impact-check');
  const controller = new AbortController();
  const timeoutMs = resolvePreflightTimeoutMs(opts);
  const startedAt = Date.now();
  let timedOut = false;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error('preflight timeout'));
    }, timeoutMs);
  });

  try {
    const result = await Promise.race([
      runPreflight({ ...opts, controller, totalBudgetMs: timeoutMs }),
      timeout,
    ]);
    const durationMs = Date.now() - startedAt;
    const slowOkThresholdMs = parseTimeoutMs(opts?.slowOkThresholdMs) ?? SLOW_OK_THRESHOLD_MS;
    if (result?.status === 'ready' && durationMs > slowOkThresholdMs) {
      logPreflight(opts, `[memtrace-preflight] slow-ok ${(durationMs / 1000).toFixed(1).replace(/\.0$/, '')}s`);
    }
    return result;
  } catch (err) {
    if (!controller.signal.aborted) controller.abort();
    return unavailableResult([timedOut || isTimeoutReason(err?.message) ? SLOW_PREFLIGHT_WARNING : `Memtrace preflight failed: ${err.message}`]);
  } finally {
    if (timer) clearTimeout(timer);
    finishActivity();
  }
}

function logPreflight(opts, message) {
  if (typeof opts?.log === 'function') opts.log(message);
}
