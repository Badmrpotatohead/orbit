import path from 'node:path';

// ── #3100 Parallel execution guard — pure overlap decision ───────────────────
// Extracted from server.js's _hasBlastRadiusOverlap so the core decision logic
// (path normalization, fail-open rules, overlap detection) is unit-testable
// without importing the full Electron server module. server.js owns the I/O —
// reading process.env, loadConfig().settings, getPreflight(), and the running-row
// DB query — then delegates the verdict to decideBlastRadiusOverlap() here.
//
// FAIL OPEN is the contract: every uncertain/missing/erroring path returns false
// (spawn allowed). The guard must never block on missing data.

const LARGE_FILE_BASENAMES = new Set(['server.js', 'dashboard.html', 'pipeline.js', 'queue.js']);

// Normalize a file path for cross-platform comparison: lowercase + forward
// slashes so `src\foo.ts` (Windows) matches `src/foo.ts` (POSIX).
export function _normalizeBlastPath(f) {
  const value = String(f || '').trim();
  if (!value) return '';
  return path.resolve(value).toLowerCase().replace(/\\/g, '/');
}

function _uniqueNormalizedFiles(files, projectRoot) {
  if (!Array.isArray(files)) return [];
  const seen = new Set();
  const out = [];
  for (const file of files) {
    const normalized = _resolveImpactPath(file, projectRoot);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(file);
  }
  return out;
}

function _resolveImpactPath(file, projectRoot) {
  const value = String(file || '').trim();
  if (!value) return '';
  const root = projectRoot ? path.resolve(projectRoot) : process.cwd();
  return _normalizeBlastPath(path.isAbsolute(value) ? value : path.resolve(root, value));
}

function _relativeImpactPath(file, projectRoot) {
  const root = _resolveImpactPath(projectRoot || process.cwd());
  const resolved = _resolveImpactPath(file, projectRoot);
  if (!root || !resolved) return null;
  if (resolved !== root && !resolved.startsWith(`${root}/`)) return null;
  return resolved.slice(root.length).replace(/^\/+/, '');
}

function _globMatchesPath(pattern, relativePath) {
  const rawPattern = String(pattern || '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  const normalizedPattern = rawPattern.endsWith('/') ? `${rawPattern.slice(0, -1)}/**` : rawPattern;
  const normalizedPath = String(relativePath || '').replace(/^\/+/, '').replace(/\\/g, '/');
  if (!normalizedPattern || !normalizedPath || normalizedPattern.startsWith('!')) return false;
  const escaped = normalizedPattern.replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.*\/)?').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*');
  return new RegExp(`^(?:${escaped})(?:/.*)?$`, 'i').test(normalizedPath)
    || (normalizedPattern.includes('/') === false && new RegExp(`(?:^|/)${escaped}(?:/|$)`, 'i').test(normalizedPath));
}

function _isExcludedImpactPath(relativePath, conventions = {}) {
  const patterns = Array.isArray(conventions.excludedPathPatterns) ? conventions.excludedPathPatterns : [];
  return patterns.some(pattern => _globMatchesPath(pattern, relativePath));
}

function _extractMentionedPaths(content) {
  const matches = String(content || '').match(/(?:[A-Za-z]:)?[./\\]?[\w@.-]+(?:[\\/][\w@.-]+)+(?:\.[A-Za-z0-9_-]+)?|\b[\w.-]+\.(?:[cm]?[jt]sx?|css|html?|json|ya?ml|md|py|go|rs|java)\b/g) || [];
  return matches.map(value => value.replace(/^[`'"(]+|[`'"),.;:]+$/g, '')).filter(Boolean);
}

function _symbolsByResolvedFile(symbols, projectRoot, conventions) {
  const byFile = new Map();
  if (!Array.isArray(symbols)) return byFile;
  for (const symbol of symbols) {
    if (!symbol || typeof symbol !== 'object') continue;
    const relative = _relativeImpactPath(symbol.file, projectRoot);
    const file = _resolveImpactPath(symbol.file, projectRoot);
    const name = typeof symbol.name === 'string' ? symbol.name.trim() : '';
    if (relative === null || _isExcludedImpactPath(relative, conventions) || !file || !name) continue;
    if (!byFile.has(file)) byFile.set(file, new Set());
    byFile.get(file).add(name);
  }
  return byFile;
}

function _isLargeBlastFile(file) {
  const normalized = _normalizeBlastPath(file);
  const basename = path.basename(normalized);
  return LARGE_FILE_BASENAMES.has(basename) || normalized.endsWith('.html');
}

function _hasSymbolIntersection(a, b) {
  for (const value of a) {
    if (b.has(value)) return true;
  }
  return false;
}

function _decideSharedFileConflict(candidateFiles, candidateSymbols, runningFiles, runningSymbols, projectRoot, conventions) {
  const candidateByResolved = new Map();
  for (const file of candidateFiles || []) {
    const normalized = _resolveImpactPath(file, projectRoot);
    if (!normalized) continue;
    if (!candidateByResolved.has(normalized)) candidateByResolved.set(normalized, file);
  }

  const shared = [];
  const seenShared = new Set();
  for (const file of runningFiles || []) {
    const normalized = _resolveImpactPath(file, projectRoot);
    if (!normalized || !candidateByResolved.has(normalized) || seenShared.has(normalized)) continue;
    seenShared.add(normalized);
    shared.push(normalized);
  }
  if (!shared.length) return { conflict: false, overlap: [] };

  const candidateSymbolsByFile = _symbolsByResolvedFile(candidateSymbols, projectRoot, conventions);
  const runningSymbolsByFile = _symbolsByResolvedFile(runningSymbols, projectRoot, conventions);
  const symbolOverlap = [];

  for (const file of shared) {
    if (!_isLargeBlastFile(file)) return { conflict: true, overlap: [file] };

    const candSyms = candidateSymbolsByFile.get(file) || new Set();
    const runSyms = runningSymbolsByFile.get(file) || new Set();
    if (candSyms.size === 0 || runSyms.size === 0) return { conflict: true, overlap: [file] };
    if (_hasSymbolIntersection(candSyms, runSyms)) symbolOverlap.push(file);
  }

  return symbolOverlap.length
    ? { conflict: true, overlap: symbolOverlap }
    : { conflict: false, overlap: shared };
}

export function resolveQueueImpact(row = {}, { projectRoot, conventions = {}, limit = 10 } = {}) {
  const preflight = row.preflight;
  const diagnostics = { excluded: [], outsideRoot: [], missing: [], mentionedNotIndexed: [] };
  if (!preflight || typeof preflight !== 'object' || preflight.status === 'unavailable' || preflight.status === 'loading') {
    return { files: [], diagnostics, known: false };
  }

  const rawFiles = [
    ...(Array.isArray(row.outcomePaths || row.outcome_paths) ? (row.outcomePaths || row.outcome_paths) : []),
    ...(Array.isArray(preflight.directFiles) ? preflight.directFiles : []),
    ...(Array.isArray(preflight.editedFiles) ? preflight.editedFiles : []),
    ...(Array.isArray(preflight.likelyFiles) ? preflight.likelyFiles : []),
  ];
  const indexed = new Set(rawFiles.map(file => _resolveImpactPath(file, projectRoot)).filter(Boolean));
  for (const mentioned of _extractMentionedPaths(row.content)) {
    const resolved = _resolveImpactPath(mentioned, projectRoot);
    if (!indexed.has(resolved)) diagnostics.mentionedNotIndexed.push(mentioned);
    rawFiles.push(mentioned);
  }

  const exists = typeof conventions.pathExists === 'function' ? conventions.pathExists : null;
  const files = [];
  const seen = new Set();
  for (const rawFile of rawFiles) {
    const relative = _relativeImpactPath(rawFile, projectRoot);
    const resolved = _resolveImpactPath(rawFile, projectRoot);
    if (relative === null) { diagnostics.outsideRoot.push(String(rawFile)); continue; }
    if (_isExcludedImpactPath(relative, conventions)) { diagnostics.excluded.push(relative); continue; }
    if (exists && !exists(resolved)) { diagnostics.missing.push(relative); continue; }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    files.push(resolved);
    if (files.length >= limit) break;
  }
  return { files, diagnostics, known: files.length > 0 };
}

export function filterBlastRadiusDirectFiles(preflight, content, limit = 10, options = {}) {
  return resolveQueueImpact({ content, preflight }, { ...options, limit }).files;
}

export function filterBlastRadiusPreflight(preflight, content) {
  if (!preflight || typeof preflight !== 'object') return preflight;
  return {
    ...preflight,
    likelyFiles: filterBlastRadiusDirectFiles(preflight, content),
  };
}

export function queueParallelConflictFiles(row = {}, limit = 10, options = {}) {
  return resolveQueueImpact(row, { ...options, limit }).files;
}

export function decideQueueParallelConflict({
  envDisabled,
  settingDisabled,
  candidate,
  runningRows,
  hardLocks,
  limit = 10,
  projectRoot,
  conventions = {},
} = {}) {
  try {
    if (envDisabled || settingDisabled) return { blocked: false };
    const candidateImpact = resolveQueueImpact(candidate, { projectRoot, conventions, limit });
    const candidateFiles = candidateImpact.files;
    const activeRows = Array.isArray(runningRows) ? runningRows : [];
    if (!candidateFiles.length) {
      return {
        blocked: false,
        impactUnknown: true,
        candidateFiles,
        impactDiagnostics: [candidateImpact.diagnostics],
      };
    }
    const explicitHardLocks = Array.isArray(hardLocks) ? hardLocks : [];
    for (const lock of explicitHardLocks) {
      const lockFiles = _uniqueNormalizedFiles(lock?.files || lock?.paths || (lock?.file ? [lock.file] : []), projectRoot);
      if (!lockFiles.length) continue;
      const decision = _decideSharedFileConflict(
        candidateFiles,
        candidate?.preflight?.likelySymbols,
        lockFiles,
        lock?.symbols || lock?.likelySymbols,
        projectRoot,
        conventions,
      );
      if (decision.conflict) {
        const overlap = decision.overlap;
        const file = String(lock.file || overlap[0] || '').replace(/\\/g, '/');
        const owner = lock.promptNumber || lock.queueRowId || lock.owner || null;
        const source = lock.source || lock.reason || 'hard_lock';
        return {
          blocked: true,
          hardLock: true,
          source,
          owner,
          overlap,
          candidateFiles,
          reason: owner
            ? `Waiting: this prompt is blocked by a hard lock on ${file || overlap[0]} from #${String(owner).replace(/^#/, '')}.`
            : `Waiting: this prompt is blocked by a hard lock on ${file || overlap[0]}.`,
        };
      }
    }
    if (!activeRows.length) return { blocked: false, candidateFiles, impactDiagnostics: [candidateImpact.diagnostics] };

    const impactDiagnostics = [candidateImpact.diagnostics];
    const warnings = [];
    let impactUnknown = false;
    for (const row of activeRows) {
      const runningImpact = resolveQueueImpact(row, { projectRoot, conventions, limit });
      const runningFiles = runningImpact.files;
      impactDiagnostics.push(runningImpact.diagnostics);
      if (!runningFiles.length) {
        impactUnknown = true;
        continue;
      }
      const decision = _decideSharedFileConflict(
        candidateFiles,
        candidate?.preflight?.likelySymbols,
        runningFiles,
        row?.preflight?.likelySymbols,
        projectRoot,
        conventions,
      );
      if (decision.conflict) {
        const overlap = decision.overlap;
        const owner = row.promptNumber || row.prompt_number || row.id || null;
        const file = String(
          candidateFiles.find(candidateFile => _resolveImpactPath(candidateFile, projectRoot) === _resolveImpactPath(overlap[0], projectRoot))
            || overlap[0],
        ).replace(/\\/g, '/');
        warnings.push({
          type: 'expected_integration_conflict',
          source: 'parallel_overlap',
          owner,
          overlap,
          message: `Prompt #${String(owner).replace(/^#/, '')} may also change ${file}; both isolated runs may launch and integration will resolve or surface any real conflict.`,
        });
      }
    }
    return {
      blocked: false,
      expectConflict: warnings.length > 0,
      warnings,
      impactUnknown: impactUnknown || impactDiagnostics.some(diagnostics => (
        diagnostics.missing.length
        || diagnostics.outsideRoot.length
        || diagnostics.mentionedNotIndexed.length
      )),
      candidateFiles,
      impactDiagnostics,
    };
  } catch {
    return { blocked: false };
  }
}

/**
 * Decide whether a candidate prompt's Memtrace blast radius overlaps any
 * currently-running prompt. Synchronous and side-effect free.
 *
 * @param {object}   opts
 * @param {boolean}  opts.envDisabled        — ORBIT_MEMTRACE_PREFLIGHT_DISABLED === 'true'
 * @param {boolean}  opts.settingDisabled    — config.settings.blastRadiusGuardEnabled === false
 * @param {object|null} opts.candidatePreflight — getPreflight(candidateRowId)
 * @param {Array<{id:number, preflight:object|null}>} opts.runningPreflights — running rows + their preflights
 * @returns {boolean} true → block spawn; false → allow spawn (fail open)
 */
export function decideBlastRadiusOverlap({ envDisabled, settingDisabled, candidatePreflight, runningPreflights } = {}) {
  try {
    // Bypass 1: env flag. Bypass 2: per-installation setting.
    if (envDisabled) return false;
    if (settingDisabled) return false;

    // No usable candidate preflight → fail open.
    if (!candidatePreflight
        || candidatePreflight.status === 'unavailable'
        || candidatePreflight.status === 'loading'
        || !candidatePreflight.likelyFiles?.length) {
      return false;
    }

    if (!Array.isArray(runningPreflights) || !runningPreflights.length) return false;

    for (const row of runningPreflights) {
      const files = row?.preflight?.likelyFiles;
      if (!files?.length) continue;
      const decision = _decideSharedFileConflict(
        candidatePreflight.likelyFiles,
        candidatePreflight.likelySymbols,
        files,
        row?.preflight?.likelySymbols,
      );
      if (decision.conflict) return true;
    }
    return false;
  } catch {
    // Any unexpected shape/error → fail open.
    return false;
  }
}
