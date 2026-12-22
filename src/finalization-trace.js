const traces = new Map();

function rowKey(rowId) {
  const id = Number(rowId);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function clean(value, fallback = 'none') {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text || fallback;
}

function stateFor(rowId) {
  const key = rowKey(rowId);
  if (key == null) return null;
  let state = traces.get(key);
  if (!state) {
    state = { path: [], summarized: false };
    traces.set(key, state);
  }
  return { key, state };
}

export function recordFinalizationTrace({ rowId, event, detail, path, log = () => {} } = {}) {
  const current = stateFor(rowId);
  if (!current) return false;
  if (path && !current.state.summarized) current.state.path.push(clean(path));
  log(`[finalize-trace] q${current.key} event=${clean(event, 'unknown')} detail=${clean(detail)}`);
  return true;
}

export function summarizeFinalizationTrace({ rowId, verdict, detail, log = () => {} } = {}) {
  const current = stateFor(rowId);
  if (!current || current.state.summarized) return false;
  const verdictToken = `verdict=${clean(verdict, 'unknown')}`;
  if (current.state.path.at(-1) !== verdictToken) current.state.path.push(verdictToken);
  current.state.summarized = true;
  log(`[finalize-trace] q${current.key} path=${current.state.path.join(' > ')} detail=${clean(detail)}`);
  const timer = setTimeout(() => traces.delete(current.key), 10 * 60 * 1000);
  timer.unref?.();
  return true;
}

export function inspectFinalizationTrace(rowId) {
  const current = traces.get(rowKey(rowId));
  return current ? { path: [...current.path], summarized: current.summarized } : null;
}

