// Shape check for site.json edits.
//
// The submitted document must be structurally identical to the one on disk:
// same keys, same nesting, strings wherever strings were. Lists may grow or
// shrink, but every entry must carry exactly the fields the existing entries
// carry. Returns human-readable problems; empty means valid.
//
// sivants-api carries its own CommonJS copy of this rule for the published
// path. Keep the two in step if the limits change.

export const MAX_STRING_LENGTH = 4000;
export const MAX_ARRAY_LENGTH = 50;
export const MAX_DOC_BYTES = 64 * 1024;

export function validateShape(current: unknown, next: unknown, path = ''): string[] {
  const at = path || 'document';
  const problems: string[] = [];

  if (typeof current === 'string') {
    if (typeof next !== 'string') {
      problems.push(`${at} must be text`);
    } else if (next.length > MAX_STRING_LENGTH) {
      problems.push(`${at} is longer than ${MAX_STRING_LENGTH} characters`);
    }
    return problems;
  }

  if (Array.isArray(current)) {
    if (!Array.isArray(next)) return [`${at} must be a list`];
    if (next.length > MAX_ARRAY_LENGTH) return [`${at} has more than ${MAX_ARRAY_LENGTH} entries`];
    const template = current[0];
    if (template === undefined) return next.length ? [`${at} cannot take entries`] : [];
    next.forEach((entry, i) => {
      problems.push(...validateShape(template, entry, `${at}[${i}]`));
    });
    return problems;
  }

  if (current && typeof current === 'object') {
    if (!next || typeof next !== 'object' || Array.isArray(next)) return [`${at} must be a section`];
    const expected = Object.keys(current as object).sort();
    const received = Object.keys(next as object).sort();
    const added = received.filter((k) => !expected.includes(k));
    const missing = expected.filter((k) => !received.includes(k));
    if (added.length) problems.push(`${at} has unknown field(s): ${added.join(', ')}`);
    if (missing.length) problems.push(`${at} is missing field(s): ${missing.join(', ')}`);
    for (const key of expected) {
      if (received.includes(key)) {
        problems.push(...validateShape(
          (current as Record<string, unknown>)[key],
          (next as Record<string, unknown>)[key],
          path ? `${path}.${key}` : key,
        ));
      }
    }
    return problems;
  }

  return [`${at} has an unsupported value`];
}
