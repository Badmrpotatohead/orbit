// ── #3913 — Coordinator advisor pass ────────────────────────────────────────
// An OPTIONAL second critic that runs AFTER orbit_decompose produces the raw
// plan and BEFORE Plan Review. It critiques and revises the plan for coverage
// gaps, bad phase splits, same-file conflicts, and vague subtasks. It REVISES
// the plan only — it never executes, spawns a worktree, or runs a subtask.
//
// No model call: orbit_decompose hands the calling agent the audit criteria and
// the agent may submit its own revision (see applyAdvisorRevision).
import { resolveCoordinatorAdvisorConfig } from './config.js';

const COMPLEXITY_VALUES = ['low', 'medium', 'high'];

const PRECONDITION_REFERENCE_RE = /\b(?:phase|part|stage|subtask|task|step|item)\s*#?\s*\d+\b/i;
const PRECONDITION_CUE_RE = /\b(?:only\s+after|after|once|until|depends?\s+on|blocked\s+by|requires?|waiting\s+for|before|when)\b/i;
const PHASE_REFERENCE_RE = /\b(?:phase|part|stage)\s*#?\s*(\d+)\b/ig;
const SUBTASK_REFERENCE_RE = /\b(?:subtask|task|step|item)\s*(index\s*)?#?\s*(\d+)\b/ig;

function preconditionSentences(prompt) {
  return String(prompt || '')
    .split(/(?<=[.!?])\s+|\r?\n+/)
    .map(sentence => sentence.trim())
    .filter(sentence => PRECONDITION_REFERENCE_RE.test(sentence) && PRECONDITION_CUE_RE.test(sentence));
}

function preconditionError(subtaskIndex, sentence, reason) {
  const error = new Error(`Unresolvable subtask precondition for subtask ${subtaskIndex + 1}: ${reason}. Offending sentence: "${sentence}"`);
  error.code = 'UNRESOLVABLE_SUBTASK_PRECONDITION';
  error.offendingSentence = sentence;
  return error;
}

function dependencyCreatesCycle(subtasks, fromIndex, dependencyIndex) {
  const visited = new Set();
  const visit = (index) => {
    if (index === fromIndex) return true;
    if (visited.has(index)) return false;
    visited.add(index);
    const dependencies = Array.isArray(subtasks[index]?.depends_on) ? subtasks[index].depends_on : [];
    return dependencies.some(next => Number.isInteger(next) && visit(next));
  };
  return visit(dependencyIndex);
}

/**
 * Convert explicit prompt preconditions into plan-index dependencies.
 *
 * A phrase is considered only when it contains both a precondition cue and a
 * numeric phase/subtask reference. This deliberately avoids title, ordering,
 * and bare phase-number inference. The queue converts these plan indices to
 * durable subtask IDs atomically when the coordinator is finalized.
 *
 * @param {Array<{prompt?: string, phase?: number, depends_on?: unknown[]}>} subtasks
 * @returns {Array<{subtaskIndex: number, dependencyIndices: number[], sentence: string}>}
 * @throws {Error} when an explicit precondition cannot safely become an edge
 */
export function resolvePromptPreconditionDependencies(subtasks) {
  if (!Array.isArray(subtasks)) return [];
  const resolved = [];

  for (let subtaskIndex = 0; subtaskIndex < subtasks.length; subtaskIndex++) {
    const subtask = subtasks[subtaskIndex] || {};
    for (const sentence of preconditionSentences(subtask.prompt)) {
      const dependencies = new Set();
      let phaseMatch;
      PHASE_REFERENCE_RE.lastIndex = 0;
      while ((phaseMatch = PHASE_REFERENCE_RE.exec(sentence)) !== null) {
        const phase = Number(phaseMatch[1]);
        const matches = subtasks
          .map((candidate, index) => ({ candidate, index }))
          .filter(({ candidate, index }) => index !== subtaskIndex && Number(candidate?.phase) === phase);
        if (matches.length === 0) {
          throw preconditionError(subtaskIndex, sentence, `phase ${phase} does not resolve to another subtask`);
        }
        for (const { index } of matches) dependencies.add(index);
      }

      let subtaskMatch;
      SUBTASK_REFERENCE_RE.lastIndex = 0;
      while ((subtaskMatch = SUBTASK_REFERENCE_RE.exec(sentence)) !== null) {
        const isZeroBasedIndex = Boolean(subtaskMatch[1]);
        const referencedNumber = Number(subtaskMatch[2]);
        const dependencyIndex = isZeroBasedIndex ? referencedNumber : referencedNumber - 1;
        if (!Number.isInteger(dependencyIndex) || dependencyIndex < 0 || dependencyIndex >= subtasks.length || dependencyIndex === subtaskIndex) {
          throw preconditionError(subtaskIndex, sentence, `subtask reference ${referencedNumber} does not resolve to another subtask`);
        }
        dependencies.add(dependencyIndex);
      }

      if (dependencies.size === 0) {
        throw preconditionError(subtaskIndex, sentence, 'no referenced phase or subtask could be resolved');
      }

      const currentPhase = Number(subtask.phase) || 1;
      for (const dependencyIndex of dependencies) {
        const dependencyPhase = Number(subtasks[dependencyIndex]?.phase) || 1;
        if (dependencyPhase > currentPhase) {
          throw preconditionError(subtaskIndex, sentence, `dependency points to later phase ${dependencyPhase}`);
        }
        if (dependencyCreatesCycle(subtasks, subtaskIndex, dependencyIndex)) {
          throw preconditionError(subtaskIndex, sentence, `dependency on subtask ${dependencyIndex + 1} creates a cycle`);
        }
      }

      const existing = Array.isArray(subtask.depends_on) ? subtask.depends_on : [];
      const merged = [...new Set([...existing, ...dependencies])];
      subtask.depends_on = merged;
      resolved.push({ subtaskIndex, dependencyIndices: [...dependencies], sentence });
    }
  }

  return resolved;
}

// Coerce one advisor-returned subtask to the canonical decompose shape so the
// revised plan obeys the exact same contract the raw plan does.
export function normalizeAdvisorSubtask(st) {
  const out = {};
  out.title = (st && typeof st.title === 'string' && st.title.trim()) ? st.title : 'Untitled subtask';
  out.prompt = (st && typeof st.prompt === 'string' && st.prompt.trim()) ? st.prompt : out.title;
  out.phase = (st && typeof st.phase === 'number' && st.phase >= 1) ? Math.floor(st.phase) : 1;
  out.files_touched = Array.isArray(st?.files_touched) ? st.files_touched.filter(f => typeof f === 'string') : [];
  out.depends_on = Array.isArray(st?.depends_on) ? st.depends_on : [];
  const cx = typeof st?.complexity === 'string' ? st.complexity.trim().toLowerCase() : '';
  out.complexity = COMPLEXITY_VALUES.includes(cx) ? cx : 'high';
  const mdl = typeof st?.model === 'string' ? st.model.trim() : '';
  out.model = (mdl && !['auto', 'default', 'none', 'n/a'].includes(mdl.toLowerCase())) ? mdl : null;
  return out;
}

// Recompute coordinator plan warnings (depends_on validation + same-file
// conflicts + vague prompt/title) for a finalized subtask list. Mutates each
// subtask's depends_on to the cleaned indices. Mirrors the inline decompose
// logic so the revised plan's warnings stay consistent with the raw plan's.
export function buildPlanWarnings(subtasks) {
  const warnings = [];

  // Validate depends_on indices
  for (let i = 0; i < subtasks.length; i++) {
    const st = subtasks[i];
    const raw = Array.isArray(st.depends_on) ? st.depends_on : [];
    const clean = [];
    for (const idx of raw) {
      const n = Number(idx);
      if (!Number.isInteger(n) || n < 0 || n >= subtasks.length || n === i) {
        warnings.push({ kind: 'invalid-depends-on', subtaskIndex: i, badIndex: idx,
          reason: (n === i) ? 'self-reference' : 'out-of-bounds-or-non-integer' });
        continue;
      }
      clean.push(n);
    }
    st.depends_on = clean;
  }

  // Same-file conflict detection
  const filePattern = /(?:^|\s)([\w./\\-]+\.\w{1,8})(?:\s|$|[,;:])/g;
  const fileMentions = new Map();
  for (let i = 0; i < subtasks.length; i++) {
    const st = subtasks[i];
    const explicitFiles = st.files_touched.length > 0 ? st.files_touched : null;
    if (explicitFiles) {
      for (const fp of explicitFiles) {
        const normalized = fp.replace(/\\/g, '/');
        if (!fileMentions.has(normalized)) fileMentions.set(normalized, []);
        fileMentions.get(normalized).push(i);
      }
      continue;
    }
    const text = st.prompt + ' ' + st.title;
    let match;
    while ((match = filePattern.exec(text)) !== null) {
      const fp = match[1].replace(/\\/g, '/');
      if (!fileMentions.has(fp)) fileMentions.set(fp, []);
      fileMentions.get(fp).push(i);
    }
    filePattern.lastIndex = 0;
  }
  for (const [fp, indices] of fileMentions) {
    if (indices.length >= 2) {
      warnings.push({ type: 'same_file_conflict',
        message: `File "${fp}" mentioned in subtasks ${indices.map(i => i + 1).join(', ')} — potential merge conflict.`,
        subtasks: indices });
    }
  }

  // Vague prompt detection
  for (let i = 0; i < subtasks.length; i++) {
    const st = subtasks[i];
    if (st.prompt.length < 80) warnings.push({ type: 'vague_prompt', message: `Subtask ${i + 1} ("${st.title}") has a very short prompt (${st.prompt.length} chars).`, subtasks: [i] });
    if (st.title.length < 15) warnings.push({ type: 'vague_title', message: `Subtask ${i + 1} has a very short title (${st.title.length} chars): "${st.title}"`, subtasks: [i] });
  }

  return warnings;
}


export const ADVISOR_AUDIT_CRITERIA = Object.freeze([
  'COVERAGE GAPS: work the original task requires that no subtask covers.',
  'BAD PHASE SPLITS: subtasks placed in the wrong phase (a dependency running in parallel with the thing it depends on, or sequential work that could safely parallelize).',
  'SAME-FILE CONFLICTS: two subtasks editing the same file. Prefer each file owned by exactly one subtask; if unavoidable, encode the ordering via phase/depends_on so they never run in parallel.',
  'VAGUE SUBTASKS: titles or prompts too thin to execute well. Make them concrete and self-contained (files to touch and acceptance criteria).',
]);

/**
 * Raw material for the advisor review, returned to the calling agent. Orbit
 * makes no model call: the agent that wrote the plan critiques it itself and
 * may hand a revision back through orbit_decompose's advisor_revision argument.
 */
export function buildAdvisorReviewInput(maxSubtasks) {
  return {
    audit_criteria: ADVISOR_AUDIT_CRITERIA,
    rules: [
      `At most ${maxSubtasks} subtasks.`,
      'Same subtask schema as the plan. depends_on indices refer to positions in the revised subtasks array (0-based).',
      'phase numbers start at 1; phase-1 subtasks must not depend on anything; higher phases wait for lower phases.',
    ],
    revision_schema: {
      shared_context: 'string — context every subtask needs',
      subtasks: '[ same shape as the submitted subtasks ]',
      summary: '1-3 sentences describing what you changed and why',
      changes: ['short bullet describing each concrete revision'],
    },
    instruction: 'Before submitting, audit your plan against audit_criteria. Submit the plan as subtasks. If the audit made you revise it, submit the original as subtasks and the improved version as advisor_revision; otherwise omit advisor_revision.',
  };
}

/**
 * Build the stored advisor blob from a revision the calling agent supplied.
 * Same shape the model-run advisor stored, so Plan Review renders it unchanged.
 * Returns { skipped: true } when the advisor is toggled off, { applied: false }
 * when the revision is unusable, else { applied: true, ... revised }.
 */
export function applyAdvisorRevision({ revision, rawPlan, maxSubtasks, diskConfig }) {
  const cfg = resolveCoordinatorAdvisorConfig(diskConfig);
  if (!cfg.enabled || !revision) return { skipped: true };
  const base = { model: 'calling-agent', requestedModel: 'calling-agent', billingSource: 'calling_agent' };
  if (typeof revision !== 'object' || !Array.isArray(revision.subtasks) || revision.subtasks.length === 0) {
    return { ...base, applied: false, error: 'advisor_revision contained no subtasks' };
  }
  return {
    ...base,
    applied: true,
    costUSD: 0,
    inputTokens: 0,
    outputTokens: 0,
    summary: typeof revision.summary === 'string' ? revision.summary.trim() : '',
    changes: Array.isArray(revision.changes) ? revision.changes.filter(c => typeof c === 'string') : [],
    revised: {
      shared_context: typeof revision.shared_context === 'string' ? revision.shared_context : (rawPlan.shared_context || ''),
      subtasks: revision.subtasks.slice(0, maxSubtasks).map(normalizeAdvisorSubtask),
    },
  };
}
