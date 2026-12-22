// #8614 — orbit_plan_check: which active project decisions does a plan contradict?
//
// Decisions live in the findings store (project_findings rows with
// decision_status). This module only reads rows handed to it; it owns no store.
//
// The deterministic pass reads polarity, not just topic. Words a decision rules
// out ("never X", "do not X", "instead of X") are compared with what the plan
// adds; words a decision requires are compared with what the plan removes
// ("remove X", "drop X", "replace X with ..."). A topic overlap without either
// contradiction is reported as related, never as a conflict. The optional model
// pass (gated by #8581) reviews the same active decisions and can only add
// conflicts that name an active decision id it was shown.

export const PLAN_CHECK_MAX_PLAN_CHARS = 20_000;
export const PLAN_CHECK_MAX_DECISIONS = 500;
export const PLAN_CHECK_MODEL_MAX_DECISIONS = 40;
export const PLAN_CHECK_RELATED_LIMIT = 5;
const PLAN_CHECK_MAX_PATHS = 40;

// Multi-word cues are matched before single words.
const DECISION_NEGATION_CUES = [
  'must not', 'should not', 'do not', "don't", 'does not', 'never use', 'no longer', 'instead of', 'rather than',
  'never', 'not', 'no', 'avoid', 'avoids', 'without', 'banned', 'ban', 'bans', 'forbid', 'forbids', 'forbidden',
  'refuse', 'refuses', 'disallow', 'disallows', 'prohibit', 'prohibits',
];
const PLAN_REMOVAL_CUES = [
  'stop using', 'get rid of', 'rip out', 'turn off', 'no longer', 'instead of', 'rather than', 'do not', "don't", 'move away from', 'switch away from',
  'remove', 'removes', 'removing', 'drop', 'drops', 'dropping', 'delete', 'deletes', 'deleting', 'stop', 'revert',
  'reverts', 'disable', 'disables', 'disabling', 'replace', 'replaces', 'replacing', 'eliminate', 'retire', 'abandon',
  'undo', 'never', 'avoid', 'without', 'deprecate', 'unwire', 'bypass', 'skip',
];
// A cue's span ends at punctuation, a conjunction, or a preposition, so
// "remove SQLite from the queue" removes SQLite, not the queue.
const SPAN_TERMINATORS = new Set([
  'and', 'but', 'or', 'then', 'so', 'while', 'because', 'with', 'from', 'to', 'into', 'in', 'for', 'of', 'on', 'at',
  'by', 'via', 'onto', 'over', 'when', 'where', 'which', 'that', 'unless', 'until', 'after', 'before', 'than',
]);
// Words that carry no position on their own.
const NEUTRAL_WORDS = new Set([
  'the', 'this', 'that', 'these', 'those', 'there', 'their', 'they', 'them', 'then', 'than', 'what', 'when', 'where',
  'which', 'while', 'with', 'within', 'without', 'from', 'into', 'onto', 'over', 'under', 'about', 'after', 'before',
  'also', 'only', 'just', 'each', 'every', 'some', 'many', 'more', 'most', 'other', 'such', 'same', 'very', 'will',
  'would', 'should', 'could', 'must', 'shall', 'have', 'has', 'had', 'been', 'being', 'were', 'does', 'doing', 'done',
  'make', 'makes', 'made', 'use', 'uses', 'used', 'using', 'keep', 'keeps', 'kept', 'move', 'moves', 'moved', 'back',
  'add', 'adds', 'added', 'adding', 'new', 'any', 'all', 'both', 'either', 'neither', 'never', 'always', 'still',
  'here', 'now', 'again', 'once', 'like', 'want', 'need', 'needs', 'needed', 'plan', 'step', 'steps', 'change',
  'changes', 'changed', 'thing', 'things', 'way', 'ways', 'work', 'works', 'into', 'your', 'our', 'its', 'it',
  'not', 'no', 'nor', 'yes', 'can', 'cannot', 'may', 'might', 'let', 'lets', 'get', 'gets', 'got', 'put', 'puts',
  'set', 'sets', 'go', 'goes', 'went', 'run', 'runs', 'ran', 'via', 'per', 'out', 'off', 'up', 'down', 'too',
  'store', 'stores', 'stored', 'storing', 'switch', 'switches', 'instead', 'rather', 'orbit', 'project',
]);

function stem(word) {
  if (word.length > 5 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith('es') && /(ss|sh|ch|x|z)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

function tokenize(text) {
  return String(text || '').normalize('NFKC').toLocaleLowerCase()
    .match(/[a-z0-9_][a-z0-9_'./-]*[a-z0-9_]|[a-z0-9_]|[.,;:!?()\n]/g) || [];
}

function contentWord(token) {
  const word = token.replace(/^[./-]+|[./-]+$/g, '').replace(/'s$/, '');
  if (word.length < 3 || NEUTRAL_WORDS.has(word) || /^\d+$/.test(word)) return null;
  return stem(word);
}

function matchCue(tokens, index, cues) {
  for (const cue of cues) {
    const parts = cue.split(' ');
    if (parts.every((part, offset) => tokens[index + offset] === part)) return parts.length;
  }
  return 0;
}

// Splits text into words stated plainly and words inside a negating/removing
// span. A cue's own words count as neither.
export function polarityTerms(text, cues) {
  const tokens = tokenize(text);
  const plain = new Set();
  const negated = new Set();
  let inSpan = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (/^[.,;:!?()\n]$/.test(token)) { inSpan = false; continue; }
    const cueLength = matchCue(tokens, index, cues);
    if (cueLength) { inSpan = true; index += cueLength - 1; continue; }
    if (SPAN_TERMINATORS.has(token)) { inSpan = false; continue; }
    const word = contentWord(token);
    if (!word) continue;
    (inSpan ? negated : plain).add(word);
  }
  // A word both ruled out and stated plainly ("use Postgres, never SQLite for
  // Postgres-only data") is ambiguous; it counts on neither side.
  for (const word of [...negated]) {
    if (plain.has(word)) { negated.delete(word); plain.delete(word); }
  }
  return { plain, negated };
}

export function extractPlanPaths(plan, extra = []) {
  const found = [];
  const add = (value) => {
    const path = String(value || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/[.,;:)]+$/, '');
    if (path && !found.includes(path)) found.push(path);
  };
  for (const path of Array.isArray(extra) ? extra : []) add(path);
  const pattern = /(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+|\b[A-Za-z0-9_-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|css|html|py|go|rs|sql|ya?ml|sh|ps1|toml)\b/g;
  for (const match of String(plan || '').matchAll(pattern)) add(match[0]);
  return found.slice(0, PLAN_CHECK_MAX_PATHS);
}

function decisionText(decision) {
  return [decision.assertion, decision.detail].filter(Boolean).join('. ');
}

function decisionPaths(decision) {
  return (Array.isArray(decision.evidence) ? decision.evidence : [])
    .map(item => String(item?.path || '').trim().replace(/\\/g, '/').toLocaleLowerCase())
    .filter(Boolean);
}

function pathMatches(planPaths, decision) {
  const evidencePaths = decisionPaths(decision);
  const text = decisionText(decision).toLocaleLowerCase();
  return planPaths.filter((path) => {
    const lower = path.toLocaleLowerCase();
    return evidencePaths.some(evidence => evidence === lower || evidence.endsWith(`/${lower}`) || lower.endsWith(`/${evidence}`))
      || text.includes(lower);
  });
}

function decisionSource(decision) {
  const source = { store: 'findings', finding_id: decision.id, kind: decision.kind };
  if (decision.origin_run != null) source.origin_run = decision.origin_run;
  if (decision.origin_runner) source.origin_runner = decision.origin_runner;
  if (decision.observed_commit) source.observed_commit = decision.observed_commit;
  const evidence = Array.isArray(decision.evidence) ? decision.evidence : [];
  if (evidence.length) source.evidence = evidence;
  return source;
}

export function presentPlanCheckDecision(decision, extra = {}) {
  return {
    id: decision.id,
    assertion: decision.assertion,
    ...(decision.detail ? { detail: decision.detail } : {}),
    date: decision.created_at || null,
    source: decisionSource(decision),
    ...extra,
  };
}

// Deterministic pass. `decisions` must already be the active decisions.
export function checkPlanDeterministic({ plan, paths = [], decisions = [] } = {}) {
  const planPaths = extractPlanPaths(plan, paths);
  const planPolarity = polarityTerms(plan, PLAN_REMOVAL_CUES);
  const planWords = new Set([...planPolarity.plain, ...planPolarity.negated]);
  const conflicts = [];
  const related = [];
  for (const decision of decisions) {
    if (decision?.decision_status !== 'active') continue;
    const decisionPolarity = polarityTerms(decisionText(decision), DECISION_NEGATION_CUES);
    const ruledOutAdded = [...decisionPolarity.negated].filter(word => word.length >= 4 && planPolarity.plain.has(word));
    const requiredRemoved = [...decisionPolarity.plain].filter(word => word.length >= 4 && planPolarity.negated.has(word));
    const matchedPaths = pathMatches(planPaths, decision);
    if (ruledOutAdded.length || requiredRemoved.length) {
      const reasons = [];
      if (ruledOutAdded.length) reasons.push(`the plan adds ${ruledOutAdded.map(w => `"${w}"`).join(', ')}, which this decision rules out`);
      if (requiredRemoved.length) reasons.push(`the plan removes ${requiredRemoved.map(w => `"${w}"`).join(', ')}, which this decision requires`);
      conflicts.push(presentPlanCheckDecision(decision, {
        found_by: 'deterministic',
        why: `${reasons.join('; ')}.`,
        matched_terms: [...new Set([...ruledOutAdded, ...requiredRemoved])],
        ...(matchedPaths.length ? { matched_paths: matchedPaths } : {}),
      }));
      continue;
    }
    const sharedTerms = [...new Set([...decisionPolarity.plain, ...decisionPolarity.negated])]
      .filter(word => word.length >= 4 && planWords.has(word));
    if (sharedTerms.length >= 2 || matchedPaths.length) {
      related.push(presentPlanCheckDecision(decision, {
        matched_terms: sharedTerms,
        ...(matchedPaths.length ? { matched_paths: matchedPaths } : {}),
        score: sharedTerms.length + 2 * matchedPaths.length,
      }));
    }
  }
  related.sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)));
  return {
    conflicts,
    related: related.slice(0, PLAN_CHECK_RELATED_LIMIT).map(({ score, ...rest }) => rest),
    planPaths,
  };
}

export function buildPlanCheckModelRequest({ plan, decisions }) {
  const list = decisions.map(d => `- id: ${d.id}\n  decision: ${String(d.assertion).replace(/\s+/g, ' ')}${d.detail ? `\n  detail: ${String(d.detail).replace(/\s+/g, ' ').slice(0, 600)}` : ''}`).join('\n');
  const systemPrompt = 'You check an engineering plan against a project\'s recorded decisions. '
    + 'Report a decision only when carrying out the plan would contradict it. Sharing a topic is not a contradiction. '
    + 'Reply with JSON only: {"conflicts":[{"id":"<decision id from the list>","why":"<one sentence>"}]}. Reply {"conflicts":[]} when nothing conflicts.';
  const userPrompt = `Recorded decisions:\n${list}\n\nPlan:\n${String(plan).slice(0, PLAN_CHECK_MAX_PLAN_CHARS)}`;
  return {
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    systemInstruction: { parts: [{ text: systemPrompt }] },
  };
}

// Accepts only ids the model was shown; anything else is dropped.
export function parsePlanCheckModelReply(data, allowedIds) {
  let raw = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || !Array.isArray(parsed.conflicts)) return null;
  const allowed = new Set(allowedIds);
  const seen = new Set();
  const conflicts = [];
  for (const item of parsed.conflicts) {
    const id = String(item?.id || '').trim();
    if (!allowed.has(id) || seen.has(id)) continue;
    seen.add(id);
    conflicts.push({ id, why: String(item?.why || '').trim().slice(0, 400) || null });
  }
  return conflicts;
}

// Orders active decisions for the model: deterministic conflicts, then related,
// then the rest, capped.
export function decisionsForModel(decisions, deterministic) {
  const order = new Map();
  deterministic.conflicts.forEach((d, i) => order.set(d.id, i));
  deterministic.related.forEach((d, i) => { if (!order.has(d.id)) order.set(d.id, 1000 + i); });
  return [...decisions]
    .filter(d => d?.decision_status === 'active')
    .sort((a, b) => (order.get(a.id) ?? 1e6) - (order.get(b.id) ?? 1e6))
    .slice(0, PLAN_CHECK_MODEL_MAX_DECISIONS);
}

// Full check. `model` is optional: { decide() -> {allowed, reason, route}, call(body) -> response }.
// decide() is the #8581 gate; when it refuses, no request is made.
export async function runPlanCheck({ plan, paths = [], decisions = [], model = null, useModel = true } = {}) {
  const active = decisions.filter(d => d?.decision_status === 'active');
  const deterministic = checkPlanDeterministic({ plan, paths, decisions: active });
  const modelInfo = { used: false, reason: null };
  let conflicts = deterministic.conflicts;
  if (!useModel) modelInfo.reason = 'not_requested';
  else if (!active.length) modelInfo.reason = 'no_active_decisions';
  else if (!model || typeof model.decide !== 'function' || typeof model.call !== 'function') modelInfo.reason = 'no_model_route';
  else {
    let access = null;
    try { access = await model.decide(); } catch { access = { allowed: false, reason: 'no_access' }; }
    if (!access?.allowed) {
      modelInfo.reason = access?.reason || 'no_access';
    } else {
      const shown = decisionsForModel(active, deterministic);
      try {
        const reply = await model.call(buildPlanCheckModelRequest({ plan, decisions: shown }));
        const found = parsePlanCheckModelReply(reply, shown.map(d => d.id));
        if (!found) {
          modelInfo.reason = 'model_reply_unreadable';
        } else {
          modelInfo.used = true;
          modelInfo.route = access.route || null;
          const byId = new Map(conflicts.map(c => [c.id, c]));
          for (const hit of found) {
            const existing = byId.get(hit.id);
            if (existing) {
              byId.set(hit.id, { ...existing, found_by: 'deterministic+model', ...(hit.why ? { model_why: hit.why } : {}) });
            } else {
              const decision = shown.find(d => d.id === hit.id);
              byId.set(hit.id, presentPlanCheckDecision(decision, { found_by: 'model', why: hit.why }));
            }
          }
          conflicts = [...byId.values()];
        }
      } catch (error) {
        modelInfo.reason = `model_call_failed: ${String(error?.message || error).slice(0, 200)}`;
      }
    }
  }
  const conflictIds = new Set(conflicts.map(c => c.id));
  return {
    method: modelInfo.used ? 'deterministic+model' : 'deterministic',
    model: modelInfo,
    conflicts,
    related: deterministic.related.filter(d => !conflictIds.has(d.id)),
    plan_paths: deterministic.planPaths,
    active_decisions_checked: active.length,
  };
}
