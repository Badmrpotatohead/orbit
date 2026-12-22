const PLACEHOLDER_OBJECT_TEXT = /^\[object Object\]$/i;

function usefulString(value) {
  const text = String(value ?? '').trim();
  return text && !PLACEHOLDER_OBJECT_TEXT.test(text) ? text : '';
}

function collectDiagnosticParts(value, parts, seen, depth) {
  if (value == null || depth > 8) return;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const text = usefulString(value);
    if (text) parts.push(text);
    return;
  }
  if (typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);

  const code = usefulString(value.code);
  const preferred = ['message', 'reason', 'error', 'detail', 'cause', 'evidence'];
  const nestedParts = [];
  for (const key of preferred) {
    if (!Object.hasOwn(value, key)) continue;
    collectDiagnosticParts(value[key], nestedParts, seen, depth + 1);
  }
  if (!nestedParts.length) {
    for (const [key, item] of Object.entries(value)) {
      if (preferred.includes(key) || key === 'code') continue;
      collectDiagnosticParts(item, nestedParts, seen, depth + 1);
    }
  }
  if (code) parts.push(code);
  parts.push(...nestedParts);
}

/**
 * Collapse errors and nested diagnostic payloads into durable operator text.
 * Object coercion is deliberately forbidden: persisted diagnostics must never
 * degrade to the literal string "[object Object]".
 */
export function diagnosticText(value, fallback = 'Unknown retry failure') {
  const parts = [];
  collectDiagnosticParts(value, parts, new Set(), 0);
  const unique = [];
  for (const part of parts) {
    const text = usefulString(part);
    if (!text || unique.some(existing => existing === text || existing.includes(text))) continue;
    unique.push(text);
  }
  return unique.join(': ') || usefulString(fallback) || 'Unknown retry failure';
}
