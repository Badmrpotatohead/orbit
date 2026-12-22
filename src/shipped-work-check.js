// Shipped-work regression guard for the prompt auto-review.
//
// Pattern this catches: a prompt drafted to BUILD a deliverable that ALREADY
// shipped (because the prior run looked failed/parked/timed-out mid-run, when the
// log actually shows it shipped). Queueing it rebuilds working code from scratch —
// the most destructive way to "fix" a prompt that didn't actually fail. Real cases:
// DanceOS #276 rebuilding #258's 872-line MigrationWizard.tsx (commit 5959842), and
// Orbit #2897 rebuilding #2894's quota drawer (469d2311).
//
// The check is deterministic: it finds source files the prompt names that already
// exist with substantial content AND were committed recently, then (only when the
// prompt reads as a build/rebuild, not a targeted fix) emits a warning the reviewer
// prepends to the review the user sees before approving. I/O is injected so the
// logic is unit-testable.

const SOURCE_EXT = 'tsx?|jsx?|mjs|cjs|vue|svelte|css|scss|py|go|rs|java|rb|php|html';
const FILE_RE = new RegExp(`[A-Za-z0-9_@.\\-]+(?:/[A-Za-z0-9_@.\\-]+)+\\.(?:${SOURCE_EXT})\\b`, 'g');

const SUBSTANTIAL_LINES = 80;     // a file worth not rebuilding
const RECENT_DAYS = 14;           // committed this recently → a likely just-built deliverable
const MAX_CANDIDATES = 20;        // bound git calls

// Build/rebuild intent — these are the prompts where re-creating an existing file
// is a regression. "Fix:/Update:/Tweak:" prompts that touch recent files are normal.
const BUILD_INTENT_RE = /\b(?:re-?run|re-?build|rebuild|re-?implement|re-?port|scaffold|create|implement|from scratch|full (?:design|build|visual) pass|design pass|build (?:out|the|a|new)|new (?:page|screen|component|wizard|ui|flow))\b/i;

export function extractCandidateFiles(promptContent) {
  const text = String(promptContent || '');
  const out = [];
  const seen = new Set();
  for (const m of text.matchAll(FILE_RE)) {
    const raw = m[0].replace(/^[`'"(]+|[`'")]+$/g, '').replace(/\\/g, '/').trim();
    // Ignore obvious non-deliverables.
    if (/(^|\/)(node_modules|dist|build|\.next|coverage)\//i.test(raw)) continue;
    if (/\.(test|spec)\.[a-z]+$/i.test(raw)) continue;
    if (/COMPLETION_LOG/i.test(raw)) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

export function hasBuildIntent(promptContent) {
  const text = String(promptContent || '');
  const firstLine = text.split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
  // A "Fix:/Bugfix:/Hotfix:" titled prompt is a targeted change, not a rebuild.
  if (/^\[?[^\]]*\]?\s*(?:prompt\s*#?\d+\s*[—\-:]\s*)?(fix|bugfix|hotfix|patch|update|tweak|adjust|refactor|polish)\b/i.test(firstLine)) {
    return BUILD_INTENT_RE.test(firstLine); // unless the title itself says rebuild/re-run
  }
  return BUILD_INTENT_RE.test(firstLine) || BUILD_INTENT_RE.test(text.slice(0, 600));
}

// findings: files that exist substantially AND were committed within RECENT_DAYS.
// fileStat(relPath) -> { exists: boolean, lines: number }
// gitLastCommit(relPath) -> { commit, dateIso, message } | null
export function assessOverlap({ candidates, fileStat, gitLastCommit, nowMs }) {
  const findings = [];
  for (const file of candidates) {
    let st;
    try { st = fileStat(file); } catch { st = null; }
    if (!st || !st.exists || (st.lines || 0) < SUBSTANTIAL_LINES) continue;
    let c;
    try { c = gitLastCommit(file); } catch { c = null; }
    if (!c || !c.commit) continue;
    const t = c.dateIso ? Date.parse(c.dateIso) : NaN;
    const ageDays = Number.isFinite(t) ? (nowMs - t) / 86_400_000 : Infinity;
    if (ageDays > RECENT_DAYS || ageDays < -1) continue;
    findings.push({ file, lines: st.lines, commit: c.commit, dateIso: c.dateIso, message: c.message || '', ageDays });
  }
  return findings;
}

export function buildShippedWorkWarning(findings) {
  if (!findings || !findings.length) return null;
  const lines = findings.map((f) => {
    const age = f.ageDays <= 1.5 ? 'yesterday' : `${Math.round(f.ageDays)} days ago`;
    const msg = f.message ? ` "${String(f.message).slice(0, 80)}"` : '';
    return `  • ${f.file} already exists (${f.lines} lines), last committed ${f.commit}${msg} (${age})`;
  });
  return [
    '⚠️ SHIPPED-WORK CHECK — this prompt may REBUILD work that already shipped:',
    ...lines,
    '',
    'Re-implementing files that already shipped regresses working code. Before approving,',
    'confirm this is a targeted fix against the existing code — not a full rebuild. Verify with',
    '`git log -- <file>` or the completion log. If it IS a re-run of a prompt you thought failed,',
    'the log is authoritative over a mid-run timeout you saw: do not queue the rebuild.',
    '',
    '─────────────────────────────────────────────',
    '',
  ].join('\n');
}

// Orchestrator. fileStat + gitLastCommit are injected (real impls do fs/git);
// nowMs defaults to the caller. Returns { findings, warning }.
export function checkShippedWorkOverlap({ promptContent, fileStat, gitLastCommit, nowMs = Date.now() }) {
  if (!hasBuildIntent(promptContent)) return { findings: [], warning: null };
  const candidates = extractCandidateFiles(promptContent);
  if (!candidates.length) return { findings: [], warning: null };
  const findings = assessOverlap({ candidates, fileStat, gitLastCommit, nowMs });
  return { findings, warning: buildShippedWorkWarning(findings) };
}

export async function checkShippedWorkOverlapAsync({ promptContent, fileStat, gitLastCommit, nowMs = Date.now() }) {
  if (!hasBuildIntent(promptContent)) return { findings: [], warning: null };
  const candidates = extractCandidateFiles(promptContent);
  if (!candidates.length) return { findings: [], warning: null };

  const findings = [];
  for (const file of candidates) {
    let st;
    try { st = await fileStat(file); } catch { st = null; }
    if (!st || !st.exists || (st.lines || 0) < SUBSTANTIAL_LINES) continue;

    let commit;
    try { commit = await gitLastCommit(file); } catch { commit = null; }
    if (!commit?.commit) continue;
    const timestamp = commit.dateIso ? Date.parse(commit.dateIso) : NaN;
    const ageDays = Number.isFinite(timestamp) ? (nowMs - timestamp) / 86_400_000 : Infinity;
    if (ageDays > RECENT_DAYS || ageDays < -1) continue;
    findings.push({ file, lines: st.lines, ...commit, ageDays });
  }

  return { findings, warning: buildShippedWorkWarning(findings) };
}
