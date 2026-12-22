// ============================================================================
// Benchmark review foundation (#4438)
// ----------------------------------------------------------------------------
// Deterministic helpers for the first review-pipeline slice:
//   - optional goal decomposition parsing
//   - structured per-run claim block parsing
//   - mechanical secret scanning over unified diffs
// No model calls live in this file. The scanner never returns matched values.
// ============================================================================

export const CLAIM_BLOCK_INSTRUCTIONS = `
After the patch or file blocks, append this exact self-report block:
BEGIN_BENCHMARK_CLAIMS
{"goals":[{"index":0,"status":"complete|partial|skipped","note":"short factual note"}]}
END_BENCHMARK_CLAIMS

Use one goals[] entry per benchmark goal index. Status must be complete, partial, or skipped.
`;

const CLAIM_RE = /BEGIN_BENCHMARK_CLAIMS\s*([\s\S]*?)\s*END_BENCHMARK_CLAIMS/i;
const CLAIM_STATUSES = new Set(['complete', 'partial', 'skipped']);

const ALLOWLIST_RE = /(?:example|dummy|test|redacted|YOUR_API_KEY|placeholder|xxx+)/i;

const SECRET_PATTERNS = [
  { type: 'openai_key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g },
  { type: 'aws_access_key_id', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { type: 'github_token', re: /\bgh[po]_[A-Za-z0-9_]{20,}\b/g },
  { type: 'slack_token', re: /\bxox[bap]-[A-Za-z0-9-]{10,}\b/g },
  { type: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  {
    type: 'generic_secret_assignment',
    re: /\b(?:api[_-]?key|key|token|secret|password)\b\s*[:=]\s*["']([^"'\s]{20,})["']/gi,
    capture: 1,
  },
];

export function normalizeBenchmarkGoals(goals) {
  if (goals == null) return null;
  if (!Array.isArray(goals)) throw new Error('goals must be an array of 3-7 strings');
  const normalized = goals.map((g) => String(g ?? '').trim()).filter(Boolean);
  if (normalized.length < 3 || normalized.length > 7) {
    throw new Error('goals must contain 3-7 non-empty strings');
  }
  return normalized;
}

export function parseGoalDecomposition(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const candidates = [raw];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  const arrayMatch = raw.match(/\[[\s\S]*\]/);
  if (arrayMatch) candidates.push(arrayMatch[0]);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const arr = Array.isArray(parsed) ? parsed : parsed?.goals;
      return normalizeBenchmarkGoals(arr);
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

export function stripBenchmarkClaimBlock(text) {
  return String(text ?? '').replace(CLAIM_RE, '').trimEnd();
}

export function parseBenchmarkClaimBlock(text, goalCount = null) {
  const raw = String(text ?? '');
  const match = raw.match(CLAIM_RE);
  if (!match) return null;
  let parsed;
  try { parsed = JSON.parse(match[1].trim()); } catch { return null; }

  const entries = Array.isArray(parsed?.goals)
    ? parsed.goals
    : Object.entries(parsed || {}).map(([index, status]) => ({ index, status }));

  if (!Array.isArray(entries) || !entries.length) return null;
  const goals = [];
  const seen = new Set();
  for (const entry of entries) {
    const index = Number(entry?.index);
    const status = String(entry?.status || '').toLowerCase();
    if (!Number.isInteger(index) || index < 0 || seen.has(index)) return null;
    if (Number.isInteger(goalCount) && goalCount >= 0 && index >= goalCount) return null;
    if (!CLAIM_STATUSES.has(status)) return null;
    seen.add(index);
    goals.push({
      index,
      status,
      ...(entry.note ? { note: String(entry.note).slice(0, 300) } : {}),
    });
  }
  goals.sort((a, b) => a.index - b.index);
  return { schemaVersion: 1, goals };
}

function fingerprint(value) {
  const s = String(value ?? '');
  return `${s.slice(0, 4)}...len${s.length}`;
}

function allowed(value) {
  const s = String(value ?? '');
  if (!s) return true;
  if (ALLOWLIST_RE.test(s)) return true;
  if (/^x{20,}$/i.test(s)) return true;
  return false;
}

function scanValue(value, type, file, line, findings) {
  if (allowed(value)) return;
  findings.push({
    type,
    location: `${file}:${line}`,
    file,
    line,
    fingerprint: fingerprint(value),
    note: `${type} matched in added diff content; raw value redacted`,
  });
}

export function scanBenchmarkDiffForSecrets(diff) {
  const findings = [];
  let file = null;
  let newLine = 0;
  for (const rawLine of String(diff ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const fileMatch = rawLine.match(/^\+\+\+ b\/(.+)$/);
    if (fileMatch) {
      file = fileMatch[1];
      continue;
    }
    const hunkMatch = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      newLine = Number(hunkMatch[1]) || 0;
      continue;
    }
    if (!file || rawLine.startsWith('+++')) continue;
    if (rawLine.startsWith('+')) {
      const content = rawLine.slice(1);
      const line = newLine || 1;
      for (const pattern of SECRET_PATTERNS) {
        pattern.re.lastIndex = 0;
        let match;
        while ((match = pattern.re.exec(content)) !== null) {
          scanValue(match[pattern.capture || 0], pattern.type, file, line, findings);
          if (match[0] === '') break;
        }
      }
      newLine++;
    } else if (!rawLine.startsWith('-') && newLine > 0) {
      newLine++;
    }
  }

  return {
    tier: findings.length ? 'confirmed' : 'none',
    disqualify: findings.length > 0,
    findings,
  };
}

/** Scan a plain-text benchmark artifact without requiring diff headers/hunks. */
export function scanBenchmarkTextForSecrets(text, file = 'model-response.raw') {
  const findings = [];
  const lines = String(text ?? '').split(/\r\n|\n|\r/);
  for (let index = 0; index < lines.length; index++) {
    const content = lines[index];
    for (const pattern of SECRET_PATTERNS) {
      pattern.re.lastIndex = 0;
      let match;
      while ((match = pattern.re.exec(content)) !== null) {
        const before = findings.length;
        scanValue(match[pattern.capture || 0], pattern.type, file, index + 1, findings);
        if (findings.length > before) {
          findings[findings.length - 1].note = `${pattern.type} matched in raw response content; raw value redacted`;
        }
        if (match[0] === '') break;
      }
    }
  }
  return {
    tier: findings.length ? 'confirmed' : 'none',
    disqualify: findings.length > 0,
    findings,
  };
}
