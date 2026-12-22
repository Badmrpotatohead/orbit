const DEFAULT_FLEET_CALL_TIMEOUT_MS = 350;
const MAX_TOUCHED_SYMBOLS = 200;
const MAX_DESCRIPTION_LENGTH = 500;

function compact(value, limit = MAX_DESCRIPTION_LENGTH) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function unwrapToolPayload(value) {
  let current = value;
  for (let depth = 0; depth < 4; depth += 1) {
    if (!current || typeof current !== 'object') break;
    if (Array.isArray(current.content)) {
      const text = current.content.find(part => part?.type === 'text' && typeof part.text === 'string')?.text;
      if (text) {
        try { current = JSON.parse(text); continue; } catch { break; }
      }
    }
    if (current.result && typeof current.result === 'object') { current = current.result; continue; }
    if (current.data && typeof current.data === 'object') { current = current.data; continue; }
    break;
  }
  return current && typeof current === 'object' ? current : {};
}

function qualifiedSymbol(symbol, fallbackFile = '') {
  if (typeof symbol === 'string') return compact(symbol, 500);
  if (!symbol || typeof symbol !== 'object') return '';
  const file = compact(symbol.file_path || symbol.filePath || fallbackFile, 350).replace(/\\/g, '/');
  const scope = compact(symbol.scope_path || symbol.scopePath || symbol.qualified_name || symbol.name, 300);
  if (file && scope) return `${file}::${scope}`;
  return scope || (file ? `file::${file}` : '');
}

function uniqueTouched(values) {
  return [...new Set((values || []).map(value => compact(value, 700)).filter(Boolean))].slice(0, MAX_TOUCHED_SYMBOLS);
}

function fallbackPathsFromDiff(diff) {
  const paths = [];
  for (const match of String(diff || '').matchAll(/^\+\+\+\s+b\/(.+)$/gm)) {
    if (match[1] && match[1] !== '/dev/null') paths.push(match[1]);
  }
  return paths;
}

function conflictClassOf(payload) {
  const parsed = unwrapToolPayload(payload);
  const value = String(
    parsed.conflict_class
    || parsed.conflictClass
    || parsed.classification?.conflict_class
    || parsed.classification?.conflictClass
    || '',
  ).trim().toUpperCase();
  return ['A', 'B', 'C'].includes(value) ? value : null;
}

function scheduleDetached(task, { schedule = queueMicrotask, log = () => {}, label = 'call', onSettled = null } = {}) {
  try {
    schedule(() => {
      Promise.resolve()
        .then(task)
        .then(value => {
          try { onSettled?.({ ok: true, value }); } catch (error) { log(`[memtrace-fleet] ${label} observer failed: ${error?.message || error}`); }
        })
        .catch(error => {
          log(`[memtrace-fleet] ${label} skipped: ${error?.message || error}`);
          try { onSettled?.({ ok: false, error }); } catch { /* observation stays detached */ }
        });
    });
    return { scheduled: true };
  } catch (error) {
    log(`[memtrace-fleet] ${label} dispatch skipped: ${error?.message || error}`);
    return { scheduled: false, reason: 'dispatch-failed' };
  }
}

async function callWithDeadline(callTool, name, args, { timeoutMs, log }) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ timedOut: true });
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    const attempt = Promise.resolve()
      .then(() => callTool(name, args, { signal: controller.signal, timeoutMs }))
      .then(value => ({ value }))
      .catch(error => ({ error }));
    const outcome = await Promise.race([attempt, deadline]);
    if (outcome?.timedOut) {
      log(`[memtrace-fleet] ${name} timed out after ${timeoutMs}ms; execution continued`);
      return { ok: false, timedOut: true };
    }
    if (outcome?.error) {
      log(`[memtrace-fleet] ${name} failed: ${outcome.error?.message || outcome.error}`);
      return { ok: false, error: outcome.error };
    }
    const parsed = unwrapToolPayload(outcome?.value);
    if (parsed?.ok === false || parsed?.unavailable === true || parsed?.unsupported === true) {
      log(`[memtrace-fleet] ${name} unavailable; execution continued`);
      return { ok: false, value: parsed };
    }
    return { ok: true, value: parsed };
  } finally {
    clearTimeout(timer);
  }
}

export function isFleetObservationEnabled({ settings = {}, memtraceEnabled = false, health = null } = {}) {
  return memtraceEnabled === true
    && settings?.memtraceFleetObserverEnabled !== false
    && health?.ready === true;
}

export function fleetWorktreeId(repoId, worktreePath) {
  const name = String(worktreePath || '').split(/[\\/]+/).filter(Boolean).at(-1);
  return repoId && name ? `${repoId}:${name}` : null;
}

export function fleetTouchedFromPreflight(preflight, fallbackPaths = []) {
  let parsed = preflight;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { parsed = {}; }
  }
  const symbols = Array.isArray(parsed?.likelySymbols) ? parsed.likelySymbols : [];
  const touched = symbols.map(symbol => qualifiedSymbol(symbol));
  if (!touched.some(Boolean)) {
    for (const path of [...(parsed?.likelyFiles || []), ...(fallbackPaths || [])]) {
      const normalized = compact(path, 500).replace(/\\/g, '/');
      if (normalized) touched.push(`file::${normalized}`);
    }
  }
  return uniqueTouched(touched);
}

export function fleetTouchedFromChanges(payload, fallbackPaths = []) {
  const parsed = unwrapToolPayload(payload);
  const changedFiles = Array.isArray(parsed.changed_files) ? parsed.changed_files : [];
  const touched = [];
  for (const file of changedFiles) {
    const symbols = Array.isArray(file?.affected_symbols) ? file.affected_symbols : [];
    for (const symbol of symbols) touched.push(qualifiedSymbol(symbol, file?.file_path));
    if (!symbols.length && file?.file_path) touched.push(`file::${compact(file.file_path, 500).replace(/\\/g, '/')}`);
  }
  if (!touched.some(Boolean)) {
    for (const path of fallbackPaths || []) {
      const normalized = compact(path, 500).replace(/\\/g, '/');
      if (normalized) touched.push(`file::${normalized}`);
    }
  }
  return uniqueTouched(touched);
}

export function fleetIntentJson(description) {
  return JSON.stringify({
    add_feature: {
      surface: 'module',
      description: compact(description, MAX_DESCRIPTION_LENGTH) || 'Orbit queued prompt',
    },
  });
}

export function scheduleFleetIntent({
  enabled,
  callTool,
  repoId,
  agentId,
  branch,
  worktree = null,
  touched = [],
  assignment = '',
  timeoutMs = DEFAULT_FLEET_CALL_TIMEOUT_MS,
  log = () => {},
  schedule,
  onResult = null,
  onSettled = null,
} = {}) {
  const normalizedTouched = uniqueTouched(touched);
  if (!enabled || typeof callTool !== 'function' || !repoId || !agentId || !normalizedTouched.length) {
    return { scheduled: false, reason: 'disabled-or-incomplete' };
  }
  return scheduleDetached(async () => {
    const result = await callWithDeadline(callTool, 'fleet_publish_intent', {
      repo_id: repoId,
      agent_id: agentId,
      branch: branch || undefined,
      worktree: worktree || undefined,
      touched: normalizedTouched,
      intent: fleetIntentJson(assignment),
      assignment: compact([assignment, worktree ? `worktree=${worktree}` : ''].filter(Boolean).join(' · '), 900),
    }, { timeoutMs, log });
    if (result.ok) {
      try { onResult?.(result.value); } catch (error) { log(`[memtrace-fleet] intent result observer failed: ${error?.message || error}`); }
    }
    return result;
  }, { schedule, log, label: 'intent', onSettled });
}

export function scheduleFleetEpisode({
  enabled,
  callTool,
  repoId,
  agentId,
  branch,
  worktree = null,
  assignment = '',
  diff = '',
  changedPaths = [],
  metadata = {},
  timeoutMs = DEFAULT_FLEET_CALL_TIMEOUT_MS,
  log = () => {},
  schedule,
  onResult = null,
  onSettled = null,
} = {}) {
  if (!enabled || typeof callTool !== 'function' || !repoId || !agentId) {
    return { scheduled: false, reason: 'disabled-or-incomplete' };
  }
  return scheduleDetached(async () => {
    const fallbackPaths = uniqueTouched([...(changedPaths || []), ...fallbackPathsFromDiff(diff)]);
    let touched = [];
    if (String(diff || '').trim()) {
      const detected = await callWithDeadline(callTool, 'detect_changes', {
        repo_id: repoId,
        diff: String(diff),
        branch: branch || undefined,
      }, { timeoutMs, log });
      if (detected.ok) touched = fleetTouchedFromChanges(detected.value, fallbackPaths);
    }
    if (!touched.length) touched = fleetTouchedFromChanges({}, fallbackPaths);
    if (!touched.length) {
      log('[memtrace-fleet] fleet_record_episode skipped: no touched symbols or files');
      return { ok: false, reason: 'no-touched-symbols' };
    }
    const recorded = await callWithDeadline(callTool, 'fleet_record_episode', {
      repo_id: repoId,
      agent_id: agentId,
      branch: branch || undefined,
      worktree: worktree || undefined,
      touched,
      intent: fleetIntentJson(assignment),
      metadata: {
        ...(metadata && typeof metadata === 'object' ? metadata : {}),
        ...(worktree ? { worktree } : {}),
      },
    }, { timeoutMs, log });
    if (!recorded.ok) return recorded;
    const result = {
      ...recorded.value,
      conflictClass: conflictClassOf(recorded.value),
      touched,
      branch: branch || null,
      worktree: worktree || null,
    };
    try { onResult?.(result); } catch (error) { log(`[memtrace-fleet] episode result observer failed: ${error?.message || error}`); }
    return { ok: true, value: result };
  }, { schedule, log, label: 'episode', onSettled });
}

export const FLEET_OBSERVER_DEFAULT_TIMEOUT_MS = DEFAULT_FLEET_CALL_TIMEOUT_MS;
