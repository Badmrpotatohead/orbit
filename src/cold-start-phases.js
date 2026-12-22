/**
 * Partition Electron main-process cold-start wall time into named phases.
 *
 * The clock is exclusive: a nested phase pauses its parent, so durations add
 * up instead of overlapping. Time that no phase claims becomes `unaccounted`
 * when the clock is finished against `mainProcessMs`.
 *
 * Kinds mark phases whose mechanism is a fixed sleep, a timeout, or a polling
 * wait. Those are reported separately from the work they surround.
 */

const PHASE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
export const COLD_START_PHASE_KINDS = Object.freeze(['sleep', 'timeout', 'poll']);
const KIND_SET = new Set(COLD_START_PHASE_KINDS);

function hundredths(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 100);
}

function fromHundredths(value) {
  return value / 100;
}

function normalizeKind(kind) {
  return KIND_SET.has(kind) ? kind : null;
}

export function createColdStartPhaseClock({ now = () => process.uptime() * 1000 } = {}) {
  const closed = [];
  const stack = [];
  let finished = false;

  function pushClosed(name, ms, kind) {
    const amount = hundredths(ms);
    if (!PHASE_NAME.test(name) || amount === null || amount <= 0) return;
    closed.push({ name, hundredths: amount, kind: normalizeKind(kind) });
  }

  function begin(name, kind = null) {
    if (finished || !PHASE_NAME.test(String(name || ''))) return;
    const at = now();
    if (stack.length) {
      const parent = stack[stack.length - 1];
      parent.hundredths += Math.max(0, hundredths(at - parent.resumedAt) || 0);
    }
    stack.push({
      name,
      kind: normalizeKind(kind),
      resumedAt: at,
      hundredths: 0,
    });
  }

  function end(name) {
    if (finished || !stack.length) return;
    if (name && stack[stack.length - 1].name !== name) return;
    const at = now();
    const top = stack.pop();
    const elapsed = Math.max(0, hundredths(at - top.resumedAt) || 0);
    const total = top.hundredths + elapsed;
    if (total > 0) closed.push({ name: top.name, hundredths: total, kind: top.kind });
    if (stack.length) stack[stack.length - 1].resumedAt = at;
  }

  function note(name, ms, kind = null) {
    if (finished) return;
    pushClosed(name, ms, kind);
  }

  /**
   * Move a measured child duration out of an already closed parent phase.
   * Refuses the move when the parent does not contain the whole duration, so
   * a server-process measurement from before this wait cannot inflate the sum.
   */
  function carve(fromName, intoName, ms, kind = null) {
    if (finished || !PHASE_NAME.test(String(intoName || ''))) return false;
    const amount = hundredths(ms);
    if (amount === null || amount <= 0) return false;
    const available = closed.reduce((sum, segment) => (
      segment.name === fromName ? sum + segment.hundredths : sum
    ), 0);
    if (available < amount) return false;
    let remaining = amount;
    for (let index = closed.length - 1; index >= 0 && remaining > 0; index -= 1) {
      const segment = closed[index];
      if (segment.name !== fromName || segment.hundredths <= 0) continue;
      const take = Math.min(segment.hundredths, remaining);
      segment.hundredths -= take;
      remaining -= take;
    }
    closed.push({ name: intoName, hundredths: amount, kind: normalizeKind(kind) });
    return true;
  }

  function snapshot(mainProcessMs) {
    const target = hundredths(mainProcessMs);
    const totals = new Map();
    const kinds = new Map();
    for (const segment of closed) {
      if (segment.hundredths <= 0) continue;
      totals.set(segment.name, (totals.get(segment.name) || 0) + segment.hundredths);
      if (segment.kind) kinds.set(segment.name, segment.kind);
    }
    let sum = 0;
    const phases = {};
    const phaseKinds = {};
    for (const [name, value] of totals) {
      if (name === 'unaccounted') continue;
      phases[name] = fromHundredths(value);
      sum += value;
      if (kinds.has(name)) phaseKinds[name] = kinds.get(name);
    }
    if (target !== null) {
      const gap = target - sum;
      if (gap !== 0) phases.unaccounted = fromHundredths(gap);
    }
    return { phases, phaseKinds };
  }

  function finish(mainProcessMs) {
    if (!finished) {
      const limit = Number(mainProcessMs);
      const at = Number.isFinite(limit) ? Math.min(now(), limit) : now();
      // Close in place. end() would re-read now() and push the open phase
      // past the main-process cutoff.
      while (stack.length) {
        const top = stack.pop();
        const elapsed = Math.max(0, hundredths(at - top.resumedAt) || 0);
        const total = top.hundredths + elapsed;
        if (total > 0) closed.push({ name: top.name, hundredths: total, kind: top.kind });
      }
      finished = true;
    }
    return snapshot(mainProcessMs);
  }

  return { begin, end, note, carve, finish, snapshot };
}

/**
 * Normalize a cold-start phase map so named work plus `unaccounted` equals
 * `mainProcessMs`. Invalid maps are rejected. Missing maps stay optional so
 * records written before phase breakdown remain readable.
 */
export function normalizeColdStartPhases(phases, mainProcessMs, phaseKinds) {
  if (phases == null) return { phases: null, phaseKinds: null };
  if (!phases || typeof phases !== 'object' || Array.isArray(phases)) return null;
  const target = hundredths(mainProcessMs);
  if (target === null || target < 0) return null;
  let sum = 0;
  const normalized = {};
  for (const [name, value] of Object.entries(phases)) {
    if (name === 'unaccounted') continue;
    if (!PHASE_NAME.test(name)) return null;
    const amount = hundredths(value);
    if (amount === null || amount < 0) return null;
    if (amount === 0) continue;
    normalized[name] = fromHundredths(amount);
    sum += amount;
  }
  const gap = target - sum;
  if (gap !== 0) normalized.unaccounted = fromHundredths(gap);
  const kinds = {};
  if (phaseKinds && typeof phaseKinds === 'object' && !Array.isArray(phaseKinds)) {
    for (const [name, kind] of Object.entries(phaseKinds)) {
      if (normalized[name] == null || !normalizeKind(kind)) continue;
      kinds[name] = kind;
    }
  }
  return { phases: normalized, phaseKinds: kinds };
}

export function coldStartPhaseSumHundredths(phases) {
  if (!phases || typeof phases !== 'object') return null;
  let sum = 0;
  for (const value of Object.values(phases)) {
    const amount = hundredths(value);
    if (amount === null) return null;
    sum += amount;
  }
  return sum;
}
