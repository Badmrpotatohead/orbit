// ============================================================================
// Benchmark Layer 3 — Memtrace structural metrics per run (#4447)
// ----------------------------------------------------------------------------
// Fills det.memtrace = { blastRadius, dups, structuralBasis: 'baseline-graph' }
// on completed benchmark_runs rows using ONLY the existing MemtraceProxy daemon
// query mechanism (src/memtrace-proxy.js — callTool over the daemon REST API)
// and the existing repo-id resolution (MemtraceProxy.resolveRepoIdForProjectPath
// → resolveMemtraceRepoIdFromRepos in memtrace-workspace.js).
//
// Hard rules (see prompt #4447):
//   • Structural analysis serializes strictly one-at-a-time PER JOB. Provider
//     run execution is never held — enqueueRunAnalysis returns synchronously
//     and the analysis runs detached on the job's chain.
//   • Hard 30s timeout per run that ALWAYS resolves. On timeout / error /
//     degraded / unindexed / unsupported query → det.memtrace = null is
//     persisted (with a non-user-facing logged reason). Never an estimate.
//   • Repo id resolves from the BENCHMARK TARGET project's path (the job's
//     projectRoot), never Orbit's own repo unless Orbit is the target.
//   • No subprocess spawning of memtrace, no second daemon client.
// ============================================================================

import { spawnSync } from './instrumented-child-process.js';
import { setRunDetMemtrace } from './benchmark-run-store.js';

export const MEMTRACE_ANALYSIS_TIMEOUT_MS = 30_000;
const GRAPH_NODE_LIMIT = 5000;

// JS-family extensions the conservative added-function scan understands.
// Any other file/language is skipped conservatively (never guessed at).
const DUP_SCAN_EXTENSIONS = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx']);

// ── unified diff parsing ─────────────────────────────────────────────────────

/**
 * Parse `git diff --unified=0` output into hunks with OLD-file coordinates
 * (the baseline graph is indexed against the pre-change tree, so mapping uses
 * the `-` side of each hunk).
 * @returns {Array<{file:string, isNewFile:boolean, oldStart:number, oldLines:number, addedLines:string[]}>}
 */
export function parseUnifiedDiffHunks(diffText) {
  const hunks = [];
  const lines = String(diffText || '').split(/\r?\n/);
  let currentFile = null;
  let isNewFile = false;
  let hunk = null;

  const flush = () => { if (hunk) { hunks.push(hunk); hunk = null; } };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush();
      currentFile = null;
      isNewFile = false;
      continue;
    }
    if (line.startsWith('--- ')) {
      isNewFile = line.slice(4).trim() === '/dev/null';
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim();
      currentFile = p === '/dev/null' ? currentFile : p.replace(/^b\//, '');
      continue;
    }
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/);
    if (m && currentFile) {
      flush();
      hunk = {
        file: currentFile.replace(/\\/g, '/'),
        isNewFile,
        oldStart: Math.max(1, Number(m[1])),
        oldLines: m[2] == null ? 1 : Number(m[2]),
        addedLines: [],
      };
      continue;
    }
    if (hunk && line.startsWith('+') && !line.startsWith('+++')) {
      hunk.addedLines.push(line.slice(1));
    }
  }
  flush();
  return hunks;
}

// ── baseline-graph node normalization + hunk→symbol mapping ─────────────────

function firstDefined(obj, keys) {
  for (const key of keys) {
    if (obj?.[key] != null && obj[key] !== '') return obj[key];
  }
  return null;
}

/** Normalize a daemon graph node to { name, file, startLine, endLine } or null. */
export function normalizeGraphNode(node) {
  if (!node || typeof node !== 'object') return null;
  const name = firstDefined(node, ['name', 'symbol', 'symbol_name', 'id']);
  const file = firstDefined(node, ['file_path', 'filePath', 'file', 'path', 'rel_path', 'relPath']);
  const startLine = Number(firstDefined(node, ['start_line', 'startLine', 'line_start', 'lineStart', 'start']));
  const endLine = Number(firstDefined(node, ['end_line', 'endLine', 'line_end', 'lineEnd', 'end']));
  if (!name || !file || !Number.isFinite(startLine) || !Number.isFinite(endLine)) return null;
  return {
    name: String(name),
    file: String(file).replace(/\\/g, '/'),
    startLine,
    endLine,
    kind: String(firstDefined(node, ['kind', 'type', 'node_type', 'nodeType']) || '').toLowerCase(),
  };
}

function fileKey(p) {
  return String(p || '').replace(/\\/g, '/').toLowerCase();
}

/** Group normalized nodes by comparable file path (suffix-tolerant lookup below). */
export function indexNodesByFile(rawNodes) {
  const byFile = new Map();
  for (const raw of Array.isArray(rawNodes) ? rawNodes : []) {
    const node = normalizeGraphNode(raw);
    if (!node) continue;
    const key = fileKey(node.file);
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push(node);
  }
  return byFile;
}

function nodesForFile(byFile, hunkFile) {
  const wanted = fileKey(hunkFile);
  if (byFile.has(wanted)) return byFile.get(wanted);
  // Daemon may index absolute paths while the diff is repo-relative — match on
  // path suffix, refusing ambiguous matches.
  const suffixMatches = [];
  for (const [key, nodes] of byFile) {
    if (key === wanted || key.endsWith(`/${wanted}`)) suffixMatches.push(nodes);
  }
  return suffixMatches.length === 1 ? suffixMatches[0] : null;
}

/**
 * Map one hunk to the smallest enclosing indexed symbol in the baseline graph.
 * Returns:
 *   { symbol }        — smallest enclosing symbol node
 *   { fileNode }      — file-level node fallback (when the daemon indexes one)
 *   { newFile: true } — file absent from the baseline graph (new file): its
 *                       baseline impact is measurably zero dependents
 *   null              — mapping unsupported for this hunk (→ whole result null)
 */
export function mapHunkToEnclosingSymbol(hunk, nodesByFile) {
  if (hunk.isNewFile) return { newFile: true };
  const fileNodes = nodesForFile(nodesByFile, hunk.file);
  if (!fileNodes) {
    // File not in the baseline graph at all: for a file the model created this
    // run that is a fact (zero baseline dependents), not a mapping failure.
    return { newFile: true };
  }
  const from = hunk.oldStart;
  const to = hunk.oldLines > 0 ? hunk.oldStart + hunk.oldLines - 1 : hunk.oldStart;
  let best = null;
  for (const node of fileNodes) {
    if (node.startLine <= from && node.endLine >= to) {
      if (!best || (node.endLine - node.startLine) < (best.endLine - best.startLine)) best = node;
    }
  }
  if (best) return { symbol: best };
  const fileLevel = fileNodes.find((n) => ['file', 'module'].includes(n.kind))
    || fileNodes.find((n) => n.startLine <= 1 && n.endLine >= to);
  if (fileLevel) return { fileNode: fileLevel };
  return null; // indexed file but no enclosing/file node → unsupported mapping
}

// ── impact response parsing ──────────────────────────────────────────────────

/** Extract impacted-symbol identifiers from a daemon impact payload. null = unsupported shape. */
export function extractImpactedSymbols(payload) {
  if (payload == null) return null;
  if (payload.unavailable || payload.unsupported || payload.ok === false) return null;
  const list = Array.isArray(payload) ? payload
    : Array.isArray(payload.impacted) ? payload.impacted
    : Array.isArray(payload.dependents) ? payload.dependents
    : Array.isArray(payload.symbols) ? payload.symbols
    : Array.isArray(payload.results) ? payload.results
    : Array.isArray(payload.items) ? payload.items
    : Array.isArray(payload.nodes) ? payload.nodes
    : null;
  if (!list) return null;
  const out = [];
  for (const item of list) {
    if (typeof item === 'string') { if (item.trim()) out.push(item.trim()); continue; }
    const id = firstDefined(item, ['id', 'symbol', 'name', 'symbol_name']);
    const file = firstDefined(item, ['file_path', 'file', 'path']) || '';
    if (id) out.push(`${fileKey(file)}\0${String(id)}`);
  }
  return out;
}

// ── conservative added-function extraction (dups v1) ─────────────────────────

const FN_DECL_RE = /(?:^|\s)function\s+([A-Za-z_$][\w$]*)\s*\(/;
const FN_ASSIGN_RE = /(?:^|\s)(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\()/;

/**
 * Added function names from a run's diff, conservative v1: only JS-family
 * files, only unambiguous declaration forms. This is a line-shape match over
 * the daemon-supplied diff — NOT a language parser; anything it cannot
 * positively identify is skipped, never guessed.
 * @returns {string[]} unique names, diff order
 */
export function extractAddedFunctionNames(hunks) {
  const names = new Set();
  for (const hunk of Array.isArray(hunks) ? hunks : []) {
    const ext = String(hunk.file || '').split('.').pop().toLowerCase();
    if (!DUP_SCAN_EXTENSIONS.has(ext)) continue; // unsupported language → skip conservatively
    for (const line of hunk.addedLines || []) {
      const m = line.match(FN_DECL_RE) || line.match(FN_ASSIGN_RE);
      if (m) names.add(m[1]);
    }
  }
  return [...names];
}

// ── the analyzer ─────────────────────────────────────────────────────────────

function defaultGetDiff(worktreePath) {
  // Diff against HEAD (the run baseline): computeStaticHealth has already
  // staged the run's changes (`git add -A`), so an index-vs-worktree diff
  // would be empty here.
  const r = spawnSync('git', ['diff', 'HEAD', '--unified=0', '--no-ext-diff'], {
    cwd: worktreePath,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: process.platform === 'win32',
  });
  if (r.status !== 0) throw new Error(`git diff failed in ${worktreePath}: ${r.stderr || r.status}`);
  return r.stdout || '';
}

function timeoutSentinel(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ __timeout: true }), ms);
    timer.unref?.();
  });
}

/**
 * Compute { blastRadius, dups } for one run against the baseline graph.
 * Returns { metrics } on success or { reason } when the result must be null.
 * Never throws.
 */
export async function computeRunStructuralMetrics({ proxy, repoId, diffText, signal = null }) {
  const hunks = parseUnifiedDiffHunks(diffText);

  // Baseline graph nodes via the existing daemon query path (get_graph_nodes).
  let rawNodes;
  try {
    rawNodes = await proxy.callTool('get_graph_nodes', { repo_id: repoId, limit: GRAPH_NODE_LIMIT }, { signal });
  } catch (err) {
    return { reason: `get_graph_nodes failed: ${err?.message || err}` };
  }
  if (!Array.isArray(rawNodes)) {
    if (rawNodes?.unavailable || rawNodes?.unsupported || rawNodes?.ok === false) {
      return { reason: 'get_graph_nodes unavailable/unsupported' };
    }
    return { reason: 'get_graph_nodes returned an unrecognized shape' };
  }
  const nodesByFile = indexNodesByFile(rawNodes);
  if (hunks.length && nodesByFile.size === 0) {
    return { reason: 'baseline graph has no nodes with file/line info — mapping unsupported' };
  }

  // blastRadius: unique impacted symbols across all hunks, counted once.
  const mappedSymbols = new Map(); // symbol key -> node
  for (const hunk of hunks) {
    const mapped = mapHunkToEnclosingSymbol(hunk, nodesByFile);
    if (mapped == null) return { reason: `no enclosing or file-level node for ${hunk.file}:${hunk.oldStart}` };
    if (mapped.newFile) continue; // new file: zero baseline dependents (measured fact)
    const node = mapped.symbol || mapped.fileNode;
    mappedSymbols.set(`${fileKey(node.file)}\0${node.name}`, node);
  }

  const impacted = new Set();
  for (const node of mappedSymbols.values()) {
    let payload;
    try {
      payload = await proxy.callTool('get_impact', { repo_id: repoId, target: node.name, symbol: node.name, file_path: node.file }, { signal });
    } catch (err) {
      return { reason: `get_impact failed for ${node.name}: ${err?.message || err}` };
    }
    const symbols = extractImpactedSymbols(payload);
    if (symbols == null) return { reason: `get_impact unsupported for ${node.name}` };
    for (const s of symbols) impacted.add(s);
  }

  // dups: added functions (conservative JS-only extraction) whose name already
  // exists as a baseline-graph symbol. dups: 0 means "no duplicate hits among
  // analyzable additions" — including the case of zero analyzable additions.
  const baselineNames = new Set();
  for (const nodes of nodesByFile.values()) for (const n of nodes) baselineNames.add(n.name);
  let dups = 0;
  for (const name of extractAddedFunctionNames(hunks)) {
    if (baselineNames.has(name)) dups += 1;
  }

  return { metrics: { blastRadius: impacted.size, dups, structuralBasis: 'baseline-graph' } };
}

/**
 * Per-job serialized post-run structural analysis queue.
 *
 * enqueueRunAnalysis() returns synchronously-created detached work: provider
 * execution never waits on it and never shares a slot with it. Within a job,
 * analyses run strictly one-at-a-time in enqueue order. Every enqueued
 * analysis persists det.memtrace exactly once (metrics or null) within the
 * hard timeout.
 *
 * @param {object} p
 * @param {object}   p.proxy      the existing MemtraceProxy singleton (server.js)
 * @param {Function} [p.getDiff]  (worktreePath)=>diffText — injectable for tests
 * @param {Function} [p.log]
 * @param {number}   [p.timeoutMs]
 */
export function createBenchmarkMemtraceAnalyzer({ proxy = null, getDiff = defaultGetDiff, log = () => {}, timeoutMs = MEMTRACE_ANALYSIS_TIMEOUT_MS } = {}) {
  const chains = new Map(); // jobId -> tail promise of that job's serial chain

  const analyzeOnce = async ({ jobId, runId, projectRoot, worktreePath, persistOnce }) => {
    // All null-outcome paths log a reason (server log only — never user-facing).
    const persistNull = (reason) => {
      log(`[benchmark-memtrace] run ${runId} (job ${jobId}): det.memtrace = null — ${reason}`);
      persistOnce(null);
    };

    try {
      if (!proxy) return persistNull('no memtrace proxy configured');

      // #4432 breaker / degraded state: degraded or unavailable daemon → null, skip.
      const health = typeof proxy.getHealth === 'function' ? proxy.getHealth() : null;
      if (!health || health.degraded) return persistNull('daemon degraded (#4432 breaker)');
      if (!health.ready || health.unavailable) return persistNull('daemon not ready/unavailable');

      // Repo id from the BENCHMARK TARGET project path — never Orbit's own
      // repo unless Orbit is the job's target project.
      const repoId = await proxy.resolveRepoIdForProjectPath(projectRoot);
      if (!repoId) return persistNull(`target project not indexed: ${projectRoot}`);

      if (!worktreePath) return persistNull('run has no worktree — no diff to analyze');
      let diffText;
      try {
        diffText = getDiff(worktreePath);
      } catch (err) {
        return persistNull(`diff read failed: ${err?.message || err}`);
      }

      const outcome = await Promise.race([
        computeRunStructuralMetrics({ proxy, repoId, diffText }),
        timeoutSentinel(timeoutMs),
      ]);
      if (outcome?.__timeout) return persistNull(`analysis timed out after ${timeoutMs}ms`);
      if (!outcome?.metrics) return persistNull(outcome?.reason || 'analysis produced no metrics');

      persistOnce(outcome.metrics);
      log(`[benchmark-memtrace] run ${runId} (job ${jobId}): blastRadius=${outcome.metrics.blastRadius} dups=${outcome.metrics.dups}`);
    } catch (err) {
      // Belt-and-braces: analysis may never leave a run without a persisted
      // det.memtrace value or take a job hostage.
      persistNull(`unexpected analysis error: ${err?.message || err}`);
    }
  };

  return {
    /**
     * Detached, per-job-serial. Returns the analysis completion promise for
     * tests/drain; callers on the provider path must NOT await it.
     */
    enqueueRunAnalysis({ db, jobId, runId, projectRoot, worktreePath = null }) {
      const key = Number(jobId);
      const prev = chains.get(key) || Promise.resolve();
      const next = prev.then(() => {
        // det.memtrace is written exactly once per run — a late analysis
        // result can never overwrite the timeout-persisted null (and vice
        // versa), and a db failure can never reject the chain.
        let persisted = false;
        const persistOnce = (value) => {
          if (persisted) return;
          persisted = true;
          try { setRunDetMemtrace(db, runId, value); } catch (err) {
            log(`[benchmark-memtrace] run ${runId}: det.memtrace persist failed — ${err?.message || err}`);
          }
        };
        // Hard overall bound: even a hung getDiff/health call cannot hold the
        // job's chain (or the run's det) past timeoutMs + slack.
        return Promise.race([
          analyzeOnce({ jobId, runId, projectRoot, worktreePath, persistOnce }),
          timeoutSentinel(timeoutMs + 5_000).then(() => {
            if (!persisted) log(`[benchmark-memtrace] run ${runId} (job ${jobId}): det.memtrace = null — hard timeout`);
            persistOnce(null);
          }),
        ]);
      }).catch(() => { /* chain must never reject */ });
      chains.set(key, next);
      next.finally(() => { if (chains.get(key) === next) chains.delete(key); });
      return next;
    },

    /** Resolves when every currently-enqueued analysis for the job is done. */
    whenJobIdle(jobId) {
      return chains.get(Number(jobId)) || Promise.resolve();
    },
  };
}
