const DIAGNOSTIC_POOL_MAX_ENTRIES = 512;
const DIAGNOSTIC_POOL_MAX_BYTES = 128 * 1024;
const DIAGNOSTIC_TEXT_MAX_BYTES = 2 * 1024;

const pool = new Map();
let retainedBytes = 0;

function looksDiagnostic(value) {
  return /(?:guard binary|process APIs|unavailable|diagnostic|deferred|failed|error|timeout|not[- ]ready)/i.test(value);
}

/** Return one canonical string instance for repeated bounded diagnostics. */
export function internDiagnosticString(value) {
  if (typeof value !== 'string' || !looksDiagnostic(value)) return value;
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > DIAGNOSTIC_TEXT_MAX_BYTES) return value;
  const existing = pool.get(value);
  if (existing !== undefined) return existing;
  while (pool.size >= DIAGNOSTIC_POOL_MAX_ENTRIES || retainedBytes + bytes > DIAGNOSTIC_POOL_MAX_BYTES) {
    const oldest = pool.keys().next();
    if (oldest.done) break;
    retainedBytes -= Buffer.byteLength(oldest.value, 'utf8');
    pool.delete(oldest.value);
  }
  pool.set(value, value);
  retainedBytes += bytes;
  return value;
}

export function internDiagnosticStrings(value, seen = new WeakSet()) {
  if (typeof value === 'string') return internDiagnosticString(value);
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) value[index] = internDiagnosticStrings(value[index], seen);
    return value;
  }
  for (const key of Object.keys(value)) value[key] = internDiagnosticStrings(value[key], seen);
  return value;
}

export function diagnosticStringPoolSnapshot() {
  return { entries: pool.size, retainedBytes, maxBytes: DIAGNOSTIC_POOL_MAX_BYTES };
}

export function resetDiagnosticStringPoolForTests() {
  pool.clear();
  retainedBytes = 0;
}
