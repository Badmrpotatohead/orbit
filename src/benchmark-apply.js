// ============================================================================
// Benchmark Mode Phase 1 — Apply contract (#3862, S3 support)
// ----------------------------------------------------------------------------
// Implements the frozen apply contract: build the task prompt (task body +
// frozen output-format wrapper), parse the model's response into an applyResult
// (unified diff OR full-file replacement blocks), and apply it INSIDE a per-run
// worktree (never the main tree). Pure functions where possible; the applier is
// the only side-effecting part and writes only inside the given worktree path.
// ============================================================================

import { spawnSync } from './instrumented-child-process.js';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname, isAbsolute, normalize, relative } from 'node:path';
import { BENCHMARK_OUTPUT_FORMAT } from './benchmark-schema.js';
import { CLAIM_BLOCK_INSTRUCTIONS, stripBenchmarkClaimBlock } from './benchmark-review-foundation.js';

const FULL_FILE_RE = /\*\*\* BEGIN FILE:\s*(.+?)\s*\*\*\*\r?\n([\s\S]*?)\r?\n?\*\*\* END FILE \*\*\*/g;

/**
 * Build the full prompt sent to a model: task body + frozen output wrapper.
 * @param {{ prompt?:string, task?:string, body?:string }} task
 * @returns {string}
 */
export function buildTaskPrompt(task) {
  const body = (task?.prompt ?? task?.task ?? task?.body ?? '').toString().trim();
  const claimInstructions = Array.isArray(task?.goals) && task.goals.length
    ? CLAIM_BLOCK_INSTRUCTIONS
    : '';
  const goalText = Array.isArray(task?.goals) && task.goals.length
    ? `\n\nBenchmark goals:\n${task.goals.map((g, i) => `${i}. ${g}`).join('\n')}\n`
    : '';
  return `${body}${goalText}\n\n${BENCHMARK_OUTPUT_FORMAT}\n${claimInstructions}`;
}

/**
 * Parse a model response into a structured applyResult.
 * @param {string} text
 * @returns {{ kind:'full_file'|'diff'|'none', files:Array<{path,content}>, diff:string|null }}
 */
export function parseModelOutput(text) {
  const raw = stripBenchmarkClaimBlock(text);

  // FORMAT B — full-file replacement blocks take precedence when present.
  const files = [];
  let m;
  FULL_FILE_RE.lastIndex = 0;
  while ((m = FULL_FILE_RE.exec(raw)) !== null) {
    const path = m[1].trim();
    const content = m[2];
    if (path) files.push({ path, content });
  }
  if (files.length) return { kind: 'full_file', files, diff: null };

  // FORMAT A — unified diff, either fenced ```diff or a raw "diff --git" block.
  const fenced = raw.match(/```(?:diff|patch)?\s*\r?\n([\s\S]*?)```/);
  let diff = null;
  if (fenced && /(^|\n)(diff --git |--- |\+\+\+ |@@ )/.test(fenced[1])) {
    diff = fenced[1];
  } else {
    const idx = raw.indexOf('diff --git ');
    if (idx !== -1) diff = raw.slice(idx);
  }
  if (diff && diff.trim()) {
    let body = diff.replace(/\r\n/g, '\n');
    if (!body.endsWith('\n')) body += '\n';
    return { kind: 'diff', files: [], diff: body };
  }

  return { kind: 'none', files: [], diff: null };
}

/** Guard: reject paths that escape the worktree root. */
function safeJoin(root, relPath) {
  const cleaned = String(relPath).replace(/^[\\/]+/, '');
  const full = normalize(join(root, cleaned));
  const rel = relative(root, full);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`unsafe path escapes worktree: ${relPath}`);
  }
  return full;
}

/**
 * Apply an applyResult inside a worktree.
 * @param {string} worktreePath  absolute path to the per-run worktree
 * @param {object} applyResult   from parseModelOutput
 * @returns {{ ok:boolean, kind:string, filesChanged:string[], error:string|null }}
 */
export function applyToWorktree(worktreePath, applyResult) {
  if (!worktreePath) return { ok: false, kind: 'none', filesChanged: [], error: 'worktreePath required' };
  if (!applyResult || applyResult.kind === 'none') {
    return { ok: false, kind: 'none', filesChanged: [], error: 'no applicable output (model returned neither a diff nor file blocks)' };
  }

  if (applyResult.kind === 'full_file') {
    const filesChanged = [];
    try {
      for (const f of applyResult.files) {
        const full = safeJoin(worktreePath, f.path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, f.content, 'utf8');
        filesChanged.push(f.path.replace(/^[\\/]+/, '').replace(/\\/g, '/'));
      }
    } catch (err) {
      return { ok: false, kind: 'full_file', filesChanged, error: err.message };
    }
    return { ok: true, kind: 'full_file', filesChanged, error: null };
  }

  // unified diff -> git apply inside the worktree
  const patchPath = join(worktreePath, `.orbit-bench-patch-${Date.now()}.diff`);
  try {
    writeFileSync(patchPath, applyResult.diff, 'utf8');
    // Try strict first, then relaxed whitespace, then 3-way.
    const attempts = [
      ['apply', '--whitespace=nowarn', patchPath],
      ['apply', '--whitespace=fix', patchPath],
      ['apply', '--3way', '--whitespace=nowarn', patchPath],
    ];
    let lastErr = '';
    for (const args of attempts) {
      const r = spawnSync('git', args, {
        cwd: worktreePath, encoding: 'utf8', timeout: 30_000,
        windowsHide: process.platform === 'win32',
      });
      if (r.status === 0) {
        const filesChanged = filesFromDiff(applyResult.diff);
        return { ok: true, kind: 'diff', filesChanged, error: null };
      }
      lastErr = (r.stderr || r.stdout || '').trim() || `git ${args.join(' ')} exit ${r.status}`;
    }
    return { ok: false, kind: 'diff', filesChanged: [], error: `git apply failed: ${lastErr}` };
  } catch (err) {
    return { ok: false, kind: 'diff', filesChanged: [], error: err.message };
  } finally {
    try { rmSync(patchPath, { force: true }); } catch { /* best effort */ }
  }
}

/** Extract changed file paths from a unified diff's +++ / diff --git headers. */
export function filesFromDiff(diff) {
  const out = new Set();
  for (const line of String(diff).split('\n')) {
    let mm = line.match(/^\+\+\+ b\/(.+)$/);
    if (mm && mm[1] !== '/dev/null') { out.add(mm[1].trim()); continue; }
    mm = line.match(/^diff --git a\/.+ b\/(.+)$/);
    if (mm) out.add(mm[1].trim());
  }
  return [...out];
}
