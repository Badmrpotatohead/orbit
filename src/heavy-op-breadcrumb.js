import { performance } from 'node:perf_hooks';

let _currentHeavyOp = null;
let _heavyOpSeq = 0;
const _openHeavyOps = new Map();
const _heavyOpHistory = [];
const DEFAULT_STALE_MS = 10 * 60 * 1000;
const DEFAULT_HISTORY_AGE_MS = 60_000;
const DEFAULT_HISTORY_COUNT = 512;

function monoNow() {
  return performance.now();
}

function pruneHistory(nowMono = monoNow()) {
  const configuredAge = Number(process.env.ORBIT_HEAVY_OP_HISTORY_AGE_MS);
  const maxAgeMs = Number.isFinite(configuredAge) && configuredAge > 0 ? configuredAge : DEFAULT_HISTORY_AGE_MS;
  const configuredCount = Number(process.env.ORBIT_HEAVY_OP_HISTORY_COUNT);
  const maxCount = Number.isFinite(configuredCount) && configuredCount > 0
    ? Math.floor(configuredCount)
    : DEFAULT_HISTORY_COUNT;
  while (_heavyOpHistory.length > maxCount) _heavyOpHistory.shift();
  while (_heavyOpHistory.length && nowMono - (_heavyOpHistory[0].endedMono ?? nowMono) > maxAgeMs) {
    _heavyOpHistory.shift();
  }
}

function depthOf(op) {
  let depth = 0;
  let parentId = op.parentId;
  const seen = new Set();
  while (parentId != null && !seen.has(parentId)) {
    seen.add(parentId);
    depth += 1;
    parentId = _openHeavyOps.get(parentId)?.parentId
      ?? _heavyOpHistory.find(candidate => candidate.id === parentId)?.parentId
      ?? null;
  }
  return depth;
}

export function getHeavyOpStaleMs() {
  const configured = Number(process.env.ORBIT_HEAVY_OP_STALE_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_STALE_MS;
}

export function setHeavyOp(label, options = {}) {
  const captureStack = process.env.ORBIT_EVENT_LOOP_CAPTURE_STACKS === '1';
  const startedMono = monoNow();
  const normalizedLabel = String(label || 'unknown');
  const op = {
    id: ++_heavyOpSeq,
    label: normalizedLabel,
    operationId: String(options.operationId || normalizedLabel).slice(0, 120),
    ownerType: options.ownerType === 'request' ? 'request' : 'background',
    requestId: options.requestId || null,
    phaseKind: String(options.phaseKind || 'worker-execution').slice(0, 64),
    startedAt: Date.now(),
    startedMono,
    endedMono: null,
    parentId: _currentHeavyOp?.id ?? null,
    previous: _currentHeavyOp,
    phases: [{ label: normalizedLabel, phaseKind: String(options.phaseKind || 'worker-execution').slice(0, 64), startedMono, endedMono: null }],
    stack: captureStack ? new Error(`heavy operation started: ${normalizedLabel}`).stack : null,
  };
  _openHeavyOps.set(op.id, op);
  _currentHeavyOp = op;
  return op;
}

export function updateHeavyOpLabel(op, label, options = {}) {
  const active = op?.id != null ? _openHeavyOps.get(op.id) : null;
  if (!active) return false;
  const atMono = monoNow();
  const currentPhase = active.phases[active.phases.length - 1];
  if (currentPhase && currentPhase.endedMono == null) currentPhase.endedMono = atMono;
  active.label = String(label || 'unknown');
  active.phaseKind = String(options.phaseKind || active.phaseKind || 'worker-execution').slice(0, 64);
  active.phases.push({ label: active.label, phaseKind: active.phaseKind, startedMono: atMono, endedMono: null });
  return true;
}

export function clearHeavyOp(op) {
  const active = op?.id != null ? _openHeavyOps.get(op.id) : null;
  if (!active) return;
  const endedMono = monoNow();
  active.endedMono = endedMono;
  active.endedAt = Date.now();
  active.elapsedMs = Math.max(0, endedMono - active.startedMono);
  const currentPhase = active.phases[active.phases.length - 1];
  if (currentPhase && currentPhase.endedMono == null) currentPhase.endedMono = endedMono;
  _openHeavyOps.delete(active.id);
  _heavyOpHistory.push(active);
  pruneHistory(endedMono);

  if (_currentHeavyOp?.id === active.id) {
    _currentHeavyOp = active.previous && _openHeavyOps.has(active.previous.id) ? active.previous : null;
  } else {
    let cur = _currentHeavyOp;
    while (cur?.previous) {
      if (cur.previous.id === active.id) {
        cur.previous = active.previous && _openHeavyOps.has(active.previous.id) ? active.previous : null;
        break;
      }
      cur = cur.previous;
    }
  }
}

// A bounded owner (for example the queue watchdog) may stop waiting before the
// underlying, non-abortable operation returns. Release that owner's breadcrumb
// immediately; the operation's eventual clearHeavyOp(op) remains idempotent.
export function clearHeavyOpsByLabel(label) {
  const normalizedLabel = String(label || '');
  if (!normalizedLabel) return 0;
  let cleared = 0;
  for (const op of Array.from(_openHeavyOps.values())) {
    // Phase attribution updates `op.label` while the operation remains open.
    // Bounded owners (notably the queue watchdog) retain the immutable base
    // operation id, so either identity must be able to retire the breadcrumb.
    if (op.label !== normalizedLabel && op.operationId !== normalizedLabel) continue;
    clearHeavyOp(op);
    cleared += 1;
  }
  return cleared;
}

export function clearStaleHeavyOp(now = Date.now(), staleMs = getHeavyOpStaleMs()) {
  let cleared = false;
  for (const op of Array.from(_openHeavyOps.values())) {
    if (now - op.startedAt > staleMs) {
      clearHeavyOp(op);
      cleared = true;
    }
  }
  return cleared;
}

export function getCurrentHeavyOp(opts = {}) {
  clearStaleHeavyOp(Date.now(), Number.isFinite(opts.staleMs) ? opts.staleMs : getHeavyOpStaleMs());
  if (!_currentHeavyOp) return null;
  return {
    id: _currentHeavyOp.id,
    label: _currentHeavyOp.label,
    startedAt: _currentHeavyOp.startedAt,
    startedMono: _currentHeavyOp.startedMono,
    elapsedMs: Math.max(0, monoNow() - _currentHeavyOp.startedMono),
    staleMs: Number.isFinite(opts.staleMs) ? opts.staleMs : getHeavyOpStaleMs(),
    stack: _currentHeavyOp.stack || null,
  };
}

export function getOpenHeavyOpLabels() {
  // Every open op, not just the top of the stack. Concurrent spawns each
  // register their own heavy op; admission checks must be able to match a
  // job against the op that owns it even when a newer op is "current". Keep
  // the immutable operation id alongside the current phase label: governed
  // child I/O receives that base id and must not deadlock when attribution
  // advances the visible label to a more precise phase.
  return [...new Set([..._openHeavyOps.values()].flatMap(op => (
    op.operationId && op.operationId !== op.label
      ? [op.label, op.operationId]
      : [op.label]
  )))];
}

export function getRecentHeavyOp(maxAgeMs = 1000, now = Date.now()) {
  const op = _heavyOpHistory[_heavyOpHistory.length - 1];
  if (!op || now - op.endedAt > maxAgeMs) return null;
  return {
    id: op.id,
    label: op.label,
    startedAt: op.startedAt,
    endedAt: op.endedAt,
    elapsedMs: op.elapsedMs,
    stack: op.stack || null,
  };
}

export function getHeavyOpIntervals(estimatedStartMono, endMono) {
  pruneHistory(endMono);
  const candidates = [..._heavyOpHistory, ..._openHeavyOps.values()];
  return candidates
    .filter(op => op.startedMono <= endMono && (op.endedMono == null || op.endedMono >= estimatedStartMono))
    .map(op => {
      const phases = op.phases
        .filter(phase => phase.startedMono <= endMono && (phase.endedMono == null || phase.endedMono >= estimatedStartMono))
        .map(phase => ({
          label: phase.label,
          phaseKind: phase.phaseKind || op.phaseKind || 'worker-execution',
          startedMono: phase.startedMono,
          endedMono: phase.endedMono,
          overlapMs: Math.max(0, Math.min(phase.endedMono ?? endMono, endMono) - Math.max(phase.startedMono, estimatedStartMono)),
        }));
      return {
        id: op.id,
        parentId: op.parentId,
        depth: depthOf(op),
        label: op.label,
        operationId: op.operationId || op.label,
        ownerType: op.ownerType || 'background',
        requestId: op.requestId || null,
        phaseKind: op.phaseKind || 'worker-execution',
        startedMono: op.startedMono,
        endedMono: op.endedMono,
        durationMs: Math.max(0, (op.endedMono ?? endMono) - op.startedMono),
        ageMs: Math.max(0, endMono - op.startedMono),
        overlapMs: Math.max(0, Math.min(op.endedMono ?? endMono, endMono) - Math.max(op.startedMono, estimatedStartMono)),
        phases,
      };
    })
    .sort((a, b) => b.startedMono - a.startedMono);
}

export function resetHeavyOpBreadcrumbsForTest() {
  _currentHeavyOp = null;
  _openHeavyOps.clear();
  _heavyOpHistory.length = 0;
  _heavyOpSeq = 0;
}

export function withHeavyOp(label, fn) {
  const op = setHeavyOp(label);
  try { return fn(); } finally { clearHeavyOp(op); }
}

export async function withHeavyOpAsync(label, fn) {
  const op = setHeavyOp(label);
  try { return await fn(); } finally { clearHeavyOp(op); }
}
