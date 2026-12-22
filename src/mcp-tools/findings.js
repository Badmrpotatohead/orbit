import { runGitInWorker } from '../git-executor.js';
import { gitCommitReader } from '../git-commit-reader.js';
import { wrongProjectEvidence } from '../project-findings-input.js';

import { getDb as defaultGetDb } from '../queue.js';
import { getAllProjects, getProject } from '../config.js';
import { scanForSecrets } from '../apollo/secret-scan.js';
import {
  FINDING_ACTIONS,
  FINDING_STATUSES,
  FINDINGS_MAX_ITEMS,
  addProjectFinding,
  extractFindingSearchTerms,
  attachDecisionReplacements,
  checkProjectDecisionSupersede,
  markProjectFinding,
  mostCommonFindingEvidenceCommit,
  searchProjectFindings,
  supersedeProjectDecision,
  validateFindingInput,
} from '../project-findings.js';
import { recordProjectFindingsToolCall } from '../project-findings-wiki.js';
import { listWatchedSessions } from '../watched-session-store.js';
import { watchedSessionEvent } from './app-read-history.js';
import { pendingApprovalPayload } from '../destructive-op-gate.js';
import { PLAN_CHECK_MAX_DECISIONS, PLAN_CHECK_MAX_PLAN_CHARS, runPlanCheck } from '../decision-plan-check.js';

// Author access follows resolved credential identity, never transport. This is
// intentionally independent of findings' project/run capability policy below.
function isDirectAuthorSession(context) {
  return context.options?.authorization?.authority === 'operator';
}

export function normalizeFindingsAdd(value) {
  const corrections = [];
  if (typeof value === 'string') {
    try { value = JSON.parse(value); corrections.push('Parsed findings JSON string.'); } catch { return { findings: value, corrections }; }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    value = [value];
    corrections.push('Wrapped single finding in an array.');
  }
  const synonyms = { bug: 'issue', error: 'issue', problem: 'issue', limitation: 'constraint',
    rule: 'constraint', fact: 'behavior', behaviour: 'behavior', observation: 'behavior', workaround: 'procedure',
    tip: 'procedure', failure: 'failed_approach', 'failed approach': 'failed_approach' };
  const findings = Array.isArray(value) ? value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const finding = { ...item };
    const correct = field => corrections.push(`Finding ${index + 1}: corrected ${field}.`);
    if (finding.scope == null) { finding.scope = 'project'; correct('missing scope to project'); }
    if (typeof finding.kind === 'string') {
      const normalized = finding.kind.trim().toLowerCase().replace(/-/g, '_');
      const kind = synonyms[normalized] || normalized;
      if (kind !== finding.kind && ['behavior', 'procedure', 'constraint', 'failed_approach', 'issue'].includes(kind)) {
        finding.kind = kind; correct(`kind to ${kind}`);
      }
    }
    if (typeof finding.evidence === 'string') { finding.evidence = [finding.evidence]; correct('evidence array'); }
    if (Array.isArray(finding.evidence)) finding.evidence = finding.evidence.map(evidence => {
      if (typeof evidence !== 'string') return evidence;
      correct('bare evidence path');
      return { path: evidence };
    });
    return finding;
  }) : value;
  return { findings, corrections };
}

export const FINDINGS_TOOL_NAMES = Object.freeze(['orbit_findings_add', 'orbit_findings_search', 'orbit_findings_mark']);
export const FINDINGS_INTERNAL_TOOL_NAMES = Object.freeze(['orbit_findings_home_internal']);
// #8614 — decisions are findings rows with a decision status, so their tools
// share this category's project scope and home-node routing.
export const DECISION_TOOL_NAMES = Object.freeze(['orbit_decision_supersede', 'orbit_plan_check']);

// #8613 — recorded Claude Code / Codex sessions Orbit did not run, for the
// same query. They live on this machine (never on the findings home node) and
// their text already passed the secret scan before it was stored.
const WATCHED_SESSIONS_IN_SEARCH = 5;

function clipText(value, max) {
  if (value == null) return null;
  const text = String(value);
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

export function watchedSessionsForFindingsSearch(db, { project, query, limit = WATCHED_SESSIONS_IN_SEARCH } = {}) {
  // The findings search's own term extraction (boilerplate words dropped)
  // and its two-term rule, so "what did we do about X" finds sessions too.
  const terms = extractFindingSearchTerms(query, { projectSlug: project });
  if (!project || !terms.length) return { sessions: [], total: 0 };
  const read = listWatchedSessions(db, { project, terms, minTermHits: Math.min(2, terms.length), limit });
  return {
    total: read.total,
    sessions: read.rows.map((row) => {
      const event = watchedSessionEvent(row);
      return {
        type: 'session',
        label: 'Recorded from a session Orbit did not run',
        harness: event.harness,
        sessionId: event.sessionId,
        startedAt: event.startedAt,
        endedAt: event.endedAt,
        model: event.model,
        promptCount: event.promptCount,
        prompts: event.prompts.slice(0, 2).map((text) => clipText(text, 200)),
        finalSummary: clipText(event.finalSummary, 240),
        files: event.files.slice(0, 5),
        filesTotal: event.filesTotal,
      };
    }),
  };
}

function result(payload, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

async function verifiedRevision(cwd, revision) {
  if (!cwd) return null;
  try {
    const git = await runGitInWorker(cwd, ['rev-parse', '--verify', revision], { timeout: 10_000 });
    const oid = String(git.stdout || '').trim();
    return git.status === 0 && /^[0-9a-f]{40,64}$/i.test(oid) ? oid : null;
  } catch {
    return null;
  }
}

async function headOfCwd(cwd) {
  const head = await verifiedRevision(cwd, 'HEAD');
  return head?.length === 40 ? head : null;
}

function parseMetadata(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try { return value ? JSON.parse(value) || {} : {}; } catch { return {}; }
}

function findingOriginRunnerForRouting(run) {
  const metadata = parseMetadata(run?.metadata);
  return metadata?.agentPromptComposition?.runner
    || (run?.id == null ? run?.claimed_by : null)
    || null;
}

function persistedRunWorktreePath(run, db) {
  const metadata = parseMetadata(run?.metadata);
  const candidates = [
    metadata.chainExecution?.worktreePath,
    metadata.antigravityIsolation?.worktreePath,
    metadata.worktreeRunIsolation?.worktreePath,
    metadata.worktreeRunOwnership?.worktreePath,
    metadata.sandboxExecution?.subBranchWorktree,
    metadata.sandboxWorktree,
    run?.worktree_path,
  ];
  if (db && run?.id != null) {
    try {
      const lifecycle = db.prepare('SELECT ownership_json FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(Number(run.id));
      const ownership = parseMetadata(lifecycle?.ownership_json);
      candidates.push(ownership.worktreePath);
    } catch { /* older databases and test fixtures may not have lifecycle state */ }
  }
  candidates.push(run?.cwd_override, run?.expected_worktree);
  return candidates.find(path => typeof path === 'string' && path.trim()) || null;
}

function readRunHead(run, db) {
  return headOfCwd(persistedRunWorktreePath(run, db));
}

const SAFE_VALIDATION_ERROR_CODES = new Set([
  'invalid_findings', 'invalid_finding', 'secret_detected', 'invalid_query', 'invalid_status',
  'invalid_limit', 'invalid_paths', 'invalid_id', 'invalid_action', 'invalid_run_id',
]);

export function findingsToolRejectionReason(payload, outcome, args = {}) {
  if (outcome === 'duplicate_of') return 'Finding is a near duplicate; cite the existing finding or set distinct true for a genuinely different finding.';
  if (outcome === 'wrong_project') return 'evidence must belong to the authenticated project.';
  const code = String(payload?.code || '');
  if (outcome === 'invalid' && SAFE_VALIDATION_ERROR_CODES.has(code) && typeof payload?.error === 'string') {
    return payload.error.slice(0, 500);
  }
  if (outcome === 'invalid') {
    const invalidFinding = Array.isArray(args?.findings)
      ? args.findings.map(item => validateFindingInput(item, { scanForSecrets: scanForSecrets })).find(item => item.error)
      : null;
    if (invalidFinding?.error) return invalidFinding.error.slice(0, 500);
    const message = String(payload?.error || '').trim();
    if (message && message !== 'Findings tool input is invalid; check the named fields and their accepted shapes.') return message.slice(0, 500);
    return `findings must be an array containing one to ${FINDINGS_MAX_ITEMS} finding objects with assertion, kind, scope, and evidence fields.`;
  }
  return 'Findings tool call failed.';
}

async function resolveCommitAtProjectRoot(project, candidate, getProjectFn) {
  const commit = String(candidate || '').trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(commit)) return null;
  const root = getProjectFn(project)?.path;
  if (!root || commit.length === 40 || commit.length === 64) return commit;
  try {
    return await gitCommitReader.resolveCommit(root, commit);
  } catch {
    const resolved = await verifiedRevision(root, `${commit}^{commit}`);
    return resolved?.toLowerCase() ?? null;
  }
}

async function observedCommitBaseForRun({ db, run, project, getRunHead, getProjectFn }) {
  const worktree = await getRunHead(run, db);
  if (/^[0-9a-f]{40,64}$/i.test(String(worktree || ''))) return { commit: String(worktree).toLowerCase(), source: 'worktree', reason: null };
  const runCommit = await resolveCommitAtProjectRoot(project, run?.run_commit_hash, getProjectFn);
  if (runCommit) return { commit: runCommit, source: 'run_commit', reason: null };
  return null;
}

async function observedCommitForFinding({ project, finding, getProjectFn }) {
  const evidenceCommit = await resolveCommitAtProjectRoot(project, mostCommonFindingEvidenceCommit(finding.evidence), getProjectFn);
  if (evidenceCommit) return { commit: evidenceCommit, source: 'evidence', reason: null };
  return {
    commit: null,
    source: null,
    reason: 'observed commit unresolved: no live worktree HEAD, run_commit_hash, or canonical evidence commit',
  };
}

// #7238 — an author-session finding has no queued run to read HEAD from, so it
// is read once from the project's own canonical checkout instead.
function readProjectHead(project) {
  return headOfCwd(getProject(project)?.path || null);
}

// #7179 — describe what scope the session actually has, so a refusal says why
// rather than just failing silently-cryptic. Self-referential read-only takes
// priority over the resolved project slug: a self-referential session's slug
// is always the fixed "orbit" project, and naming it that way is clearer than
// "a different project (orbit)".
function describeMcpSessionScope(context) {
  const options = context.options || {};
  const project = String(context.sessionProjectSlug || '').trim();
  if (options.authorization?.authority === 'self-referential-read-only') return 'self-referential read-only';
  if (options.authorization?.authority) return options.authorization.authority;
  if (!project) return 'unscoped';
  return `a different project (${project})`;
}

function actorFor(context) {
  const tokenId = context.options?.authenticatedTokenId;
  return tokenId ? `mcp-token:${tokenId}` : `mcp-session:${context.mcpSessionId || 'unknown'}`;
}


function scope(args, context, { getProject: getProjectFn = getProject } = {}) {
  let project = String(context.sessionProjectSlug || '').trim();
  let isAuthorSession = isDirectAuthorSession(context);
  const supplied = args.project ?? args.projectSlug ?? args.project_slug;

  if (!project) {
    // #7238 — a session that already bound itself to a project via
    // orbit_start_worktree_session needs no project argument: the bind is
    // itself the authorization event, and the handle re-validates the caller
    // on every call (see mcp-working-session.js's `attach`).
    const boundProject = String(context.workingSessionProjectSlug || '').trim();
    if (boundProject) {
      project = boundProject;
      isAuthorSession = true;
    } else if (isDirectAuthorSession(context)) {
      const suppliedProject = supplied != null ? String(supplied).trim() : '';
      if (!suppliedProject) {
        return {
          error: {
            error: 'Findings tools require an authenticated project-scoped session, or an explicit project for a direct author session (this session is unscoped).',
            code: 'unscoped',
          },
        };
      }
      if (!getProjectFn(suppliedProject)) {
        return { error: { error: `Project '${suppliedProject}' is not configured.`, code: 'project_not_found' } };
      }
      project = suppliedProject;
      isAuthorSession = true;
    }
  }

  if (!project) {
    return { error: { error: `Findings tools require an authenticated project-scoped session (this session is ${describeMcpSessionScope(context)}).`, code: 'project_scope_required' } };
  }
  if (supplied != null && String(supplied).trim() !== project) {
    return { error: { error: `Caller-supplied project '${String(supplied).trim()}' does not match the authenticated session (${describeMcpSessionScope(context)}).`, code: 'project_scope_mismatch' } };
  }
  if (!getProjectFn(project)) {
    const message = context.options?.authorization?.authority === 'operator'
      ? `Operator authenticated, but project '${project}' is not registered on this node.`
      : `Project '${project}' is not configured.`;
    return { error: { error: message, code: 'project_not_found' } };
  }
  return { project, projectId: getProjectFn(project)?.id || null, actor: actorFor(context), isAuthorSession };
}

function ownedRun(db, runId, project) {
  const id = Number(runId);
  if (!Number.isSafeInteger(id) || id <= 0) return { error: { error: 'run_id must be a positive queue row ID.', code: 'invalid_run_id' } };
  const run = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  if (!run) return { error: { error: `Run ${id} was not found.`, code: 'run_not_found' } };
  if (run.project !== project) return { error: { error: `Run ${id} does not belong to the authenticated project.`, code: 'project_scope_mismatch' } };
  return { run };
}

// #7238 — run_id is optional only for an author session: it has no queued run
// to own. Queued workers keep the exact existing rule (run_id required, run
// must belong to the authenticated project).
function resolveRunForFinding(db, args, resolved) {
  if (args.run_id == null && resolved.isAuthorSession) {
    return { run: { id: null, claimed_by: 'author-session' } };
  }
  return ownedRun(db, args.run_id, resolved.project);
}

const DECISION_ERROR_MESSAGES = Object.freeze({
  decision_not_found: 'Decision was not found.',
  project_scope_mismatch: 'Decision does not belong to the authenticated project.',
  not_a_decision: 'That finding is not a recorded decision.',
  decision_not_active: 'That decision is already superseded.',
  replacement_not_found: 'The replacing decision was not found.',
  replacement_project_scope_mismatch: 'The replacing decision does not belong to the authenticated project.',
  replacement_not_a_decision: 'The replacing finding is not a recorded decision.',
  replacement_not_active: 'The replacing decision is not active.',
  self_supersede: 'A decision cannot replace itself.',
  reason_required: 'reason is required to supersede a decision.',
  reason_too_long: 'reason must be at most 500 characters.',
  invalid_id: 'id and replaced_by are both required.',
});

function decisionError(outcome) {
  return {
    error: DECISION_ERROR_MESSAGES[outcome.error] || outcome.reason || outcome.error,
    code: outcome.error,
    ...(outcome.superseded_by ? { superseded_by: outcome.superseded_by } : {}),
  };
}

// #8614 — orbit_recall_decision's view of the decisions Orbit records for a
// project: both statuses, superseded ones marked and never presented as current.
export async function readRecordedProjectDecisions({
  project, query = '', limit = 8, getDb = defaultGetDb, getProject: getProjectFn = getProject, getFindingsNode = null,
} = {}) {
  const projectConfig = project ? getProjectFn(project) : null;
  if (!projectConfig) return { status: 'unavailable', reason: 'project_not_found', decisions: [] };
  const findingsNode = typeof getFindingsNode === 'function' ? getFindingsNode(project) : null;
  const read = (text) => (findingsNode
    ? findingsNode.decisions({ query: text, decision: 'any', limit })
    : { decisions: attachDecisionReplacements(getDb(), searchProjectFindings(getDb(), { project, projectId: projectConfig.id || null, projectSlug: project, query: text, decision: 'any', limit })), degraded: null });
  // Recall is a topic question; when its words match nothing recorded, the
  // project's decisions are still the useful answer, so browse them.
  let result = await read(query);
  if (!result.decisions?.length && String(query || '').trim()) result = await read('');
  const decisions = [...(result.decisions || [])].sort((a, b) => Number(a.current === false) - Number(b.current === false));
  return { status: 'ok', store: 'findings', count: decisions.length, decisions, ...(result.degraded ? { degraded: result.degraded } : {}) };
}

export function createFindingsToolCategory({
  getDb = defaultGetDb,
  readRunHead: getRunHead = readRunHead,
  readProjectHead: getProjectHead = readProjectHead,
  getProject: getProjectFn = getProject,
  getAllProjects: getAllProjectsFn = getAllProjects,
  scan = scanForSecrets,
  getFindingsNode = null,
  searchWatchedSessions = watchedSessionsForFindingsSearch,
  // #8614 — orbit_decision_supersede raises the operator confirmation card.
  requestOperatorApprovalFn = null,
  // #8614 — (project) => { decide(), call(body) } for orbit_plan_check's
  // optional model pass; decide() is the #8581 AI access gate.
  planCheckModel = null,
} = {}) {
  return {
    category: 'findings',
    toolNames: [...FINDINGS_TOOL_NAMES, ...FINDINGS_INTERNAL_TOOL_NAMES, ...DECISION_TOOL_NAMES],
    async execute(name, args = {}, context = {}) {
      const db = getDb();
      const resolved = scope(args, context, { getProject: getProjectFn });
      let toolRun = null;
      let recorded = false;
      const tracked = FINDINGS_TOOL_NAMES.includes(name);
      const record = (payload, isError = false, run = toolRun, forcedOutcome = null) => {
        if (!tracked || recorded) return;
        recorded = true;
        try {
        const effectiveProject = resolved.project || String(context.sessionProjectSlug || args.project || '').trim() || null;
        const projectId = effectiveProject ? getProjectFn(effectiveProject)?.id || null : null;
        let outcome = forcedOutcome || 'ok';
        if (!forcedOutcome) {
          const code = String(payload?.code || '');
          const findings = Array.isArray(payload?.findings) ? payload.findings : [];
          if (code === 'wrong_project') outcome = 'wrong_project';
          else if (code === 'duplicate_of' || findings.some(finding => finding?.duplicate_of)) outcome = 'duplicate_of';
          else if (isError) outcome = SAFE_VALIDATION_ERROR_CODES.has(code)
            || /^(invalid|reason_required|project_scope|run_id|run_not_found|finding_not_found|project_not_found|project_scope_required|unscoped)/.test(code)
            ? 'invalid' : 'error';
        }
        let candidateRun = run;
        if (!candidateRun && args.run_id != null && effectiveProject) {
          try {
            const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(args.run_id));
            if (row?.project === effectiveProject) candidateRun = row;
          } catch { /* an unavailable queue table only omits run attribution */ }
        }
        const findingIds = [];
        for (const finding of Array.isArray(payload?.findings) ? payload.findings : []) {
          if (finding?.id) findingIds.push(finding.id);
          if (finding?.duplicate_of) findingIds.push(finding.duplicate_of);
        }
        if (name === 'orbit_findings_mark' && args.id) findingIds.push(args.id);
        const searchFindings = name === 'orbit_findings_search' && Array.isArray(payload?.findings) ? payload.findings : null;
        recordProjectFindingsToolCall(db, {
          project: effectiveProject, projectId, runId: candidateRun?.id ?? null,
          runner: findingOriginRunnerForRouting(candidateRun), tool: name, outcome,
          rejectionReason: outcome === 'ok' ? null : findingsToolRejectionReason(payload, outcome, args),
          resultCount: searchFindings ? searchFindings.length : null, findingIds,
          query: name === 'orbit_findings_search' ? args.query : null, scanForSecrets: scan,
        });
        } catch { /* Telemetry must not affect findings results. */ }
      };
      const respond = (payload, isError = false, run = toolRun) => {
        record(payload, isError, run);
        return result(payload, isError);
      };
      try {
      if (resolved.error) return respond(resolved.error, true);
      const findingsNode = typeof getFindingsNode === 'function' ? getFindingsNode(resolved.project) : null;
      // Only a decision made by this node's #7423 resolver may mint a relay
      // delegation. Do not carry an account JWT, a raw Authorization header,
      // or a caller-supplied authority claim across the relay.
      const forwardedCredential = {
        delegationAuthority: {
          authority: context.options?.authorization?.authority || 'unauthenticated',
          requestedProject: resolved.project,
        },
      };
      if (name === 'orbit_findings_home_internal') {
        if (!findingsNode) return respond({ error: 'findings_home_unavailable' }, true);
        const frame = args.frame;
        const response = await findingsNode.receiveFrame(frame, {
          // The relay dispatcher already re-resolved the credential on this
          // target. Pass only that canonical decision; claimed frame roles are
          // never consulted by the findings service.
          resolveAuthority: () => ({
            authority: context.options?.authorization?.authority || 'unauthenticated',
            project: resolved.project,
          }),
        });
        // This relay-only tool carries machine identity and migration pages.
        // Other findings tools retain the ordinary vault and size backstops.
        return {
          ...result(response, Boolean(response?.error)),
          noTruncate: true,
          vaultRedactionExemptServices: ['sivants-node-id', 'sivants-node-key-provisioned-for'],
        };
      }
      if (name === 'orbit_findings_add') {
        const { findings: inputs, corrections } = normalizeFindingsAdd(args.findings);
        const example = { assertion: 'The build requires a configured SDK.', kind: 'constraint', scope: 'project', evidence: [{ path: 'README.md' }] };
        if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > FINDINGS_MAX_ITEMS) return respond({ error: `findings must contain one to ${FINDINGS_MAX_ITEMS} finding objects.`, code: 'invalid_findings', corrections, example }, true);
        const runResult = resolveRunForFinding(db, args, resolved);
        if (runResult.error) return respond(runResult.error, true);
        toolRun = runResult.run;
        const validated = inputs.map(item => validateFindingInput(item, { scanForSecrets: scan }));
        const problems = validated.flatMap((item, index) => {
          if (item.error) return (item.problems || [item.error]).map(error => ({ index, error }));
          const refusal = wrongProjectEvidence(item.value, resolved.project, getProjectFn(resolved.project)?.path, getAllProjectsFn);
          return refusal ? [{ index, ...refusal }] : [];
        });
        if (problems.length) return respond({ error: problems.map(item => item.error).join(' '),
          code: validated.find(item => item.code)?.code || problems.find(item => item.code)?.code || 'invalid_finding',
          ...(problems.find(item => item.owner_project)?.owner_project ? { owner_project: problems.find(item => item.owner_project).owner_project } : {}),
          problems, corrections, example }, true);
        let runObservation;
        if (runResult.run.id == null) {
          const head = await getProjectHead(resolved.project);
          runObservation = /^[0-9a-f]{40,64}$/i.test(String(head || ''))
            ? { commit: String(head).toLowerCase(), source: 'worktree', reason: null }
            : { commit: null, source: null, reason: 'observed commit unresolved: project HEAD is unavailable' };
        } else {
          runObservation = await observedCommitBaseForRun({
            db, run: runResult.run, project: resolved.project, getRunHead, getProjectFn,
          });
        }
        const prepared = await Promise.all(validated.map(async item => {
          const observed = runObservation || await observedCommitForFinding({
            project: resolved.project, finding: item.value, getProjectFn,
          });
          return { finding: item.value, observed };
        }));
        if (findingsNode) {
          const routed = [];
          let spooled = false;
          for (const item of prepared) {
            const response = await findingsNode.add({
              findings: [item.finding], runId: runResult.run.id,
              runner: findingOriginRunnerForRouting(runResult.run),
              originNodeId: findingsNode.nodeId, actor: resolved.actor,
              forwardedCredential,
              observedCommit: item.observed.commit,
              observedCommitSource: item.observed.source,
              statusReason: item.observed.reason,
            });
            routed.push(...response.findings);
            spooled ||= response.spooled === true;
          }
          return respond({ project: resolved.project, findings: routed, corrections, ...(spooled ? { spooled: true } : {}) });
        }
        const findings = prepared.map(item => addProjectFinding(db, {
          project: resolved.project, projectId: resolved.projectId, finding: item.finding, run: runResult.run, actor: resolved.actor,
          observedCommit: item.observed.commit, observedCommitSource: item.observed.source, statusReason: item.observed.reason,
        }));
        return respond({ project: resolved.project, findings, corrections });
      }
      if (name === 'orbit_findings_search') {
        const withSessions = (response) => {
          try {
            const read = searchWatchedSessions(db, { project: resolved.project, query: args.query });
            if (read.total > 0) {
              response.sessions = read.sessions;
              response.sessionsMatched = read.total;
              response.sessionsNote = 'Claude Code / Codex sessions Orbit did not run that mention this, recorded from local transcripts (orbit_watch_sessions_scan); orbit_timeline_list type "session" with search shows more.';
            }
          } catch { /* Findings search never depends on the session record. */ }
          return response;
        };
        if (args.run_id != null) {
          try {
            const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(args.run_id));
            if (row?.project === resolved.project) toolRun = row;
          } catch { /* Search still follows its existing behavior if queue attribution is unavailable. */ }
        }
        if (!String(args.query || '').trim()) return respond({ error: 'query is required and must be non-empty text.', code: 'invalid_query' }, true);
        if (args.status != null && !FINDING_STATUSES.includes(args.status)) return respond({ error: `status must be one of: ${FINDING_STATUSES.join(', ')}.`, code: 'invalid_status' }, true);
        const rawLimit = args.limit == null ? 10 : Number(args.limit);
        if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 25) return respond({ error: 'limit must be a number between 1 and 25.', code: 'invalid_limit' }, true);
        if (args.paths != null && (!Array.isArray(args.paths) || !args.paths.every(path => typeof path === 'string'))) return respond({ error: 'paths must be an array of strings.', code: 'invalid_paths' }, true);
        if (findingsNode) {
          const routed = await findingsNode.search({
            query: args.query, paths: args.paths || [], scope: args.scope || null,
            status: args.status || null, limit: Math.trunc(rawLimit), forwardedCredential,
          });
          const response = { project: resolved.project, ...routed };
          if (Array.isArray(response.findings) && response.findings.length === 0) {
            response.hint = 'Nothing is recorded on this topic yet. If this run uncovers a non-obvious constraint, failed approach, or surprising behavior, call orbit_findings_add before finishing with path or command evidence.';
          }
          return respond(withSessions(response));
        }
        const response = { project: resolved.project, findings: searchProjectFindings(db, {
          project: resolved.project, projectId: resolved.projectId, projectSlug: resolved.project, query: args.query, paths: args.paths || [], scope: args.scope || null, status: args.status || null, includeArchived: args.include_archived === true, limit: Math.trunc(rawLimit),
        }) };
        if (response.findings.length === 0) {
          response.hint = 'Nothing is recorded on this topic yet. If this run uncovers a non-obvious constraint, failed approach, or surprising behavior, call orbit_findings_add before finishing with path or command evidence.';
        }
        return respond(withSessions(response));
      }
      if (name === 'orbit_findings_mark') {
        const runResult = resolveRunForFinding(db, args, resolved);
        if (runResult.error) return respond(runResult.error, true);
        toolRun = runResult.run;
        if (!String(args.id || '').trim()) return respond({ error: 'id is required.', code: 'invalid_id' }, true);
        if (!FINDING_ACTIONS.includes(args.action)) return respond({ error: `action must be one of: ${FINDING_ACTIONS.join(', ')}.`, code: 'invalid_action' }, true);
        const changed = findingsNode
          ? await findingsNode.mark({
              id: String(args.id), action: args.action, reason: args.reason,
              runId: runResult.run.id, actor: resolved.actor,
              originNodeId: findingsNode.nodeId, forwardedCredential,
            })
          : markProjectFinding(db, { project: resolved.project, projectId: resolved.projectId, id: String(args.id), action: args.action, reason: args.reason, runId: runResult.run.id, actor: resolved.actor });
        if (changed.error) {
          const errors = {
            finding_not_found: 'Finding was not found.', project_scope_mismatch: 'Finding does not belong to the authenticated project.',
            reason_required: 'reason is required when marking a finding stale or retired.', invalid_action: 'Invalid finding action.',
          };
          return respond({ error: errors[changed.error] || changed.error, code: changed.error }, true);
        }
        return respond(changed);
      }
      if (name === 'orbit_decision_supersede') {
        const id = String(args.id || '').trim();
        const replacedBy = String(args.replaced_by || '').trim();
        const reason = String(args.reason || '').trim();
        if (!id || !replacedBy) return respond({ error: 'id and replaced_by are both required: the decision being superseded and the active decision that replaces it.', code: 'invalid_id' }, true);
        if (!reason) return respond({ error: 'reason is required to supersede a decision.', code: 'reason_required' }, true);
        const homeIsLocal = !findingsNode || findingsNode.homeNodeId() === findingsNode.nodeId;
        // Refuse what the store would refuse before asking anyone. A remote
        // home validates again after approval; this node's cache may lag it.
        const checked = homeIsLocal
          ? checkProjectDecisionSupersede(db, { project: resolved.project, projectId: resolved.projectId, id, replacedBy, reason })
          : null;
        if (checked?.error) return respond(decisionError(checked), true);
        if (typeof requestOperatorApprovalFn !== 'function') {
          return respond({ error: 'Superseding a decision needs operator approval, which is unavailable here. Nothing was changed.', code: 'operator_approval_required' }, true);
        }
        const runSupersede = () => (findingsNode
          ? findingsNode.supersedeDecision({ id, replacedBy, reason, actor: resolved.actor, forwardedCredential })
          : supersedeProjectDecision(db, { project: resolved.project, projectId: resolved.projectId, id, replacedBy, reason, actor: resolved.actor }));
        const mcpSessionId = context.mcpSessionId || 'local';
        const gate = await requestOperatorApprovalFn({
          operation: 'decision_supersede',
          description: checked
            ? `Supersede decision in ${resolved.project}: "${checked.target.assertion}" is replaced by "${checked.replacement.assertion}". Reason: ${checked.reason}`
            : `Supersede decision ${id} in ${resolved.project}, replaced by ${replacedBy}. Reason: ${reason}`,
          details: {
            project: resolved.project,
            decision: checked ? { id, assertion: checked.target.assertion, recorded: checked.target.created_at } : { id },
            replacedBy: checked ? { id: replacedBy, assertion: checked.replacement.assertion, recorded: checked.replacement.created_at } : { id: replacedBy },
            reason,
          },
          source: { mcpSessionId, project: resolved.project, callerName: name },
          onApproved: runSupersede,
        });
        if (gate?.pending) return respond(pendingApprovalPayload(gate));
        if (!gate?.approved) {
          return respond({
            error: `Superseding the decision was not approved (${gate?.reason || 'not_approved'}). Nothing was changed.`,
            code: 'destructive_op_rejected',
            reason: gate?.reason || 'not_approved',
          }, true);
        }
        let changed;
        if (!gate.executed) changed = await runSupersede();
        else if (gate.error) throw gate.error;
        else changed = gate.result;
        if (changed?.error) return respond(decisionError(changed), true);
        return respond({ project: resolved.project, ...changed });
      }
      if (name === 'orbit_plan_check') {
        const plan = typeof args.plan === 'string' ? args.plan.trim() : '';
        if (!plan) return respond({ error: 'plan is required and must be non-empty text.', code: 'invalid_query' }, true);
        if (plan.length > PLAN_CHECK_MAX_PLAN_CHARS) return respond({ error: `plan must be at most ${PLAN_CHECK_MAX_PLAN_CHARS} characters.`, code: 'invalid_query' }, true);
        if (args.paths != null && (!Array.isArray(args.paths) || !args.paths.every(path => typeof path === 'string'))) return respond({ error: 'paths must be an array of strings.', code: 'invalid_paths' }, true);
        if (args.use_model != null && typeof args.use_model !== 'boolean') return respond({ error: 'use_model must be a boolean when provided.', code: 'invalid_query' }, true);
        const read = findingsNode
          ? await findingsNode.decisions({ query: '', decision: 'active', limit: PLAN_CHECK_MAX_DECISIONS, forwardedCredential })
          : { decisions: searchProjectFindings(db, { project: resolved.project, projectId: resolved.projectId, projectSlug: resolved.project, query: '', decision: 'active', limit: PLAN_CHECK_MAX_DECISIONS }), degraded: null };
        const model = typeof planCheckModel === 'function' ? planCheckModel(resolved.project) : null;
        const checkedPlan = await runPlanCheck({
          plan, paths: args.paths || [], decisions: read.decisions || [], model, useModel: args.use_model !== false,
        });
        return respond({
          project: resolved.project,
          ...checkedPlan,
          ...(read.degraded ? { degraded: read.degraded } : {}),
          summary: checkedPlan.conflicts.length
            ? `${checkedPlan.conflicts.length} active decision${checkedPlan.conflicts.length === 1 ? '' : 's'} conflict with this plan (${checkedPlan.method}).`
            : `No active decision conflicts with this plan (${checkedPlan.method}).`,
        });
      }
      return undefined;
      } catch (error) {
        record({ code: 'tool_exception' }, true, toolRun, 'error');
        throw error;
      }
    },
  };
}
