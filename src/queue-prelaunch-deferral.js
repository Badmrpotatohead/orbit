const STOP_LANGUAGE_PATTERNS = [
  /\bSTOP\b[\s\S]{0,120}\bpending_approval\b/i,
  /\bfail\b[\s\S]{0,80}\badjacent pending work\b/i,
  /\bdo not edit\b[\s\S]{0,120}\bpending prompt\b[\s\S]{0,80}\boverlap/i,
];

const STOP_LANGUAGE_LINE_PATTERNS = [
  /\bSTOP\b.*\bpending_approval\b/i,
  /\bfail\b.*\badjacent pending work\b/i,
  /\bdo not edit\b.*\bpending prompt\b.*\boverlap/i,
  /\b(?:abort|halt|fail|stop)\b.*\b(?:broad adjacent work|vague subsystem overlap|unrelated active queue|semantic overlap)\b/i,
];

const FILE_PATH_RE = /\b(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|(?:src|test|tests|context|electron|scripts|packages|routes|defaults|landing|orbit-mobile)[\\/])[\w .@()+={}\-[\]/\\]+\.[A-Za-z0-9]{1,8}\b/g;

export const PRELAUNCH_DEPENDENCY_NOTE = (promptNumber) =>
  `Dependency #${promptNumber} shipped after this prompt was queued; read its completion/diff before editing.`;

export function parseSupersedes(content = '') {
  const out = [];
  const seen = new Set();
  const text = String(content || '');
  const patterns = [
    /\bsupersedes\s*:?\s*#?\s*(\d+[a-z]*)/gi,
    /\bsuperseding\s+#?\s*(\d+[a-z]*)/gi,
  ];
  for (const re of patterns) {
    for (const match of text.matchAll(re)) {
      const value = String(match[1] || '').trim().toLowerCase();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

export function detectPromptReviewWarnings(content = '') {
  const text = String(content || '');
  const warnings = [];
  if (STOP_LANGUAGE_PATTERNS.some(re => re.test(text))) {
    warnings.push('Pending approval overlap should be handled by Orbit queue deferral, not agent failure.');
  }
  const pathMatches = extractConcretePromptPaths(text);
  const subsystemOnly = /\b(?:completion logs?|projection|queue|pipeline|history)\b/i.test(text) && pathMatches.length === 0;
  if (subsystemOnly) {
    warnings.push('Subsystem wording was detected without concrete file paths; Orbit will warn but not automatically block launch from keywords alone.');
  }
  return warnings;
}

export function sanitizeQueueOverlapStopLanguage(content = '') {
  const lines = String(content || '').split(/\r?\n/);
  return lines
    .filter(line => !STOP_LANGUAGE_LINE_PATTERNS.some(re => re.test(line)))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractConcretePromptPaths(content = '') {
  const seen = new Set();
  const out = [];
  const text = String(content || '').replace(/`/g, '');
  for (const match of text.matchAll(FILE_PATH_RE)) {
    const value = String(match[0] || '').trim().replace(/[.,;:)]+$/, '');
    const key = value.replace(/\\/g, '/').toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

export function mergeDependencyPrelaunchNotes(existingNotes = [], deps = []) {
  const seen = new Set();
  const notes = [];
  for (const note of Array.isArray(existingNotes) ? existingNotes : []) {
    const value = String(note || '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    notes.push(value);
  }
  for (const dep of Array.isArray(deps) ? deps : []) {
    const value = PRELAUNCH_DEPENDENCY_NOTE(dep);
    if (seen.has(value)) continue;
    seen.add(value);
    notes.push(value);
  }
  return notes;
}

export function appendReviewWarnings(reviewText = '', warnings = []) {
  const cleanWarnings = (Array.isArray(warnings) ? warnings : [])
    .map(w => String(w || '').trim())
    .filter(Boolean);
  if (!cleanWarnings.length) return reviewText;

  const prefix = `Orbit queue warning:\n${cleanWarnings.map(w => `- ${w}`).join('\n')}`;
  const text = String(reviewText || '');
  if (!text.trim()) return prefix;
  try {
    const parsed = JSON.parse(text);
    const findings = Array.isArray(parsed.findings) ? parsed.findings.slice() : [];
    for (const warning of cleanWarnings) {
      if (!findings.includes(warning)) findings.push(warning);
    }
    const rewrittenPrompt = typeof parsed.rewrittenPrompt === 'string'
      ? sanitizeQueueOverlapStopLanguage(parsed.rewrittenPrompt)
      : parsed.rewrittenPrompt;
    return JSON.stringify({ ...parsed, findings, rewrittenPrompt });
  } catch {
    if (text.includes(cleanWarnings[0])) return text;
    return `${prefix}\n\n${text}`;
  }
}
