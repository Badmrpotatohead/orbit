/*
 * Orbit Security Mode
 *
 * This is deliberately a small, framework-free client.  The server owns scan
 * state, findings, lifecycle transitions, approval receipts, and verification;
 * this module only renders the current DTOs and sends explicit user actions.
 */

import { hasSecurityCoverageGap, securityCoverageGaps } from './security-coverage.js';

export const SECURITY_VIEWS = Object.freeze([
  'dashboard', 'connect', 'new-run', 'running', 'results', 'finding', 'fix', 'plan',
  'trends', 'manage', 'set-aside', 'clean', 'confirm', 'export', 'checklist',
]);

export const SECURITY_ACTIVE_RUN_STATES = Object.freeze([
  'queued', 'pending', 'pending_review', 'running', 'scanning', 'verifying',
  'cancel_requested',
]);

export function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeHttpsUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    return url.href;
  } catch {
    return '';
  }
}

export function isActiveSecurityRun(run) {
  return SECURITY_ACTIVE_RUN_STATES.includes(String(run?.status || '').toLowerCase());
}

export function runStatusDotClass(run) {
  const status = String(run?.status || '').toLowerCase();
  if (status === 'completed') return hasSecurityCoverageGap(run, run.coverage || []) ? 'security-project-dot--important' : 'security-project-dot--quiet';
  if (['partial', 'cancelled', 'failed'].includes(status)) return 'security-project-dot--important';
  return 'security-project-dot--neutral';
}

export function normalizeSeverity(value) {
  const severity = String(value || '').toLowerCase();
  return ['urgent', 'important', 'smaller'].includes(severity) ? severity : 'smaller';
}

export function normalizeFinding(finding = {}) {
  finding = finding || {};
  const dwellValue = finding.dwellMs ?? finding.dwell_ms;
  const ageValue = finding.ageMs ?? finding.age_ms;
  return {
    ...finding,
    id: String(finding.id || ''),
    project: String(finding.project || ''),
    domain: finding.domain === 'cost' ? 'cost' : 'security',
    title: String(finding.title || 'Security finding'),
    impact: String(finding.impact || ''),
    type: String(finding.type || 'code'),
    ruleId: String(finding.ruleId || finding.rule_id || ''),
    severity: normalizeSeverity(finding.severity),
    path: String(finding.path || ''),
    container: String(finding.container || finding.project || ''),
    occurrences: Array.isArray(finding.occurrences) ? finding.occurrences : [],
    suppressionEligible: finding.suppressionEligible === true,
    state: ['open', 'regressed', 'verified-resolved', 'marked-resolved'].includes(finding.state)
      ? finding.state : 'open',
    rotationConfirmed: finding.rotationConfirmed === true,
    codeVerified: finding.codeVerified === true,
    recurrenceCount: Number(finding.recurrenceCount ?? finding.recurrence_count ?? 0),
    firstSeenAt: finding.firstSeenAt || finding.first_seen_at || null,
    lastSeenAt: finding.lastSeenAt || finding.last_seen_at || null,
    dwellMs: dwellValue == null ? null : Number(dwellValue),
    ageMs: ageValue == null ? null : Number(ageValue),
    history: Array.isArray(finding.history) ? finding.history : [],
    remediation: finding.remediation || null,
    details: finding.details || null,
    triage: finding.triage || null,
  };
}

export function normalizeDashboard(data = {}) {
  const findings = Array.isArray(data.findings) ? data.findings.map(normalizeFinding) : [];
  const summary = data.summary || {};
  return {
    projects: Array.isArray(data.projects) ? data.projects : [],
    findings,
    runs: Array.isArray(data.runs) ? data.runs : [],
    schedules: Array.isArray(data.schedules) ? data.schedules : [],
    plans: Array.isArray(data.plans) ? data.plans : [],
    preferences: data.preferences || { haltOnSecretIntroduction: false, haltOnCostAutomationIntroduction: false },
    costAutomation: {
      findings: Array.isArray(data.costAutomation?.findings) ? data.costAutomation.findings.map(normalizeFinding) : [],
      summary: data.costAutomation?.summary || { urgent: 0, important: 0, smaller: 0 },
      settings: data.costAutomation?.settings || {},
    },
    costWatch: {
      results: Array.isArray(data.costWatch?.results) ? data.costWatch.results : [],
      settings: data.costWatch?.settings || {},
    },
    fullReadiness: data.fullReadiness || { available: false, reason: 'Full audit runner readiness is unavailable.' },
    readiness: data.readiness || { deterministic: true, tools: [], deep: { available: false, reason: 'Readiness is loading.' } },
    summary: {
      urgent: Number(summary.urgent ?? findings.filter((f) => f.severity === 'urgent' && f.state === 'open').length),
      important: Number(summary.important ?? findings.filter((f) => f.severity === 'important' && f.state === 'open').length),
      smaller: Number(summary.smaller ?? findings.filter((f) => f.severity === 'smaller' && f.state === 'open').length),
    },
    coverage: Array.isArray(data.coverage) ? data.coverage : [],
    spend: data.spend || { available: false, calls: 0, usd: null, unknownCosts: 0 },
  };
}

export function groupSecurityFindings(findings = []) {
  return findings.reduce((groups, finding) => {
    const item = normalizeFinding(finding);
    (groups[item.severity] ||= []).push(item);
    return groups;
  }, { urgent: [], important: [], smaller: [] });
}

export function summarizeSecurityFindings(findings = []) {
  const groups = groupSecurityFindings(findings);
  return Object.fromEntries(['urgent', 'important', 'smaller'].map((severity) => [severity, groups[severity].length]));
}

export function isRecurringFinding(finding = {}) {
  return normalizeFinding(finding).recurrenceCount >= 3;
}

export function isCampaignStepBlocked(plan, step) {
  const stepNumber = Number(step?.n);
  if (!Number.isFinite(stepNumber) || stepNumber <= 1) return false;
  if (!(step?.kind === 'rotation' || step?.userAction === 'confirm-rotation')) return false;
  const phases = Array.isArray(plan?.phases) ? plan.phases : [];
  const steps = phases.length ? phases.flatMap((phase) => phase.steps || []) : (Array.isArray(plan?.steps) ? plan.steps : []);
  const dependency = steps.find((candidate, index) => Number(candidate?.n ?? index + 1) === stepNumber - 1);
  return Boolean(dependency && !['confirmed', 'verified-resolved'].includes(String(dependency.status || '').toLowerCase()));
}

function numericTrendPoints(points = []) {
  return (Array.isArray(points) ? points : []).map((point) => ({
    label: point?.label || point?.date || point?.created_at || point?.createdAt || point?.run_at || '',
    value: Number(point?.unresolved ?? point?.open ?? point?.count ?? point?.open_count),
  })).filter((point) => Number.isFinite(point.value));
}

export function trendChartMarkup(points = [], { label = 'Unresolved findings over time', compact = false, segments = null, seams = [] } = {}) {
  const normalizedSegments = Array.isArray(segments) && segments.length ? segments.map(numericTrendPoints).filter((segment) => segment.length) : [numericTrendPoints(points)];
  const values = normalizedSegments.flat();
  if (values.length < 2) return '';
  const width = compact ? 180 : 620;
  const height = compact ? 44 : 190;
  const pad = compact ? 5 : 20;
  const max = Math.max(...values.map((point) => point.value), 1);
  const min = Math.min(...values.map((point) => point.value), 0);
  const range = Math.max(max - min, 1);
  let offset = 0;
  const segmentMarkup = normalizedSegments.map((segment) => {
    const coords = segment.map((point, index) => {
      const x = pad + ((offset + index) / Math.max(values.length - 1, 1)) * (width - pad * 2);
      const y = height - pad - ((point.value - min) / range) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    offset += segment.length;
    return `<polyline points="${coords}" fill="none" stroke="currentColor" stroke-width="${compact ? '2.5' : '3'}" stroke-linecap="round" stroke-linejoin="round"></polyline>`;
  }).join('');
  const seamMarkup = (Array.isArray(seams) ? seams : []).slice(0, Math.max(normalizedSegments.length - 1, 0)).map((seam, index) => {
    const preceding = normalizedSegments.slice(0, index + 1).reduce((sum, segment) => sum + segment.length, 0);
    const x = pad + ((preceding - 0.5) / Math.max(values.length - 1, 1)) * (width - pad * 2);
    const reason = seam?.reason || seam?.policy || 'scope changed';
    return `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${pad}" y2="${height - pad}" stroke="currentColor" stroke-dasharray="4 4" opacity=".55"></line><text x="${Math.min(x + 4, width - 80).toFixed(1)}" y="${pad + 10}" font-size="9" fill="currentColor">${escapeHtml(String(reason).slice(0, 22))}</text>`;
  }).join('');
  const pointsLabel = values.map((point) => `${point.label || 'date'}: ${point.value}`).join('; ');
  return `<div class="security-trend-chart${compact ? ' security-trend-chart--compact' : ''}"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(label)}">${seamMarkup}${segmentMarkup}<title>${escapeHtml(pointsLabel)}</title></svg></div>`;
}

function formatDate(value) {
  if (!value) return 'Not yet';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function formatRelativeDate(value, now = Date.now()) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || 'Not yet');
  const hours = Math.floor(Math.max(0, now - date.getTime()) / (60 * 60 * 1000));
  if (hours < 24) return `${Math.max(hours, 1)} hour${Math.max(hours, 1) === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function formatShortDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function auditRunSummary(run = {}) {
  const supplied = run.changeSummary || run.change_summary || run.summary;
  if (typeof supplied === 'string' && supplied.trim()) return supplied.trim();
  const count = Array.isArray(run.projects) ? run.projects.length : 0;
  const scope = count ? `${count} project${count === 1 ? '' : 's'}` : 'the selected scope';
  return `${statusLabel(run.status || 'audit')} across ${scope}.`;
}

function triageMeta(triageRecord = {}) {
  const actor = triageRecord.actor || triageRecord.createdBy || triageRecord.created_by;
  const when = triageRecord.createdAt || triageRecord.created_at;
  const whoWhen = `${actor ? `Set aside by ${actor}` : 'Set aside'}${when ? ` · ${formatDate(when)}` : ''}`;
  const returnNote = triageRecord.kind === 'deferred' && triageRecord.returnAt ? ` · Comes back on ${formatDate(triageRecord.returnAt)}` : '';
  return `${whoWhen}${returnNote}`;
}

function patternSuppressionMeta(finding) {
  const pattern = finding?.triage?.patternSuppression;
  if (!pattern) return '';
  const scope = [pattern.project || finding.project, pattern.path || finding.path, pattern.ruleId || finding.ruleId].filter(Boolean).join(' · ');
  const identity = pattern.id ? `Policy ${pattern.id}` : 'Pattern policy';
  const actorTime = `${pattern.actor || 'operator'}${pattern.createdAt ? ` · ${formatDate(pattern.createdAt)}` : ''}`;
  const origin = finding.triage.inheritedFrom != null && pattern.reason ? ` · Original reason: ${pattern.reason}` : '';
  return `${identity} · ${pattern.enabled === false ? 'Future matching disabled' : 'Future matching enabled'} · ${scope} · ${actorTime}${origin}`;
}

function patternSuppressionAction(finding) {
  const pattern = finding?.triage?.patternSuppression;
  return pattern && pattern.enabled !== false
    ? `<button type="button" class="security-action security-action--quiet" data-security-action="disable-pattern-suppression" data-security-id="${escapeHtml(finding.id)}">Disable pattern policy</button>`
    : '';
}

function formatDwell(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return 'dwell unavailable';
  const hours = Math.round(ms / 3600000);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function statusLabel(value) {
  return String(value || '').replace(/[-_]/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

const ACTIVE_FIX_STATUSES = Object.freeze(['queued', 'approved', 'approving', 'running', 'shipping', 'shipped', 'verifying']);

// One plain-language stage vocabulary for a fix, shared by the plan's step
// list and the standalone fix page: In progress -> Checking the change ->
// Confirmed fixed.
export function fixStageLabel(status, { confirmed = false } = {}) {
  const value = String(status || 'draft').toLowerCase();
  if (confirmed || ['confirmed', 'verified-resolved'].includes(value)) return 'Confirmed fixed';
  if (value === 'rotation_needed') return 'Rotation needed';
  if (value === 'set_aside') return 'Set aside';
  if (ACTIVE_FIX_STATUSES.includes(value)) {
    return value === 'verifying' || value.startsWith('verification_') ? 'Checking the change' : 'In progress';
  }
  return statusLabel(status || 'draft');
}

function severityLabel(value) {
  return ({ urgent: 'Urgent', important: 'Important', smaller: 'Smaller concern' })[value] || 'Smaller concern';
}

const SECURITY_TERMS = {
  secret: ['Credential exposure', 'A saved credential was found in project content.'],
  cve: ['Known vulnerability (CVE)', 'A dependency advisory identifies a version with a known weakness.'],
  code: ['Static analysis / model review', 'A code pattern or route needs a focused security check.'],
};

const ASVS_CATALOG_URL = 'https://raw.githubusercontent.com/OWASP/ASVS/v5.0.0/5.0/docs_en/OWASP_Application_Security_Verification_Standard_5.0.0_en.csv';
const KNOWN_ASVS_REFERENCE_IDS = new Set([
  'v5.0.0-1.3.1', 'v5.0.0-1.3.2', 'v5.0.0-13.3.1', 'v5.0.0-13.3.4', 'v5.0.0-15.2.1',
]);

// The formats Orbit will actually read. Copy must never claim more than the
// committed fixtures prove, so this list is asserted against the scanner's own
// registry in the security tests.
export const SUPPORTED_LOCKFILE_FORMATS = Object.freeze([
  'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock',
  'poetry.lock', 'uv.lock', 'Pipfile.lock', 'Cargo.lock', 'Gemfile.lock', 'composer.lock',
]);

// Counts, never a verdict. A partly analyzable lockfile reports what was
// checked next to what could not be resolved.
export function dependencyCoverageSummary(coverage = []) {
  const rows = coverage.filter((item) => item?.scanner === 'dependencies' && item?.metadata?.engine === 'osv');
  if (!rows.length) return '';
  const total = (key) => rows.reduce((sum, row) => sum + (Number(row?.metadata?.[key]) || 0), 0);
  const checked = total('checked');
  const unresolved = total('unresolved');
  const unanswered = total('unanswered');
  const parts = [`${checked} exact locked ${checked === 1 ? 'version' : 'versions'} checked`];
  if (unresolved) parts.push(`${unresolved} workspace/path ${unresolved === 1 ? 'entry' : 'entries'} could not be resolved`);
  if (unanswered) parts.push(`${unanswered} ${unanswered === 1 ? 'entry' : 'entries'} the advisory service did not answer`);
  return parts.join(' · ');
}

export function auditBounds(profile = 'standard') {
  if(profile==='full')return ['Read-only source inspection at a recorded commit in an isolated checkout.', 'Uses the pinned Cloudflare skill with independent sub-agents and a strict invocation budget.', 'No target code execution, dependency installs or live probes. Prior ledgers guide reruns; quick breadth is partial coverage.'];
  const history = profile === 'history';
  return [
    'Saved-secret patterns are checked locally.',
    'Dependency checks inspect npm lockfiles and send dependency metadata to the configured registry when applicable.',
    `Lockfile advisory checks read ${SUPPORTED_LOCKFILE_FORMATS.join(', ')}, and send only ecosystem, package name, and version to the OSV advisory service.`,
    'Only entries with an exact locked version are checked; workspace, path, git, and alternate-registry entries are counted and reported as a gap. go.mod and go.sum are not read, because neither states the resolved build graph.',
    'Optional pip-audit checks literal pinned Python requirements; package names and versions are sent to PyPI for advisories without installing or resolving packages.',
    'Optional local Semgrep rules run only when Semgrep is installed. Bundled rules are conservative pattern and taint checks; they do not find every instance of these problem classes.',
    history ? 'History is limited to the 50 most recent commits.' : 'Working-tree checks cover the selected current files.',
  ];
}

export function renderChecklist(checklist) {
  if (!checklist || typeof checklist !== 'object') return '';
  const version = String(checklist.version || 'unknown');
  const status = String(checklist.status || 'unassessed').toLowerCase();
  const references = Array.isArray(checklist.references) ? checklist.references : [];
  const items = references.map((reference) => {
    const id = String(reference?.id || reference?.controlId || 'Reference');
    const link = KNOWN_ASVS_REFERENCE_IDS.has(id) && reference?.url === ASVS_CATALOG_URL
      ? `<a href="${ASVS_CATALOG_URL}" target="_blank" rel="noreferrer">${escapeHtml(id)}</a>`
      : `<span>${escapeHtml(id)}</span>`;
    const evidence = String(reference?.manualEvidence || 'Manual evidence is required for this reference.');
    return `<li>${link}<small>${escapeHtml(evidence)}</small></li>`;
  }).join('');
  const note = String(checklist.note || 'Reference mapping only; manual evidence is required.');
  return `<details class="security-checklist"><summary>Checklist context</summary><div><p><strong>OWASP ASVS ${escapeHtml(version)}</strong> · ${escapeHtml(status)} · reference mapping only</p>${items ? `<ul>${items}</ul>` : '<p class="security-muted">No deterministic reference is registered.</p>'}<p class="security-checklist-note">${escapeHtml(note)}</p></div></details>`;
}

const state = {
  view: 'dashboard',
  id: null,
  data: null,
  finding: null,
  fix: null,
  fixGate: false,
  run: null,
  plan: null,
  exportText: '',
  trends: null,
  dashboardTrends: null,
  checklist: null,
  checklistChapter: 'all',
  checklistContext: null,
  triageDraft: null,
  campaignStep: null,
  confirmTool: null,
  planPollTimer: null,
  loading: false,
  error: null,
  runForm: { projects: [], profile: 'standard', depth: 'working-tree', provider: '', model: '', breadth: 'quick', budget: 8 },
  pollTimer: null,
  fixPollTimer: null,
  requestSeq: 0,
  returnView: null,
  showTerms: readSecurityTermsPreference(),
};

function checklistRows(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.rows)) return value.rows;
  if (Array.isArray(value?.controls)) return value.controls;
  return [];
}

function checklistAssessmentMarkup(finding) {
  const loaded = state.checklist;
  if (!loaded || loaded.findingId !== finding.id) return renderChecklist(finding.checklist);
  if (loaded.loading) return '<details class="security-checklist" open><summary>Checklist context</summary><div><p>Loading reviewer checklist…</p></div></details>';
  if (loaded.error) return `<details class="security-checklist" open><summary>Checklist context</summary><div><p class="security-muted">${escapeHtml(loaded.error.message || loaded.error)}</p></div></details>`;
  const rows = checklistRows(loaded.data);
  if (!rows.length) return renderChecklist(finding.checklist);
  const chapters = [...new Set(rows.map((row) => String(row.chapter || '').trim()).filter(Boolean))].sort();
  const selectedChapter = state.checklistChapter === 'all' || chapters.includes(state.checklistChapter) ? state.checklistChapter : 'all';
  const filtered = selectedChapter === 'all' ? rows : rows.filter((row) => String(row.chapter || '') === selectedChapter);
  const version = loaded.data?.version || rows[0]?.version || finding.checklist?.version || '5.0.0';
  const options = ['<option value="all">All chapters</option>', ...chapters.map((chapter) => `<option value="${escapeHtml(chapter)}"${chapter === selectedChapter ? ' selected' : ''}>${escapeHtml(chapter)}</option>`)].join('');
  const rowMarkup = filtered.map((row) => {
    const assessment = row.assessment || {};
    const status = ['unassessed', 'needs-work', 'evidence-recorded', 'not-applicable'].includes(String(assessment.status || '').toLowerCase()) ? String(assessment.status).toLowerCase() : 'unassessed';
    const controlId = String(row.controlId || row.id || '');
    const formId = `checklist-${finding.id}-${controlId}`.replace(/[^a-zA-Z0-9_-]/g, '-');
    const rationale = String(assessment.evidence || '');
    const meta = assessment.updatedAt ? ` · ${escapeHtml(formatDate(assessment.updatedAt))}${assessment.actor ? ` · ${escapeHtml(assessment.actor)}` : ''}` : '';
    return `<details class="security-checklist-control"><summary><span><strong>${escapeHtml(controlId)}</strong> ${escapeHtml(row.title || 'Control')}</span><span class="security-checklist-status">${escapeHtml(statusLabel(status))}</span></summary><div><p class="security-checklist-description">${escapeHtml(row.description || '')}</p><small class="security-checklist-meta">${escapeHtml([row.chapter, row.section, row.level].filter(Boolean).join(' · '))}${meta}</small><form data-security-form="checklist-assessment" data-security-finding-id="${escapeHtml(finding.id)}" data-security-baseline-id="${escapeHtml(loaded.baselineId || '')}" data-security-project="${escapeHtml(loaded.project || finding.project)}" data-security-control-id="${escapeHtml(controlId)}" data-security-expected-version="${escapeHtml(assessment.version ?? row.version ?? '')}" id="${escapeHtml(formId)}"><label>Status<select name="status"><option value="unassessed"${status === 'unassessed' ? ' selected' : ''}>Unassessed</option><option value="needs-work"${status === 'needs-work' ? ' selected' : ''}>Needs work</option><option value="evidence-recorded"${status === 'evidence-recorded' ? ' selected' : ''}>Evidence recorded</option><option value="not-applicable"${status === 'not-applicable' ? ' selected' : ''}>Not applicable</option></select></label><label>Reviewer rationale or evidence<textarea name="evidence" rows="3" placeholder="Required unless this remains unassessed">${escapeHtml(rationale)}</textarea></label><button type="submit" class="security-action security-action--quiet">Save reviewer record</button></form></div></details>`;
  }).join('');
  return `<details class="security-checklist" open><summary>ASVS L1 reviewer checklist</summary><div><p><strong>OWASP ASVS ${escapeHtml(version)}</strong> · baseline-only reviewer record</p><p class="security-checklist-note">No automatic pass or certification is recorded. Evidence applies only to this baseline.</p><label class="security-checklist-filter">Chapter<select data-security-checklist-filter>${options}</select></label><div class="security-checklist-controls">${rowMarkup || '<p class="security-muted">No controls in this chapter.</p>'}</div></div></details>`;
}

function renderChecklistScreen() {
  const context = state.checklistContext || {};
  const pseudoFinding = { id: '__checklist__', project: context.project || '', checklist: null };
  return `${renderHeader('ASVS reviewer checklist')}<section class="security-card security-checklist-screen"><p>Record reviewer rationale for this completed baseline. These rows remain unassessed until someone records evidence; Orbit does not calculate a pass or certification.</p>${checklistAssessmentMarkup(pseudoFinding)}<div class="security-card-actions">${actionButton('Back to audit', 'back-checklist', { kind: 'quiet' })}</div></section>`;
}

function readSecurityTermsPreference() {
  return typeof globalThis.localStorage?.getItem === 'function'
    && globalThis.localStorage.getItem('orbit-security-show-terms') === 'true';
}

export function isTerminalFix(fix) {
  return ['confirmed', 'verified', 'resolved', 'failed', 'cancelled', 'rejected', 'rotation_needed', 'verification_failed', 'verification_needed', 'regressed'].includes(String(fix?.status || '').toLowerCase());
}

export function isConfirmedFix(fix) {
  return ['confirmed', 'verified'].includes(String(fix?.status || '').toLowerCase());
}

export function canApproveFix(fix) {
  const status = String(fix?.status || 'preview').toLowerCase();
  return Boolean(fix?.vaultCoverage?.complete !== false && fix?.id && fix?.previewHash && ['preview', 'approval_failed', 'approving'].includes(status));
}

export function hasUnresolvedPriorityFinding(findings = []) {
  return findings.some((finding) => {
    const item = normalizeFinding(finding);
    return ['urgent', 'important'].includes(item.severity)
      && ['open', 'regressed', 'marked-resolved'].includes(item.state)
      && !item.triage;
  });
}

export function isCleanSecurityRun(run, findings = [], coverage = []) {
  return String(run?.status || '').toLowerCase() === 'completed'
    && !hasSecurityCoverageGap(run, coverage)
    && !hasUnresolvedPriorityFinding(findings)
    && !hasCoverageGap(coverage);
}

function progressPercent(progress) {
  if (typeof progress === 'number' && Number.isFinite(progress)) return Math.max(0, Math.min(100, progress));
  const done = Number(progress?.done);
  const total = Number(progress?.total);
  return total > 0 && Number.isFinite(done) ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0;
}

export function createSecurityClient({
  fetchImpl = globalThis.fetch,
  apiRoot = '/api/security',
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('Security API requires fetch.');
  async function approveNative(path, previewHash) {
    const core = globalThis.OrbitApprovalSubmission;
    if (!core) throw new Error('Approve this reviewed fix in Orbit desktop.');
    const result = await core.submitApproval({ url: `${apiRoot}${path}`, fetchImpl,
      init: { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ previewHash }) } });
    if (result.outcome !== 'confirmed') throw new Error(result.reason || core.UNCERTAIN_MESSAGE);
    return result.body;
  }
  const api = {
    async request(path, options = {}) {
      const response = await fetchImpl(`${apiRoot}${path}`, {
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        ...options,
      });
      const contentType = response.headers?.get?.('content-type') || '';
      const body = contentType.includes('text/') ? await response.text() : await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(body?.error || body?.message || `Security request failed (${response.status}).`);
        Object.assign(error, { status: response.status, code: body?.code, retryable: body?.retryable, body });
        throw error;
      }
      return body;
    },
    dashboard: () => api.request('/dashboard'),
    startRun: (body) => api.request('/runs', { method: 'POST', body: JSON.stringify(body) }),
    getRun: (id) => api.request(`/runs/${encodeURIComponent(id)}`),
    exportEvidence: async (id) => {
      const response=await fetchImpl(`${apiRoot}/runs/${encodeURIComponent(id)}/evidence`,{credentials:'same-origin',headers:{Accept:'application/json'}});
      if(!response.ok)throw new Error('Security evidence export failed. The complete file was not downloaded.');
      const text=await response.text();JSON.parse(text);return text;
    },
    cancelRun: (id) => api.request(`/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
    getFinding: (id) => api.request(`/findings/${encodeURIComponent(id)}`),
    triage: (id, body) => api.request(`/findings/${encodeURIComponent(id)}/triage`, { method: 'POST', body: JSON.stringify(body) }),
    disablePatternSuppression: (id) => api.request(`/findings/${encodeURIComponent(id)}/suppression/disable`, { method: 'POST', body: '{}' }),
    restore: (id) => api.request(`/findings/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
    markFixed: (id) => api.request(`/findings/${encodeURIComponent(id)}/mark-fixed`, { method: 'POST' }),
    rotation: (id) => api.request(`/findings/${encodeURIComponent(id)}/rotation`, { method: 'POST', body: JSON.stringify({ confirmed: true }) }),
    verifyFinding: (id) => api.request(`/findings/${encodeURIComponent(id)}/verify`, { method: 'POST' }),
    fixPreview: (id) => api.request(`/findings/${encodeURIComponent(id)}/fix-preview`, { method: 'POST' }),
    approveFix: (id, previewHash) => approveNative(`/fixes/${encodeURIComponent(id)}/approve`, previewHash),
    getFix: (id) => api.request(`/fixes/${encodeURIComponent(id)}`),
    createPlan: (runId) => api.request('/plans', { method: 'POST', body: JSON.stringify({ runId }) }),
    getPlan: (id) => api.request(`/plans/${encodeURIComponent(id)}`),
    campaignStep: (planId, stepNumber) => api.request(`/plans/${encodeURIComponent(planId)}/steps/${encodeURIComponent(stepNumber)}`),
    previewCampaignStep: (planId, stepNumber) => api.request(`/plans/${encodeURIComponent(planId)}/steps/${encodeURIComponent(stepNumber)}/preview`, { method: 'POST' }),
    approveCampaignStep: (planId, stepNumber, previewHash) => approveNative(`/plans/${encodeURIComponent(planId)}/steps/${encodeURIComponent(stepNumber)}/approve`, previewHash),
    verifyCampaignStep: (planId, stepNumber) => api.request(`/plans/${encodeURIComponent(planId)}/steps/${encodeURIComponent(stepNumber)}/verify`, { method: 'POST' }),
    confirmCampaignRotation: (planId, stepNumber) => api.request(`/plans/${encodeURIComponent(planId)}/steps/${encodeURIComponent(stepNumber)}/rotation`, { method: 'POST' }),
    startPlan: (id) => api.request(`/plans/${encodeURIComponent(id)}/start`, { method: 'POST' }),
    exportPlan: (id) => api.request(`/plans/${encodeURIComponent(id)}/export`, { headers: { Accept: 'text/markdown' } }),
    pausePlan: (id) => api.request(`/plans/${encodeURIComponent(id)}/pause`, { method: 'POST' }),
    trends: () => api.request('/trends'),
    checklist: ({ baselineId, project }) => api.request(`/checklist?baselineId=${encodeURIComponent(baselineId)}&project=${encodeURIComponent(project)}`),
    assessChecklist: (body) => api.request('/checklist/assessments', { method: 'POST', body: JSON.stringify(body) }),
    createSchedule: (body) => api.request('/schedules', { method: 'POST', body: JSON.stringify(body) }),
    updateSchedule: (id, body) => api.request(`/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
    updatePreferences: (body) => api.request('/preferences', { method: 'PATCH', body: JSON.stringify(body) }),
    updateCostPolicy: (project, body) => api.request(`/projects/${encodeURIComponent(project)}/cost-policy`, { method: 'PATCH', body: JSON.stringify(body) }),
    updateCostWatch: (project, body) => api.request(`/projects/${encodeURIComponent(project)}/cost-watch`, { method: 'PATCH', body: JSON.stringify(body) }),
    checkCostWatch: (projects) => api.request('/cost-watch/check', { method: 'POST', body: JSON.stringify({ projects }) }),
    installTool: (tool, action = 'install') => api.request(`/tools/${encodeURIComponent(tool)}/${action}`, { method: 'POST', body: '{}' }),
    removeTool: (tool, version) => api.request(`/tools/${encodeURIComponent(tool)}`, { method: 'DELETE', body: JSON.stringify({ version }) }),
  };
  return api;
}

function getShell() {
  return document.getElementById('security-mode-shell');
}

const client = createSecurityClient();

function setState(patch) {
  Object.assign(state, patch);
  render();
}

function actionButton(label, action, options = {}) {
  const classes = ['security-action', options.kind === 'quiet' ? 'security-action--quiet' : '', options.kind === 'danger' ? 'security-action--danger' : ''].filter(Boolean).join(' ');
  const icon = options.icon ? `<span class="material-symbols-rounded" aria-hidden="true">${escapeHtml(options.icon)}</span>` : '';
  return `<button type="button" class="${classes}" data-security-action="${escapeHtml(action)}"${options.disabled ? ' disabled' : ''}>${icon}${escapeHtml(label)}</button>`;
}

function helpPopover(label, text) {
  return `<details class="security-help"><summary aria-label="Explain ${escapeHtml(label)}">?</summary><span class="security-help-popover" role="tooltip">${escapeHtml(text)}</span></details>`;
}

function renderError() {
  if (!state.error) return '';
  const retry = state.error.retryable ? actionButton('Try again', 'refresh') : '';
  return `<div class="security-error" role="alert"><strong>Security mode needs attention.</strong><span>${escapeHtml(state.error.message || state.error)}</span>${retry}</div>`;
}

function renderProductHeader() {
  return `<div class="security-product-header">
    <button type="button" class="security-product-home" data-security-action="dashboard"><img src="/assets/onboarding/orbit-rocket.png" alt="" aria-hidden="true"><strong>Orbit</strong><span>· Security</span></button>
    <button type="button" class="security-product-history" data-security-action="manage"><span class="material-symbols-rounded" aria-hidden="true">history</span>Past audits</button>
  </div>`;
}

function renderSubnav(label, action = 'dashboard') {
  return `<div class="security-subnav"><button type="button" data-security-action="${escapeHtml(action)}"><span class="material-symbols-rounded" aria-hidden="true">arrow_back</span>${escapeHtml(label)}</button></div>`;
}

function renderHeader(title = 'Security') {
  const description = title === 'Security'
    ? 'Where your projects stand, and one click to look again.'
    : 'Find the things that could hurt your project, then decide what to do.';
  return `${renderProductHeader()}<header role="presentation" class="security-header">
    <div><h1 tabindex="-1">${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p></div>
  </header>`;
}

function renderSummary(data) {
  const summary = data.summary || {};
  return `<section class="security-glance" aria-label="Security summary">
    <div class="security-glance-lead"><span class="security-eyebrow">At a glance</span><strong>${summary.urgent + summary.important + summary.smaller}</strong><span>open findings across ${data.projects.length || 'your'} projects</span></div>
    <div class="security-count security-count--urgent"><strong>${summary.urgent}</strong><span>Urgent</span></div>
    <div class="security-count security-count--important"><strong>${summary.important}</strong><span>Important</span></div>
    <div class="security-count security-count--smaller"><strong>${summary.smaller}</strong><span>Smaller</span></div>
  </section>`;
}

function renderReadiness(readiness = {}) {
  const deep = readiness.deep || {};
  const deepText = deep.available ? 'Deep audits are ready.' : (deep.reason || 'Deep audits need an account or credits.');
  return `<section class="security-readiness" aria-label="Audit availability">
    <div><span class="security-status-dot security-status-dot--ready"></span><strong>Quick checks</strong><span>Available now for your working tree.</span></div>
    <div><span class="security-status-dot ${deep.available ? 'security-status-dot--ready' : 'security-status-dot--quiet'}"></span><strong>Deep audit</strong><span>${escapeHtml(deepText)}</span>${deep.available ? '' : actionButton('Connect account', 'connect', { kind: 'quiet' })}</div>
  </section>`;
}

function findingCard(finding, collapsed = false) {
  const f = normalizeFinding(finding);
  const occurrence = f.occurrences[0] || {};
  return `<article class="security-finding-card security-finding-card--${f.severity}${collapsed ? ' security-finding-card--collapsed' : ''}">
    <button type="button" class="security-finding-card__main" data-security-action="finding" data-security-id="${escapeHtml(f.id)}">
      <span class="security-severity">${escapeHtml(severityLabel(f.severity))}</span><h3>${escapeHtml(f.title)}</h3>
      <p>${escapeHtml(f.impact || 'Review this finding to understand the practical risk.')}</p>
      <span class="security-finding-meta">${escapeHtml(f.project)}${occurrence.path || f.path ? ` · ${escapeHtml(occurrence.path || f.path)}` : ''}${occurrence.line ? `:${escapeHtml(occurrence.line)}` : ''}</span>
    </button>
    <div class="security-finding-card__actions"><button type="button" class="security-action security-action--quiet" data-security-action="finding" data-security-id="${escapeHtml(f.id)}">Review</button></div>
  </article>`;
}

function renderFindingGroups(findings) {
  const groups = groupSecurityFindings(findings);
  const section = (key, label, collapsed = false) => {
    const items = groups[key];
    if (!items.length) return '';
    return `<section class="security-finding-group ${collapsed ? 'security-finding-group--collapsed' : ''}"><div class="security-section-heading"><div><span class="security-eyebrow">${escapeHtml(label)}</span><strong>${items.length}</strong></div>${collapsed ? '<span class="security-muted">Collapsed until you open it</span>' : ''}</div>${items.map((f) => findingCard(f, collapsed)).join('')}</section>`;
  };
  return section('urgent', 'Urgent', false) + section('important', 'Important', false) + section('smaller', 'Smaller concerns', true);
}

function renderCoverage(coverage = []) {
  if (!coverage.length) return '';
  const labels = { secrets: 'Saved-secret patterns', dependencies: 'Dependency audit', sast: 'Semgrep rules', surfaces: 'Surface inventory', config: 'Configuration and infrastructure' };
  return `<section class="security-card security-coverage"><div class="security-card-heading"><div><span class="security-eyebrow">What Orbit checked</span><h2>Coverage ${helpPopover('coverage', 'Coverage records what was scanned, what was not applicable, and where a check could not run.')}</h2>${dependencyCoverageSummary(coverage) ? `<p class="security-muted">${escapeHtml(dependencyCoverageSummary(coverage))}</p>` : ''}</div></div><div class="security-coverage-list">${coverage.map((item) => { const status = String(item.status || (item.scanned === false ? 'gap' : 'scanned')).toLowerCase(); const partial = status === 'partial'; const gap = status === 'gap' || partial; const label = item.label || item.check || labels[item.scanner] || item.scanner || 'Security check'; const location = [item.project, item.path].filter(Boolean).join(' · '); const aka = state.showTerms && gap ? ' · aka coverage gap' : ''; return `<div><span class="security-coverage-status ${gap ? 'security-coverage-status--gap' : ''}">${escapeHtml(partial ? 'Partly checked' : gap ? 'Gap' : status === 'not_applicable' ? 'Not applicable' : 'Checked')}</span><span>${escapeHtml(label)}${location ? ` · ${escapeHtml(location)}` : ''}${escapeHtml(aka)}</span><small>${escapeHtml(item.reason || item.detail || '')}</small></div>`; }).join('')}</div></section>`;
}

function hasCoverageGap(coverage = []) {
  return coverage.some((item) => ['gap', 'partial', 'missing', 'error'].includes(String(item.status || '').toLowerCase()) || item.scanned === false);
}

function dashboardLead(data) {
  if (!data.runs.length) return 'No audit yet. Run a quick check to see what Orbit finds.';
  const open = data.findings.filter((finding) => !finding.triage && ['open', 'regressed', 'marked-resolved'].includes(finding.state));
  const worst = open.find((finding) => finding.severity === 'urgent') || open.find((finding) => finding.severity === 'important');
  if (!worst) return 'Nothing urgent came up in the latest findings.';
  const project = worst.project || 'one project';
  return `${project} has ${worst.severity === 'urgent' ? '1 urgent problem' : 'an important problem'}. Review the finding below to decide what to do.`;
}

export function renderCostAutomationGroup(costAutomation = {}) {
  const findings = Array.isArray(costAutomation.findings) ? costAutomation.findings.map(normalizeFinding).filter(item => !item.triage && item.state !== 'verified-resolved') : [];
  const rows = findings.map((item) => {
    const details = item.details || {};
    const commit = details.commit ? ` · Added in commit ${escapeHtml(String(details.commit).slice(0, 7))}` : '';
    const trigger = item.ruleId === 'cost.workflow.policy' && Array.isArray(details.value) && details.value.length === 1
      ? `Runs automatically on ${details.value[0] === 'push' ? 'every push' : details.value[0]}` : item.title;
    const policy = item.ruleId === 'cost.workflow.policy' ? ' · This project is set to manual-only workflows.' : '';
    return `<button type="button" class="security-quiet-card security-cost-finding" data-security-action="finding" data-security-id="${escapeHtml(item.id)}"><span class="security-quiet-heading"><span class="material-symbols-rounded" aria-hidden="true">toll</span><span class="security-eyebrow">${escapeHtml(severityLabel(item.severity))}</span><span class="material-symbols-rounded security-quiet-arrow" aria-hidden="true">arrow_forward</span></span><strong>${escapeHtml(trigger)}</strong><small>${escapeHtml(item.path)}${commit}${policy || ` · ${escapeHtml(item.impact)}`}</small></button>`;
  }).join('');
  const summary = costAutomation.summary || {};
  const total = Number(summary.urgent || 0) + Number(summary.important || 0) + Number(summary.smaller || 0);
  return `<section class="security-cost-automation"><div class="security-card-heading"><div><span class="security-eyebrow">Separate from Security findings</span><h2>Cost and automation</h2></div><strong>${total} open</strong></div><div class="security-support-grid">${rows || '<section class="security-quiet-card"><strong>No cost-bearing automation findings.</strong><small>Repository-visible checks did not find a configured threshold breach.</small></section>'}</div></section>`;
}

export function renderCostWatchGroup(costWatch = {}) {
  const rows = (costWatch.results || []).flatMap(result => {
    const provider = result.provider === 'github' ? 'GitHub Actions' : result.provider === 'neon' ? 'Neon' : 'Vercel';
    if (result.status !== 'checked') {
      const lastConfirmed = (result.findings || []).map(item => item.lastConfirmedAt).filter(Boolean).sort().at(-1);
      const stale = result.stale && lastConfirmed ? ` Stale — last confirmed ${formatDate(lastConfirmed)}.` : '';
      return [`<section class="security-quiet-card security-cost-watch-result"><span class="security-eyebrow">${escapeHtml(result.status)}</span><strong>${escapeHtml(provider)} activity couldn't be checked · ${escapeHtml(result.reason || 'The provider did not return current activity.')}</strong>${stale ? `<small>${escapeHtml(stale.trim())}</small>` : ''}</section>`];
    }
    return (result.findings || []).map(item => `<section class="security-quiet-card security-cost-watch-result"><span class="security-eyebrow">${escapeHtml(severityLabel(item.severity))}</span><strong>${escapeHtml(item.summary)}</strong>${item.stale ? `<small>Stale — last confirmed ${escapeHtml(formatDate(item.lastConfirmedAt))}.</small>` : ''}</section>`);
  });
  return `<section class="security-cost-automation security-cost-watch"><div class="security-card-heading"><div><span class="security-eyebrow">Live provider evidence</span><h2>Cost activity watch</h2></div></div><div class="security-support-grid">${rows.join('') || '<section class="security-quiet-card"><strong>No live cost watches have run.</strong><small>Turn on a provider in Security settings to check it daily.</small></section>'}</div></section>`;
}

function renderDashboard() {
  const data = state.data || normalizeDashboard({});
  const dashboardTrends = state.dashboardTrends || data.trends || {};
  const dashboardSeries = Array.isArray(dashboardTrends.series) ? dashboardTrends.series[0] : null;
  const sparkline = dashboardSeries ? trendChartMarkup(dashboardSeries.points, { compact: true, label: 'Recent unresolved findings trend' }) : '';
  const leadFinding = data.findings.find((finding) => !finding.triage && ['open', 'regressed', 'marked-resolved'].includes(finding.state));
  const projects = data.projects.map((project) => {
    const finding = data.runs.length ? data.findings.find((item) => item.project === project.slug && !item.triage && item.state !== 'verified-resolved') : null;
    const target = finding ? `<button type="button" class="security-text-button" data-security-action="finding" data-security-id="${escapeHtml(finding.id)}">${escapeHtml(finding.title)}</button>` : `<span>${escapeHtml(data.runs.length ? 'No open finding in the latest audit' : 'No audit yet')}</span>`;
    return `<div class="security-project-line"><span class="security-project-dot ${finding ? `security-project-dot--${escapeHtml(finding.severity)}` : 'security-project-dot--neutral'}"></span><strong>${escapeHtml(project.name || project.slug)}</strong>${target}</div>`;
  }).join('');
  const recent = data.runs.slice(0, 3).map((run) => `<button type="button" class="security-recent-audit" data-security-action="recent-run" data-security-id="${escapeHtml(run.id)}"><span class="security-project-dot ${runStatusDotClass(run)}"></span><strong>${escapeHtml(statusLabel(run.status || 'audit'))}</strong><small>${escapeHtml(formatDate(run.finishedAt || run.createdAt))}</small></button>`).join('');
  const spend = data.spend?.available ? `${data.spend.usd == null ? 'Not recorded' : `~$${Number(data.spend.usd).toFixed(2)}`}` : 'No spend data yet';
  const spendNote = data.spend?.available ? `${Number(data.spend.calls || 0)} recorded security-scan calls${data.spend.unknownCosts ? ` · ${Number(data.spend.unknownCosts)} unknown cost${Number(data.spend.unknownCosts) === 1 ? '' : 's'}` : ''}` : 'Local checks have no model charge.';
  const projectCount = data.projects.length;
  const auditMeta = `${projectCount} project${projectCount === 1 ? '' : 's'} · quick checks available${data.readiness?.deep?.available ? ' · deep audit ready' : ''}`;
  const quietHeader = (icon, label) => `<span class="security-quiet-heading"><span class="material-symbols-rounded" aria-hidden="true">${icon}</span><span class="security-eyebrow">${label}</span><span class="material-symbols-rounded security-quiet-arrow" aria-hidden="true">arrow_forward</span></span>`;
  const openPriority = data.summary.urgent + data.summary.important;
  const improving = data.runs.length
    ? `<div class="security-improving-body"><span><strong>${openPriority}</strong><small>open</small></span>${sparkline}</div><small>See one baseline series over time; scope changes start a new line.</small>`
    : '<strong>No comparison series yet</strong><small>See one baseline series over time; scope changes start a new line.</small>';
  return `${renderHeader('Security')}<div class="security-dominant-grid"><section class="security-card security-glance-card"><div class="security-lead-line"><span class="security-project-dot ${leadFinding ? `security-project-dot--${escapeHtml(leadFinding.severity)}` : 'security-project-dot--neutral'}"></span><h2>${escapeHtml(dashboardLead(data))}</h2></div><div class="security-project-lines">${projects || '<p class="security-muted">Choose a project to begin your first audit.</p>'}</div><button type="button" class="security-text-button security-trends-link" data-security-action="trends">See trends across projects <span class="material-symbols-rounded" aria-hidden="true">arrow_forward</span></button></section><section class="security-action-card"><div class="security-action-tile" aria-hidden="true"><span class="material-symbols-rounded">security</span></div><h2>Look again, end to end</h2><button type="button" class="security-action security-audit-action" data-security-action="new-run"><span class="material-symbols-rounded" aria-hidden="true">security</span>Audit my codebase</button><small>${escapeHtml(auditMeta)}</small><span class="security-quick-note"><span class="material-symbols-rounded" aria-hidden="true">bolt</span>Quick checks already run on every change</span></section></div><div class="security-support-grid"><button type="button" class="security-quiet-card" data-security-action="trends">${quietHeader('trending_down', 'Are we improving')}${improving}</button><section class="security-quiet-card">${quietHeader('history', 'Recent audits')}${recent || '<small>No completed audits yet.</small>'}</section><button type="button" class="security-quiet-card" data-security-action="manage">${quietHeader('toll', 'Spend this month')}<strong>${escapeHtml(spend)}</strong><small>${escapeHtml(spendNote)}</small></button></div>${renderCostAutomationGroup(data.costAutomation)}${renderCostWatchGroup(data.costWatch)}<div class="security-dashboard-footer"><button type="button" class="security-text-button security-aside-link" data-security-action="set-aside"><span class="material-symbols-rounded" aria-hidden="true">inventory_2</span>${data.findings.filter((finding) => finding.triage).length} things you have set aside</button></div>`;
}

function renderConnect() {
  const readiness = state.data?.readiness || {};
  return `${renderHeader('Connect for a deep audit')}<section class="security-card security-connect-card"><div class="security-connect-icon">◈</div><h2>Quick checks are available without an account.</h2><p>Deep audits use a configured provider or account credits to explain code and dependency risks. Orbit reports findings and coverage gaps plainly.</p><div class="security-readiness-detail"><strong>${escapeHtml(readiness.deep?.reason || 'Add a provider key or credits in Settings.')}</strong>${readiness.deep?.code ? `<span>${escapeHtml(readiness.deep.code)}</span>` : ''}</div><div class="security-card-actions">${actionButton('Open account settings', 'open-settings', { kind: 'quiet' })}${actionButton('Back to Security', 'dashboard')}</div></section>`;
}

function renderRunForm() {
  const data = state.data || normalizeDashboard({});
  const selected = state.runForm.projects;
  const projectOptions = data.projects.length ? data.projects.map((project) => `<label class="security-project-option"><input type="checkbox" name="security-project" value="${escapeHtml(project.slug)}"${selected.includes(project.slug) ? ' checked' : ''}><span><strong>${escapeHtml(project.name || project.displayName || project.slug)}</strong><small>${escapeHtml(project.slug)}</small></span></label>`).join('') : '<p class="security-muted">No registered projects are available.</p>';
  const deepUnavailable = data.readiness?.deep && data.readiness.deep.available === false;
  return `${renderHeader('Start an audit')}<form class="security-card security-run-form" data-security-form="run"><div class="security-form-section"><span class="security-eyebrow">1 · Projects</span><h2>Which projects should Orbit check?</h2><div class="security-project-list">${projectOptions}</div></div><div class="security-form-section"><span class="security-eyebrow">2 · How careful?</span><div class="security-choice-grid"><label><input type="radio" name="security-profile" value="standard"${state.runForm.profile === 'standard' ? ' checked' : ''}><span><strong>Quick checks</strong><small>Working tree, deterministic scanners.</small></span></label><label class="${deepUnavailable ? 'security-choice--disabled' : ''}"><input type="radio" name="security-profile" value="deep"${state.runForm.profile === 'deep' ? ' checked' : ''}${deepUnavailable ? ' disabled' : ''}><span><strong>Deep audit</strong><small>${escapeHtml(deepUnavailable ? (data.readiness.deep.reason || 'Account or credits required.') : 'Adds dependency, route, and code analysis.')}</small></span></label><label><input type="radio" name="security-profile" value="history"${state.runForm.profile === 'history' ? ' checked' : ''}><span><strong>History scan</strong><small>Check up to 50 recent commits.</small></span></label><label><input type="radio" name="security-profile" value="full"${state.runForm.profile === 'full' ? ' checked' : ''}><span><strong>Full audit</strong><small>Independent sub-agent checks on your connected coding account.</small></span></label></div>${state.runForm.profile === 'full' ? renderFullAuditChoices(state.runForm, data.fullReadiness) : ''}</div><div class="security-card-actions">${actionButton('Cancel', 'dashboard', { kind: 'quiet' })}<button type="submit" class="security-action"${selected.length ? '' : ' disabled'}>Review audit</button></div></form>`;
}

// Orbit has no cost estimate for a Deep run, so the confirmation states the one
// bound it can guarantee: how many model calls a single file may cost.
export function deepCallBoundCopy(fallback = null) {
  const model = fallback && fallback.available ? String(fallback.model || 'the fallback model') : null;
  return model
    ? `Fallback model on: at most two model calls per reviewed file — one to the primary model, and one to ${model} only when the primary refuses, returns nothing, or returns an unusable response. The run stops before exceeding that.`
    : 'Fallback model off: at most one model call per reviewed file. The run stops before exceeding that.';
}

export function renderFullAuditChoices(form, readiness = {}) {
  return `<div class="security-full-options"><p>Choose one project for each Full audit. Its budget covers all phases and sub-agents.</p><div class="security-choice-grid" role="group" aria-label="Full audit breadth">${['quick','standard','deep'].map(breadth => `<label><input type="radio" name="security-full-breadth" value="${breadth}"${form.breadth === breadth ? ' checked' : ''}><span><strong>${breadth[0].toUpperCase()+breadth.slice(1)}</strong><small>${breadth === 'quick' ? 'One hunting wave; partial coverage.' : breadth === 'standard' ? 'Coverage-led hunting and independent verification.' : 'More coverage and separate verification phases.'}</small></span></label>`).join('')}</div><label class="security-full-budget">Maximum agent invocations<input type="number" name="security-full-budget" min="${form.breadth === 'quick' ? 6 : 7}" step="1" required value="${escapeHtml(String(form.budget))}" aria-describedby="security-full-budget-help"></label><p id="security-full-budget-help">Includes reconnaissance, hunters, critics and verifiers. This limits agent calls; Orbit has no cost estimate.</p>${readiness.available ? '' : `<div class="security-warning" role="note"><strong>Full audit is unavailable on this runner.</strong><span>${escapeHtml(readiness.reason || 'A runner with parallel sub-agents and enforced Full audit policies is required.')}</span></div>`}</div>`;
}

export function renderFullAuditDisclosure(form) {
  return `<div class="security-warning security-full-disclosure" role="note"><strong>Full audit runs a coding agent with many sub-agents on your connected account.</strong><p>The provider sees your project source. This can take a long time and Orbit has no cost estimate.</p><p>Breadth: ${escapeHtml(form.breadth)}. Your strict agent-invocation budget: <strong>${escapeHtml(String(form.budget))}</strong>, across all phases.</p><p>Inspection only: Orbit cannot enforce every target-code sandbox control. Leads that needed code execution stay ‘needs a closer look’.</p><p>This stages a read-only audit in the coding queue for approval. It does not commit changes. Full audit cannot run on a schedule.</p></div>`;
}

export function renderFullAuditSummary(run) {
  if (run?.scope?.profile !== 'full') return '';
  const audits=run.fullAudits || [];
  return `<section class="security-card security-full-summary"><h2>Full audit</h2>${run.fullAuditQueue ? `<p>Coding queue record ${escapeHtml(String(run.fullAuditQueue))}. Review and approve this read-only audit in the Pipeline.</p>` : ''}<p>Inspection only — leads that needed code execution stay ‘needs a closer look’.</p>${audits.map(audit => `<p>${Number(audit.counts?.confirmed || 0)} confirmed · ${Number(audit.counts?.needs_validation || 0)} need a closer look · ${Number(audit.counts?.rejected || 0)} rejected.</p><p>Actual usage: ${audit.usage?.usd == null ? 'not recorded' : `$${Number(audit.usage.usd).toFixed(2)}`}. Agent invocations: ${audit.agentInvocations == null ? 'not recorded' : Number(audit.agentInvocations)}${audit.budget ? ` / ${Number(audit.budget)}` : ''}.</p>${audit.sourceRef ? `<p class="security-muted">Source ${escapeHtml(audit.sourceRef)} · Skill ${escapeHtml(audit.skillHash || '')}</p>` : ''}${audit.reason ? `<p>${escapeHtml(audit.reason)}</p>` : ''}${audit.validatorOutput?.length ? `<details><summary>Validator output</summary><pre>${escapeHtml(audit.validatorOutput.join('\n'))}</pre></details>` : ''}<div class="security-card-actions">${(audit.artifacts || []).filter(name => ['REPORT.md','FINDINGS-DETAIL.md','NEEDS-VALIDATION.md'].includes(name)).map(name => `<a class="security-text-button" href="/api/security/runs/${encodeURIComponent(run.id)}/reports/${encodeURIComponent(name)}" download>${escapeHtml(name)}</a>`).join('')}</div>${audit.needsValidation?.length ? `<section class="security-needs-validation"><h2>Needs a closer look</h2><p>These leads have no severity. Their unresolved facts need an independent check.</p>${audit.needsValidation.map(item => `<article class="security-quiet-card"><strong>${escapeHtml(item.title)}</strong><p>${escapeHtml(item.description)}</p><p>${escapeHtml((item.blockers || []).join('; '))}</p></article>`).join('')}</section>` : ''}`).join('')}</section>`;
}

export function renderConfirm() {
  const form = state.runForm;
  const names = form.projects.map((slug) => state.data?.projects?.find((project) => project.slug === slug)?.name || slug).join(', ');
  const full = form.profile === 'full';
  const paid = form.profile === 'deep' || full;
  const history = form.profile === 'history';
  const profileLabel = full ? 'Full audit' : paid ? 'Deep checks' : history ? 'History scan' : 'Quick checks';
  const projectLabel = form.projects.length === 1 ? 'project' : 'projects';
  const bounds = auditBounds(form.profile);
  const fullDisclosure = full ? renderFullAuditDisclosure(form) : '';
  const deepDisclosure = paid && !full ? `<div class="security-warning" role="note"><strong>Deep review uses an external model.</strong><span>Redacted source snippets, bounded to up to 60 files, are sent to the selected provider. Redaction and model review can miss context or findings. Provider charges and completion time follow the account; Orbit does not estimate either.</span><span>${escapeHtml(deepCallBoundCopy(state.data?.readiness?.deepFallback))}</span></div>` : '';
  return `${renderProductHeader()}<section class="security-centered-page security-confirm-page"><div class="security-reference-icon"><span class="material-symbols-rounded" aria-hidden="true">security</span></div><h1 tabindex="-1">Run a full audit</h1><div class="security-confirm-line"><span><span class="material-symbols-rounded" aria-hidden="true">folder_open</span>${escapeHtml(String(form.projects.length))} ${projectLabel}</span><i></i><span><span class="material-symbols-rounded" aria-hidden="true">schedule</span>${escapeHtml(profileLabel)}</span><i></i><span><span class="material-symbols-rounded" aria-hidden="true">toll</span>${paid ? 'Account usage' : 'No model charge'}</span></div><div class="security-reference-actions">${actionButton('Cancel', 'new-run', { kind: 'quiet' })}${actionButton('Run it', 'confirm-run', { icon: 'play_arrow' })}</div>${fullDisclosure}<details class="security-confirm-options"><summary>Change what’s scanned</summary><div><p>Smart defaults are already chosen for ${escapeHtml(names || 'the selected projects')}. Most people do not need to change them.</p><ul>${bounds.map((bound) => `<li>${escapeHtml(bound)}</li>`).join('')}</ul>${deepDisclosure}<p><strong>Limit:</strong> These checks are not a professional security audit.</p></div></details></section>`;
}

function evidenceAction(run) {
  return run?.id && ['completed','partial','failed','cancelled'].includes(run.status) ? actionButton('Export evidence','export-evidence',{kind:'quiet',icon:'download'}) : '';
}

export async function downloadSecurityEvidence(client, runId, {documentImpl=globalThis.document, urlApi=globalThis.URL} = {}) {
  const text=await client.exportEvidence(runId);
  const url=urlApi.createObjectURL(new Blob([text],{type:'application/json'}));
  try {const link=documentImpl.createElement('a');link.href=url;link.download='orbit-security-evidence.json';link.click();}
  finally {urlApi.revokeObjectURL(url);}
}

function renderClean(run, findings = [], coverage = []) {
  const checked = coverage.filter((item) => String(item.status || '').toLowerCase() === 'scanned').length;
  const projectCount = (run?.projects || []).length;
  const projectWord = projectCount === 1 ? 'project' : 'projects';
  const coverageNote = `${evidenceAction(run)}${coverage.length ? `<p class="security-clean-coverage-note">All scanned areas are accounted for${state.showTerms ? ' · no coverage gaps' : ''}.</p>` : ''}`;
  return `${renderHeader('Audit complete')}${renderFullAuditSummary(run)}<section class="security-card security-clean-card"><div class="security-clean-icon" aria-hidden="true">✓</div><span class="security-eyebrow">${escapeHtml(formatDate(run?.finishedAt || run?.createdAt))}</span><h2>No urgent or important findings remain in review</h2><p>I checked ${escapeHtml(String(checked || coverage.length || 0))} areas across ${escapeHtml(String(projectCount))} ${projectWord} for saved credentials, code patterns, and dependency risks. No urgent or important findings remain in review; set-aside findings stay recorded for later.</p>${coverageNote}${renderChecklistLinks(run, 'clean')}</section>${renderCoverage(coverage)}<section class="security-card security-clean-caveat"><p>These results cover this completed run. Set-aside findings remain recorded for later review, and new code can introduce new problems, so keep auditing.</p><div class="security-card-actions">${actionButton('Past audits', 'manage', { kind: 'quiet' })}${actionButton('Run again', 'new-run')}</div></section>`;
}

function renderChecklistLinks(run, returnView = 'results') {
  const baselineId = run?.baselineId || run?.baseline_id;
  if (String(run?.status || '').toLowerCase() !== 'completed') return '';
  const projects = Array.isArray(run?.projects) ? run.projects : [];
  if (!baselineId || !projects.length) return '';
  return `<div class="security-checklist-links"><span class="security-eyebrow">Reviewer checklist</span><p>Record ASVS L1 evidence for this completed baseline, even when this run returned no findings.</p>${projects.map((project) => `<button type="button" class="security-action security-action--quiet" data-security-action="open-checklist" data-security-baseline-id="${escapeHtml(baselineId)}" data-security-project="${escapeHtml(project)}" data-security-return-view="${escapeHtml(returnView)}" data-security-run-id="${escapeHtml(run?.id || '')}">Review ${escapeHtml(project)} checklist</button>`).join('')}</div>`;
}

export function renderRun(run, findings = [], coverage = []) {
  if (!isActiveSecurityRun(run)) coverage = [...coverage, ...securityCoverageGaps(run, coverage)];
  const active = isActiveSecurityRun(run);
  const status = statusLabel(run?.status || 'starting');
  const progress = progressPercent(run?.progress);
  const projects = Array.isArray(run?.projects) ? run.projects.join(', ') : '';
  const progressUnit = run?.progress?.scanner === 'deep' ? 'files reviewed' : 'projects done';
  const progressText = run?.progress?.total ? `${Number(run.progress.done || 0)} of ${Number(run.progress.total)} ${progressUnit}${run.progress.project ? ` · Scanning ${run.progress.project}` : ''}` : '';
  if (active) {
    return `${renderProductHeader()}<section class="security-centered-page security-running-page"><span class="material-symbols-rounded security-spinner" aria-hidden="true">progress_activity</span><h1 tabindex="-1">Auditing your codebase…</h1><div class="security-running-progress"><div class="security-progress" role="progressbar" aria-label="Audit progress" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100"><span style="width:${progress}%"></span></div><p><span>${escapeHtml(progressText || 'Checking coverage as results arrive.')}</span><span>${escapeHtml(status)}</span></p></div>${actionButton('Cancel (keep what’s done so far)', 'cancel-run', { kind: 'quiet' })}</section>`;
  }
  if (!findings.length) {
    if (isCleanSecurityRun(run, findings, coverage)) return renderClean(run, findings, coverage);
    const terminalStatus = String(run?.status || '').toLowerCase();
    const heading = terminalStatus === 'cancelled' ? 'Audit stopped' : terminalStatus === 'failed' ? 'Audit could not finish' : 'Audit finished with limited coverage';
    return `${renderProductHeader()}<section class="security-results-page">${renderFullAuditSummary(run)}<header class="security-results-heading"><span class="material-symbols-rounded" aria-hidden="true">warning</span><div><h1 tabindex="-1">${escapeHtml(heading)}</h1><small>${escapeHtml(formatDate(run?.finishedAt || run?.createdAt))}</small></div>${evidenceAction(run)}${actionButton('Run again', 'new-run', { kind: 'quiet', icon: 'refresh' })}</header><p class="security-results-summary">This run found <strong>0 urgent problems</strong>, <strong>0 important</strong>, and 0 smaller in the areas it completed.</p><div class="security-coverage-banner"><span class="material-symbols-rounded" aria-hidden="true">warning</span><p><strong>This is not the full picture.</strong><small>Some areas could not be scanned. Earlier unresolved findings stay recorded until a later audit covers their exact surfaces.</small></p></div><details class="security-results-coverage" open><summary>What Orbit checked</summary>${renderCoverage(coverage)}</details></section>`;
  }
  const severityRank = { urgent: 0, important: 1, smaller: 2 };
  const normalized = findings.map(normalizeFinding).sort((left, right) => severityRank[left.severity] - severityRank[right.severity]);
  const priority = normalized.filter((finding) => finding.severity !== 'smaller');
  const smaller = normalized.filter((finding) => finding.severity === 'smaller');
  const hero = priority[0] || null;
  const rest = priority.slice(1);
  const summary = summarizeSecurityFindings(normalized);
  const gap = String(run?.status || '').toLowerCase() !== 'completed' || hasSecurityCoverageGap(run, coverage);
  const occurrence = hero?.occurrences[0] || {};
  const resultRow = (finding) => `<button type="button" class="security-result-row" data-security-action="finding" data-security-id="${escapeHtml(finding.id)}"><span class="security-project-dot security-project-dot--${escapeHtml(finding.severity)}"></span><strong>${escapeHtml(severityLabel(finding.severity))}</strong><span><b>${escapeHtml(finding.title)}</b><small>${escapeHtml(finding.project)}${finding.path ? ` · ${escapeHtml(finding.path)}` : ''}</small></span><span class="material-symbols-rounded" aria-hidden="true">chevron_right</span></button>`;
  const heroMarkup = hero ? `<article class="security-hero-finding security-hero-finding--${escapeHtml(hero.severity)}"><span class="security-severity security-results-severity"><span class="security-project-dot security-project-dot--${escapeHtml(hero.severity)}"></span>Most important · ${escapeHtml(severityLabel(hero.severity))}</span><h2>${escapeHtml(hero.title)}</h2><p>${escapeHtml(hero.impact || 'Review this finding to understand the practical risk.')}</p><small><span class="material-symbols-rounded" aria-hidden="true">location_on</span>${escapeHtml(hero.project)}${occurrence.path || hero.path ? ` · ${escapeHtml(occurrence.path || hero.path)}` : ''}</small><div class="security-reference-actions"><button type="button" class="security-action" data-security-action="fix-finding" data-security-id="${escapeHtml(hero.id)}"><span class="material-symbols-rounded" aria-hidden="true">build</span>Fix this</button><button type="button" class="security-action security-action--quiet" data-security-action="triage-finding" data-security-id="${escapeHtml(hero.id)}">Not a problem</button></div></article>` : '';
  const planMarkup = priority.length > 1 ? '<button type="button" class="security-plan-callout" data-security-action="create-plan"><span class="material-symbols-rounded" aria-hidden="true">checklist</span><span><strong>That’s a lot to work through — let Orbit draft a plan</strong><small>A triaged, ordered plan of attack. You review it before anything runs.</small></span><span class="material-symbols-rounded" aria-hidden="true">arrow_forward</span></button>' : '';
  const smallerMarkup = smaller.length ? `<details class="security-smaller-findings"><summary><span class="material-symbols-rounded" aria-hidden="true">expand_more</span>${smaller.length} smaller item${smaller.length === 1 ? '' : 's'}</summary><div>${smaller.map(resultRow).join('')}</div></details>` : '';
  return `${renderProductHeader()}<section class="security-results-page">${renderFullAuditSummary(run)}<header class="security-results-heading"><span class="material-symbols-rounded" aria-hidden="true">check_circle</span><div><h1 tabindex="-1">${gap ? 'Audit finished with limited coverage' : 'Audit complete'}</h1><small>${escapeHtml(formatDate(run?.finishedAt || run?.createdAt))}</small></div>${evidenceAction(run)}${actionButton('Run again', 'new-run', { kind: 'quiet', icon: 'refresh' })}</header><p class="security-results-summary">Orbit found <strong>${Number(summary.urgent || 0)} urgent problem${Number(summary.urgent || 0) === 1 ? '' : 's'}</strong>, <strong>${Number(summary.important || 0)} important</strong>, and ${Number(summary.smaller || 0)} smaller.</p>${gap ? '<div class="security-coverage-banner"><span class="material-symbols-rounded" aria-hidden="true">warning</span><p><strong>Some areas could not be scanned, so this is not the full picture.</strong><small>Open “What Orbit checked” for the recorded coverage gaps.</small></p></div>' : ''}${heroMarkup}${planMarkup}${rest.length ? `<section class="security-rest-findings"><span class="security-eyebrow">The rest — most important first</span>${rest.map(resultRow).join('')}</section>` : ''}${smallerMarkup}<details class="security-results-coverage"><summary>What Orbit checked</summary>${renderCoverage(coverage)}${renderChecklistLinks(run)}</details></section>`;
}

export function renderTriageForm(finding, kind) {
  const copy = {
    not_problem: { question: 'Why is this not a problem?', action: 'Set aside as not a problem' },
    risk_accepted: { question: 'Why are you accepting this risk?', action: 'Accept this risk' },
    deferred: { question: 'Why should this wait?', action: 'Defer this finding' },
  }[kind] || { question: 'Why should this finding be set aside?', action: 'Set aside' };
  const suppression = kind === 'not_problem' && finding.suppressionEligible === true
    ? `<label class="security-triage-suppression"><input type="checkbox" name="suppressPattern"> <strong>Also set aside future matches in this file</strong></label><small>Scope: ${escapeHtml(finding.project)} · ${escapeHtml(finding.path || finding.container || 'project')} · ${escapeHtml(finding.ruleId || finding.type)}${finding.scanner ? ` · ${escapeHtml(finding.scanner)}` : ''}</small><small>Every matching finding stays in the record; this does not verify or resolve the underlying issue.</small>`
    : kind === 'not_problem'
      ? '<p class="security-muted">Pattern suppression is unavailable for this finding. This decision applies to this finding only.</p>'
      : '';
  const returnAt = kind === 'deferred' ? '<label>Bring it back on<input type="date" name="returnAt" required></label>' : '';
  return `<form class="security-triage-form" data-security-form="triage" data-security-kind="${escapeHtml(kind)}" data-security-id="${escapeHtml(finding.id)}"><p><strong>${escapeHtml(copy.question)}</strong></p><label>Reason<textarea name="reason" rows="3" required maxlength="2000" placeholder="Add a short reason"></textarea></label>${returnAt}${suppression}<div class="security-card-actions"><button type="submit" class="security-action">${escapeHtml(copy.action)}</button><button type="button" class="security-text-button" data-security-action="cancel-triage">Cancel</button></div></form>`;
}

export function renderFindingDetail(finding) {
  const f = normalizeFinding(finding);
  const remediation = f.remediation || {};
  const resolved = ['verified-resolved', 'marked-resolved'].includes(f.state);
  const needsRotation = f.type === 'secret' && !f.rotationConfirmed;
  const codeVerified = f.codeVerified === true;
  const resolutionNote = codeVerified && needsRotation ? `<div class="security-warning" role="note"><strong>Code fixed — rotation still needed.</strong><span>Confirm revocation or rotation with the provider before this secret is fully resolved.</span>${state.showTerms ? '<em>aka rotate the credential</em>' : ''}</div>` : '';
  const restoreAction = f.triage ? actionButton('Restore finding', 'restore', { kind: 'quiet' }) : '';
  const fixAction = !resolved && !f.triage ? actionButton('Preview a fix', 'fix-preview') : '';
  const markAction = !resolved && !f.triage ? actionButton('I’ve fixed it', 'mark-fixed', { kind: 'quiet', icon: 'check' }) : '';
  const verifyAction = !f.triage ? actionButton('Verify with a fresh scan', 'verify', { kind: 'quiet' }) : '';
  const rotationAction = needsRotation && !f.triage ? actionButton('Confirm rotation', 'rotation', { kind: 'quiet' }) : '';
  const recurringAction = isRecurringFinding(f) ? actionButton(`Review ${f.occurrences.length} occurrences`, 'recurring-review', { kind: 'quiet' }) : '';
  const timing = [
    Number.isFinite(f.dwellMs) ? `Open review time ${formatDwell(f.dwellMs)}` : '',
    Number.isFinite(f.ageMs) ? `Finding age ${formatDwell(f.ageMs)}` : '',
  ].filter(Boolean).join(' · ');
  const timingMarkup = timing ? `<p class="security-detail-timing">${escapeHtml(timing)}${state.showTerms ? ' · aka cumulative open time' : ''}</p>` : '';
  const term = state.showTerms ? SECURITY_TERMS[f.type] : null;
  const termMarkup = term ? `<div class="security-term-note"><strong>${escapeHtml(term[0])}</strong><span>${escapeHtml(term[1])}</span></div>` : '';
  const advisoryUrl = safeHttpsUrl(remediation.advisory || remediation.advisoryUrl);
  const advisoryMarkup = advisoryUrl ? `<p class="security-advisory"><a href="${escapeHtml(advisoryUrl)}" target="_blank" rel="noreferrer">Read advisory</a></p>` : '';
  const evidenceMarkup = f.occurrences.length ? `<div class="security-occurrences">${f.occurrences.map((occurrence) => `<div><code>${escapeHtml(occurrence.path || f.path || 'project')}</code>${occurrence.line ? `<span>line ${escapeHtml(occurrence.line)}</span>` : ''}<pre>${escapeHtml(occurrence.evidence || 'Evidence is redacted or unavailable.')}</pre></div>`).join('')}</div>` : '<p class="security-muted">No occurrence detail was returned.</p>';
  const historyMarkup = f.history.length ? `<div class="security-history">${f.history.map((event) => `<div><span>${escapeHtml(statusLabel(event.from || ''))} → ${escapeHtml(statusLabel(event.to || ''))}</span><small>${escapeHtml(formatDate(event.createdAt))} · ${escapeHtml(event.actor || '')}${event.reason ? ` · ${escapeHtml(event.reason)}` : ''}</small></div>`).join('')}</div>` : '<p class="security-muted">No state changes recorded.</p>';
  const technicalMarkup = `<details class="security-technical-detail"><summary><span class="material-symbols-rounded" aria-hidden="true">code</span><strong>Technical detail</strong><span class="security-sr-only">Evidence, history, checklist, and advisory</span></summary><div class="security-technical-body"><section><div class="security-card-heading"><div><span class="security-eyebrow">What Orbit found</span><h3>Evidence</h3></div></div>${evidenceMarkup}</section>${advisoryMarkup}${checklistAssessmentMarkup(f)}<section><div class="security-card-heading"><div><span class="security-eyebrow">History</span><h3>What changed</h3></div></div>${historyMarkup}</section></div></details>`;
  const returnAction = state.returnView === 'plan' && state.plan?.id ? actionButton('Return to fix plan', 'back-plan', { kind: 'quiet' }) : '';
  const reviewActions = `${markAction}<button type="button" class="security-action security-action--quiet" data-security-action="triage" data-security-kind="not_problem">Not a problem</button><button type="button" class="security-action security-action--quiet" data-security-action="triage" data-security-kind="risk_accepted">Accept risk</button><button type="button" class="security-action security-action--quiet" data-security-action="triage" data-security-kind="deferred">Later</button>`;
  const primaryActions = f.triage ? restoreAction : resolved ? verifyAction : f.domain === 'cost' ? reviewActions : `<button type="button" class="security-action" data-security-action="fix-preview"><span class="material-symbols-rounded" aria-hidden="true">build</span>Fix this</button>${reviewActions}`;
  const back = state.returnView === 'plan' ? { label: 'Back to fix plan', action: 'back-plan' } : state.returnView === 'results' ? { label: 'Back to results', action: 'back-results' } : { label: 'Back to Security', action: 'dashboard' };
  return `${renderProductHeader()}${renderSubnav(back.label, back.action)}<section class="security-reference-detail"><div class="security-detail-top"><span class="security-severity security-detail-severity"><span class="security-project-dot security-project-dot--${escapeHtml(f.severity)}"></span>${escapeHtml(severityLabel(f.severity))}</span><span class="security-state security-state--${escapeHtml(f.state)}">${escapeHtml(statusLabel(f.state))}${state.showTerms && f.state === 'regressed' ? ' · aka regression' : ''}</span></div><h1 tabindex="-1">${escapeHtml(f.title)}</h1><p class="security-detail-impact">${escapeHtml(f.impact)}</p><p class="security-reference-location"><span class="material-symbols-rounded" aria-hidden="true">location_on</span>${escapeHtml(f.project)} · ${escapeHtml(f.path || f.container || 'Project')}</p>${resolutionNote}${termMarkup}${timingMarkup}<div class="security-reference-actions security-finding-actions">${primaryActions}${rotationAction}${recurringAction}</div>${state.triageDraft?.findingId === f.id ? renderTriageForm(f, state.triageDraft.kind) : ''}<section class="security-how-card"><span class="material-symbols-rounded security-how-icon" aria-hidden="true">lightbulb</span><h2>${escapeHtml(remediation.title || 'Choose a next step')}</h2><p>${escapeHtml(remediation.description || 'Orbit can prepare a scoped change for your review.')}</p>${needsRotation ? '<div class="security-rotation-warning"><strong>This change alone does not make you safe.</strong><span>Rotate or revoke the exposed credential with its provider after the code change.</span></div>' : ''}</section><details class="security-reference-disclosure"><summary><span class="material-symbols-rounded" aria-hidden="true">schedule</span>When it appeared<span class="material-symbols-rounded" aria-hidden="true">expand_more</span></summary>${historyMarkup}</details>${technicalMarkup}<div class="security-detail-footer">${returnAction}</div></section>`;
}

export function renderFix(fix, options = {}) {
  const current = fix || {};
  const gate = options.gate ?? state.fixGate;
  const steps = Array.isArray(current.steps) ? current.steps : [];
  const status = String(current.status || 'preview').toLowerCase();
  const queued = ['approving', 'approved', 'queued', 'running', 'shipping', 'shipped', 'verifying'].includes(status);
  const rotationNeeded = status === 'rotation_needed';
  const queueMissing = current.queueMissing === true;
  const verificationRetry = ['verification_failed', 'verification_needed'].includes(status);
  const fixLabel = current.type === 'secret' ? 'Remove saved credential' : current.type === 'cve' ? 'Dependency update' : current.type === 'config' ? 'Configuration change' : 'Code change';
  const canApprove = canApproveFix(current);
  const userAction = current.type === 'secret'
    ? 'After Orbit verifies the code change, rotate or revoke the exposed credential with its provider and confirm the old value no longer works.'
    : current.type === 'cve'
      ? 'Review the proposed version and compatibility, then approve this one scoped update.'
      : current.type === 'config'
        ? 'Review the configuration or infrastructure change in context, then approve it before Orbit runs anything.'
        : 'Review this scoped change and its failure condition, then approve it before Orbit runs anything.';
  const typedSteps = steps.map((step) => {
    const text = typeof step === 'string' ? step : String(step?.text || step?.title || 'Review this step.');
    const explicitActor = typeof step === 'object' ? String(step.actor || step.who || '').toLowerCase() : '';
    const userOwned = explicitActor === 'user' || explicitActor === 'you' || /^you\b/i.test(text);
    const reviewOwned = !userOwned && /^(review|confirm)\b/i.test(text);
    const owner = userOwned ? 'Only you' : reviewOwned ? 'You review' : 'Orbit';
    const icon = userOwned || reviewOwned ? 'person' : 'smart_toy';
    return `<li data-security-step-type="${escapeHtml(userOwned ? 'user-action' : reviewOwned ? 'review' : current.type || 'code')}"><span class="security-fix-step-owner"><span class="material-symbols-rounded" aria-hidden="true">${icon}</span>${owner}</span><span>${escapeHtml(text)}</span></li>`;
  }).join('');
  // Secret fixes already have a compact Orbit/user ownership card and a
  // separate rotation warning. Repeating the same steps in a third card
  // pushes the approval controls below the review viewport.
  const stepsMarkup = typedSteps && current.type !== 'secret' ? `<section class="security-fix-step-list"><span class="security-eyebrow">What happens next</span><ol>${typedSteps}</ol></section>` : '';
  const proposedChange = current.preview?.after === ''
    ? '<p class="security-muted">Remove this statement.</p>'
    : current.preview?.after != null
      ? `<pre class="security-diff">${escapeHtml(current.preview.after)}</pre>`
      : '<p class="security-muted">No source is shown. Orbit will send the approved file-bounded task to the coding runner.</p>';
  const preview = current.preview && typeof current.preview === 'object'
    ? `<section class="security-change-card"><header><strong><span class="material-symbols-rounded" aria-hidden="true">difference</span>The change Orbit will make</strong><code>${escapeHtml((current.expectedFiles || [])[0] || '')}</code></header><div class="security-preview-panes"><div><span class="security-eyebrow"><i></i>Now</span><pre class="security-diff">${escapeHtml(current.preview.before || '')}</pre></div><div><span class="security-eyebrow"><i></i>After Orbit’s change<span class="security-sr-only"> Proposed change</span></span>${proposedChange}</div></div></section>`
    : (current.preview ? `<pre class="security-diff">${escapeHtml(current.preview)}</pre>` : '');
  if (gate && canApprove) {
    const scopedFile = (current.expectedFiles || [])[0] || 'Approved file scope';
    const effort = current.effort || current.complexity || 'One scoped step';
    const failureCondition = current.failureCondition
      ? `<p><strong>Stop condition:</strong> ${escapeHtml(current.failureCondition)}</p>` : '';
    return `${renderProductHeader()}${renderSubnav('Back to proposed fix', 'cancel-fix-gate')}<section class="security-reference-fix security-fix-gate"><span class="security-fix-kind">Final approval</span><h1 tabindex="-1">Approve this security step</h1><p>Orbit runs each security fix as its own approved step, one at a time. There is no approve all for security changes.</p><section class="security-change-card"><header><strong><span class="material-symbols-rounded" aria-hidden="true">verified_user</span>Scoped fix</strong><code>${escapeHtml(scopedFile)}</code></header><div class="security-technical-body"><p><strong>Effort:</strong> ${escapeHtml(effort)}</p>${failureCondition}${preview}</div></section><div class="security-reference-actions"><button type="button" class="security-action" data-security-action="confirm-approve-fix" data-orbit-native-action="prepared-approval" data-orbit-native-kind="security-fix" data-orbit-native-id="${escapeHtml(current.id)}" data-orbit-native-preview-hash="${escapeHtml(current.previewHash)}"><span class="material-symbols-rounded" aria-hidden="true">play_arrow</span>Approve &amp; run this step</button>${actionButton('Cancel', 'cancel-fix-gate', { kind: 'quiet' })}</div></section>`;
  }
  const reviewEvidence = current.reviewEvidence || current.review_evidence || {};
  const orbitAction = current.description || (current.type === 'cve' ? 'Prepare the approved dependency update and run its focused checks.' : 'Prepare the file-bounded change and run focused checks.');
  const reviewContext = `<section class="security-review-context security-role-card"><p data-security-step-type="${escapeHtml(current.type || 'code')}"><strong><span class="material-symbols-rounded" aria-hidden="true">smart_toy</span>Orbit does:</strong> ${escapeHtml(orbitAction)}</p><p data-security-step-type="user-action" data-security-owner="only-you"><strong><span class="material-symbols-rounded" aria-hidden="true">person</span>You do:</strong> ${escapeHtml(userAction)}</p>${reviewEvidence.impact ? `<small><strong>Why:</strong> ${escapeHtml(reviewEvidence.impact)}</small>` : ''}</section>`;
  const failureNote = queueMissing
    ? `<div class="security-warning" role="alert"><strong>Queue task unavailable.</strong><span>${escapeHtml(current.error || 'The approved queue task is no longer available. Create a fresh preview before approving again.')}</span></div>`
    : current.error && ['failed', 'approval_failed', 'verification_failed', 'verification_needed'].includes(status)
      ? `<div class="security-warning" role="alert"><strong>${escapeHtml(status === 'approval_failed' ? 'Approval needs another look.' : 'Verification needs another look.')}</strong><span>${escapeHtml(current.error)}</span></div>` : '';
  const verificationNote = verificationRetry ? '<div class="security-warning" role="note"><strong>Verification did not confirm the fix.</strong><span>Run a fresh verification scan to check the current source again.</span></div>' : status === 'regressed' ? '<div class="security-warning" role="note"><strong>The finding returned.</strong><span>Create a fresh preview for the current source before approving another scoped change.</span></div>' : '';
  const actionMarkup = queueMissing ? actionButton('Create new preview', 'fix-preview', { kind: 'quiet' }) : rotationNeeded ? actionButton('I’ve rotated or revoked it', 'rotation') : queued ? actionButton('Refresh status', 'refresh-fix') : canApprove ? '<button type="button" class="security-action" data-security-action="approve-fix"><span class="material-symbols-rounded" aria-hidden="true">check</span>Approve this change</button>' : '';
  const verifyMarkup = ['shipped', 'verification_failed', 'verification_needed'].includes(status) ? actionButton(verificationRetry ? 'Verify again' : 'Verify with a fresh scan', 'verify') : '';
  const refreshOrPreview = ['regressed'].includes(status) ? actionButton('Create new preview', 'fix-preview', { kind: 'quiet' }) : '';
  const confirmed = isConfirmedFix(current);
  const confirmedPayoff = confirmed ? `<div class="security-confirmed-payoff" role="status"><div class="security-confirmed-icon" aria-hidden="true">✓</div><div class="security-state-flip"><span>Your fix</span><b aria-hidden="true">→</b><strong>Confirmed fixed</strong></div>${helpPopover('verified versus marked', 'Confirmed fixed means a fresh verification scan matched the expected result.')}</div>` : '';
  const backLabel = state.returnView === 'plan' ? 'Back to fix plan' : 'Back to finding';
  return `${renderProductHeader()}${renderSubnav(backLabel, 'back-finding')}<section class="security-reference-fix${confirmed ? ' security-reference-fix--confirmed' : ''}"><button type="button" class="security-inline-back" data-security-action="back-finding"><span class="material-symbols-rounded" aria-hidden="true">arrow_back</span>Back to the finding</button><div class="security-detail-top"><span class="security-fix-kind">${escapeHtml(fixLabel)}</span><span class="security-state" data-security-fix-stage${queued ? ' role="status"' : ''}>${escapeHtml(fixStageLabel(current.status || 'preview', { confirmed }))}</span></div>${confirmedPayoff}<h1 tabindex="-1">${escapeHtml(confirmed ? 'Confirmed fixed' : current.title || 'Proposed security fix')}</h1><p>${escapeHtml(current.description || 'Review the exact scoped change before Orbit runs it.')}</p>${failureNote}${verificationNote}${preview}${reviewContext}${stepsMarkup}${rotationNeeded || current.requiresRotation ? '<div class="security-rotation-warning"><span class="material-symbols-rounded" aria-hidden="true">priority_high</span><div><strong>This change alone does not make you safe.</strong><span>Change or revoke the credential with its provider, update the secret store with the replacement, and confirm the old value no longer works.</span></div></div>' : ''}<div class="security-reference-actions">${actionMarkup}${verifyMarkup}${refreshOrPreview}${actionButton('Not now', 'back-finding', { kind: 'quiet' })}</div></section>`;
}

function renderCampaignStepDetail(step, plan) {
  const current = state.campaignStep;
  const stepNumber = step.n;
  if (!current || String(current.planId) !== String(plan?.id) || Number(current.stepNumber) !== Number(stepNumber)) {
    return `<button type="button" class="security-action security-action--quiet" data-security-action="campaign-step" data-security-plan-id="${escapeHtml(plan?.id || '')}" data-security-step-number="${escapeHtml(stepNumber)}">Open step review</button>`;
  }
  if (current.loading) return '<p class="security-muted" role="status">Loading this step…</p>';
  if (current.error) return `<p class="security-muted" role="alert">${escapeHtml(current.error.message || current.error)} <button type="button" class="security-text-button" data-security-action="campaign-step" data-security-plan-id="${escapeHtml(plan?.id || '')}" data-security-step-number="${escapeHtml(stepNumber)}">Try again</button></p>`;
  const payload = current.data || {};
  const liveStep = payload.step || step;
  const fix = payload.fix || null;
  const stepStatus = String(liveStep.status || fix?.status || 'pending').toLowerCase();
  const rotation = liveStep.kind === 'rotation' || liveStep.userAction === 'confirm-rotation';
  const dependencyBlocked = isCampaignStepBlocked(plan, liveStep);
  const active = ['approved', 'approving', 'queued', 'running', 'shipping', 'shipped', 'verifying'].includes(stepStatus);
  const terminalVerify = ['verification_failed', 'verification_needed'].includes(stepStatus);
  const preview = fix?.preview;
  const previewMarkup = preview && typeof preview === 'object' ? `<div class="security-preview-panes"><div><span class="security-eyebrow">Current masked source</span><pre class="security-diff">${escapeHtml(preview.before || '')}</pre></div>${preview.after != null ? `<div><span class="security-eyebrow">Proposed change</span>${preview.after === '' ? '<p class="security-muted">Remove this statement.</p>' : `<pre class="security-diff">${escapeHtml(preview.after)}</pre>`}</div>` : ''}</div>` : '';
  const action = rotation ? dependencyBlocked ? '<p class="security-muted" role="status">Waiting for the preceding code step to be verified before rotation can be confirmed.</p>' : stepStatus === 'verifying' ? '<p class="security-muted" role="status">Rotation recorded; the server is verifying this finding.</p>' : `<button type="button" class="security-action" data-security-action="campaign-rotation" data-security-plan-id="${escapeHtml(plan?.id || '')}" data-security-step-number="${escapeHtml(stepNumber)}">Confirm rotation</button>` : fix && ['preview', 'approval_failed', 'approving'].includes(String(fix.status || '').toLowerCase()) ? `<button type="button" class="security-action" data-security-action="campaign-approve" data-orbit-native-action="prepared-approval" data-orbit-native-kind="security-step" data-orbit-native-plan-id="${escapeHtml(plan?.id || '')}" data-orbit-native-step-id="${escapeHtml(stepNumber)}" data-orbit-native-preview-hash="${escapeHtml(fix.previewHash || '')}" data-security-plan-id="${escapeHtml(plan?.id || '')}" data-security-step-number="${escapeHtml(stepNumber)}" data-security-preview-hash="${escapeHtml(fix.previewHash || '')}">Approve this step</button>` : active ? `<p class="security-muted" role="status">${escapeHtml(statusLabel(stepStatus))}. The server owns progress.</p>${stepStatus === 'shipped' ? `<button type="button" class="security-action security-action--quiet" data-security-action="campaign-verify" data-security-plan-id="${escapeHtml(plan?.id || '')}" data-security-step-number="${escapeHtml(stepNumber)}">Verify this step</button>` : ''}` : terminalVerify ? `<p class="security-warning" role="note">Verification needs another look.</p><button type="button" class="security-action security-action--quiet" data-security-action="campaign-verify" data-security-plan-id="${escapeHtml(plan?.id || '')}" data-security-step-number="${escapeHtml(stepNumber)}">Verify again</button>` : !fix ? `<button type="button" class="security-action" data-security-action="campaign-preview" data-security-plan-id="${escapeHtml(plan?.id || '')}" data-security-step-number="${escapeHtml(stepNumber)}">Prepare preview</button>` : '<p class="security-muted">This step is waiting for its next explicit action.</p>';
  const reviewEvidence = fix?.reviewEvidence?.impact ? `<details class="security-review-context"><summary>Why this step was proposed</summary><p>${escapeHtml(fix.reviewEvidence.impact)}</p></details>` : '';
  return `<div class="security-campaign-step-review"><p><strong>${escapeHtml(liveStep.who || step.who || 'Orbit')}</strong>${liveStep.kind ? ` · ${escapeHtml(statusLabel(liveStep.kind))}` : ''}${liveStep.note ? ` · ${escapeHtml(liveStep.note)}` : ''}</p>${reviewEvidence}${previewMarkup}${action}</div>`;
}

function renderPlan(plan) {
  const phases = Array.isArray(plan?.phases) ? plan.phases : [];
  const steps = phases.length ? phases.flatMap((phase) => phase.steps || []) : (Array.isArray(plan?.steps) ? plan.steps : []);
  const status = String(plan?.status || 'draft').toLowerCase();
  const campaignAction = status === 'campaign' ? actionButton('Pause plan', 'pause-plan', { kind: 'quiet' }) : ['completed', 'confirmed'].includes(status) ? '' : actionButton(status === 'paused' ? 'Resume plan' : 'Start plan', 'start-plan');
  const done = steps.filter((step) => ['confirmed', 'verified-resolved'].includes(String(step.status || '').toLowerCase())).length;
  const campaign = status === 'campaign';
  const campaignProgress = campaign ? `<div class="security-campaign-progress"><strong>${done} of ${steps.length} done ${helpPopover('campaign progress', 'Each step is approved and verified separately; this count follows the server state.')}</strong><div class="security-progress" role="progressbar" aria-label="Fix plan progress" aria-valuenow="${steps.length ? Math.round(done / steps.length * 100) : 0}" aria-valuemin="0" aria-valuemax="100"><span style="width:${steps.length ? Math.round(done / steps.length * 100) : 0}%"></span></div></div>` : '';
  const activeStatuses = ACTIVE_FIX_STATUSES;
  const renderStep = (step, index) => {
    const findingId = step.findingId || step.finding_id || step.findings?.[0];
    const fixId = step.fixId || step.fix_id;
    const stepStatus = String(step.status || 'draft').toLowerCase();
    const confirmed = ['confirmed', 'verified-resolved'].includes(stepStatus);
    const rotation = stepStatus === 'rotation_needed';
    const activeStep = activeStatuses.includes(stepStatus);
    const aka = state.showTerms && confirmed ? ' · aka verified-resolved' : '';
    const stepLabel = fixStageLabel(step.status, { confirmed });
    const statusNote = activeStep ? '<small class="security-plan-step-live" role="status">The server is updating this step; no completion is assumed here.</small>' : '';
    const action = confirmed ? '' : rotation ? (findingId ? `<button type="button" class="security-text-button" data-security-action="campaign-step" data-security-plan-id="${escapeHtml(plan?.id || '')}" data-security-step-number="${escapeHtml(step.n || index + 1)}">Review rotation step</button>` : '') : `<button type="button" class="security-text-button" data-security-action="campaign-step" data-security-plan-id="${escapeHtml(plan?.id || '')}" data-security-step-number="${escapeHtml(step.n || index + 1)}">Review step</button>`;
    const inline = confirmed ? '' : `<details class="security-plan-step-detail"${state.campaignStep && String(state.campaignStep.planId) === String(plan?.id) && Number(state.campaignStep.stepNumber) === Number(step.n || index + 1) ? ' open' : ''}><summary>Step review</summary><div>${renderCampaignStepDetail(step, plan)}</div></details>`;
    const stepKind = step.kind || step.type || 'security change';
    const tags = `<span class="security-plan-tags"><span><span class="material-symbols-rounded" aria-hidden="true">smart_toy</span>Orbit</span><span><span class="material-symbols-rounded" aria-hidden="true">${stepKind === 'rotation' ? 'key' : stepKind === 'dependency' ? 'deployed_code' : 'vpn_key'}</span>${escapeHtml(statusLabel(stepKind))}</span><span><span class="material-symbols-rounded" aria-hidden="true">warning</span>Careful</span></span>`;
    return `<div><span>${escapeHtml(step.n || index + 1)}</span><div><strong>${escapeHtml(step.title || step.findingTitle || 'Finding')}</strong>${tags}<small>${escapeHtml(stepLabel)}${escapeHtml(aka)}${step.note ? ` · ${escapeHtml(step.note)}` : ''}${step.dwellMs != null ? ` · ${escapeHtml(formatDwell(step.dwellMs))}${state.showTerms ? ' · aka dwell' : ''}` : ''}</small>${statusNote}${inline}</div>${action}</div>`;
  };
  const phaseMarkup = phases.map((phase) => `<section class="security-plan-phase"><h2>${escapeHtml(phase.label || 'Phase')}</h2><p>${escapeHtml(phase.why || '')}</p><div class="security-plan-steps">${(phase.steps || []).map(renderStep).join('') || '<p class="security-muted">No steps in this phase.</p>'}</div></section>`).join('');
  const stepMarkup = phases.length ? phaseMarkup : `<div class="security-plan-steps">${steps.map(renderStep).join('') || '<p class="security-muted">No plan steps returned.</p>'}</div>`;
  const estimate = `${steps.length || 'No'} step${steps.length === 1 ? '' : 's'} · roughly ${Math.max(1, Math.ceil(steps.length / 4))} session${steps.length > 4 ? 's' : ''}`;
  const back = state.returnView === 'results' ? { label: 'Back to results', action: 'back-results' } : state.returnView === 'manage' ? { label: 'Back to past audits', action: 'manage' } : { label: 'Back to Security', action: 'dashboard' };
  return `${renderProductHeader()}${renderSubnav(back.label, back.action)}<section class="security-reference-plan"><header><div><h1 tabindex="-1">Your fix plan</h1><small>${escapeHtml(estimate)}</small></div><button type="button" class="security-action security-action--quiet" data-security-action="export-plan"><span class="material-symbols-rounded" aria-hidden="true">download</span>Export report</button></header><div class="security-plan-intro">${escapeHtml(plan?.description || plan?.summary || 'Orbit grouped your findings into a plan of attack. Secrets come first, then shared fixes, then the careful changes. You review every step before anything runs.')}</div>${campaignProgress}<div class="security-plan-open">${stepMarkup}</div>${campaign && done === steps.length && steps.length ? '<div class="security-success-banner"><strong>All steps done.</strong><span>Trends now includes these resolved findings.</span></div>' : ''}${campaign ? `<div class="security-reference-actions">${campaignAction || actionButton('Work it here', 'start-plan')}${actionButton('Export report instead', 'export-plan', { kind: 'quiet' })}</div>` : ''}</section>`;
}

function repeatInsightSummary(repeat) {
  const count = Number(repeat.projectCount || repeat.projects?.length || 0);
  if (repeat.ruleId === 'dependency.login-token') return `The same old login-token library with a known flaw is in ${count} projects — fixing it once helps all ${count === 3 ? 'three' : count}.`;
  if (repeat.ruleId === 'auth.internal-admin') return `${count === 2 ? 'Two' : count} projects have the same gap: an internal admin page that trusts the network instead of checking who you are.`;
  const label = String(repeat.ruleId || repeat.type || 'security pattern').replace(/[._-]+/g, ' ');
  return `The same ${label} appears in ${count} projects — fixing the shared cause can help them all.`;
}

function renderRepeatInsights(repeats) {
  if (!repeats.length) return '';
  return `<div class="security-repeat-insights">${repeats.map((repeat) => `<article class="security-repeat-card"><span class="material-symbols-rounded" aria-hidden="true">content_copy</span><div><p>${escapeHtml(repeatInsightSummary(repeat))}<span class="security-aka-badge">appears in multiple projects</span></p><div class="security-repeat-projects">${(repeat.projects || []).map((project) => `<span>${escapeHtml(project)}</span>`).join('')}</div></div></article>`).join('')}</div>`;
}

function renderTrends() {
  const trends = state.trends || {};
  const series = Array.isArray(trends.series) ? trends.series : [];
  const repeats = Array.isArray(trends.repeats) ? trends.repeats : [];
  const latest = series[0];
  const latestPoints = latest?.points || [];
  const latestMetrics = latest?.metrics || {};
  const unresolved = Number(latestMetrics.unresolved);
  const lead = latest ? (Number.isFinite(unresolved) ? `${unresolved} unresolved finding${unresolved === 1 ? '' : 's'} in this baseline` : 'This baseline is recorded over time.') : 'Run an audit to start this history.';
  const pointList = latest ? `<div class="security-trend-list">${latestPoints.map((point) => `<div><strong>${escapeHtml(point.label || point.date || formatDate(point.at || point.createdAt || point.created_at || point.run_at))}</strong><span>${Number(point.unresolved ?? point.open ?? point.count ?? point.open_count ?? 0)} unresolved</span><small>${escapeHtml(point.seam || point.reason || '')}</small></div>`).join('') || '<p class="security-muted">No points recorded yet.</p>'}</div>` : '';
  const chart = latest ? trendChartMarkup([], { segments: series.map((item) => item.points || []), seams: series.slice(1).map((item) => (item.seams || [])[0] || {}), label: 'Unresolved findings over time; dashed markers show scope changes' }) : '';
  const otherSeries = series.slice(1).map((item) => `<p class="security-trend-other">A separate baseline is recorded for ${escapeHtml((item.scope?.projectIds || []).join(', ') || 'another scope')} (${escapeHtml(item.baselineId || 'series')}); it is not combined with the chart above.</p>`).join('');
  const seams = latest ? (latest.seams || []).map((seam) => `<p class="security-trend-seam">Scope changed ${escapeHtml(seam.policy || 'between baselines')}: ${escapeHtml(seam.reason || 'a new comparison series began')} · ${escapeHtml(formatDate(seam.created_at || seam.createdAt))} ${helpPopover('comparability seam', 'A scope change starts a separate series, so the two baselines should not be read as one continuous trend.')}</p>`).join('') : '';
  const metrics = latest ? `<small>${Number.isFinite(unresolved) ? `${unresolved} unresolved` : 'Unresolved count unavailable'}${latestMetrics.medianDwellMs == null ? '' : ` · median open ${escapeHtml(formatDwell(latestMetrics.medianDwellMs))}${state.showTerms ? ' · aka dwell' : ''}`}${latestMetrics.regressions ? ` · ${Number(latestMetrics.regressions)} regressions` : ''}</small>` : '';
  const projects = (state.data?.projects || []).map((project) => { const finding = (state.data?.findings || []).find((item) => item.project === project.slug && !item.triage && item.state !== 'verified-resolved'); return `<div class="security-trend-project"><span class="security-project-dot ${finding ? `security-project-dot--${escapeHtml(finding.severity)}` : 'security-project-dot--quiet'}"></span><strong>${escapeHtml(project.name || project.slug)}</strong><span>${escapeHtml(finding ? finding.title : 'Nothing urgent or important open.')}</span><span class="material-symbols-rounded" aria-hidden="true">chevron_right</span></div>`; }).join('');
  return `${renderProductHeader()}${renderSubnav('Home')}<section class="security-reference-trends"><h1 tabindex="-1">Trends</h1><p>The Monday-morning glance — where things stand across your projects, and which way they’re heading.</p><section class="security-trend-portfolio"><h2><span class="security-project-dot security-project-dot--urgent"></span>${escapeHtml(dashboardLead(state.data || normalizeDashboard({})))}</h2><div class="security-trend-projects">${projects || '<p class="security-muted">Run an audit to see project history.</p>'}</div>${renderRepeatInsights(repeats)}</section><section class="security-trends-card"><span class="security-eyebrow">Over time</span><h2>Are we improving?</h2><p>${escapeHtml(trends.message || lead)}</p>${latest ? `<div class="security-section-heading"><div><span class="security-eyebrow">Baseline ${escapeHtml(latest.baselineId || 'series')}${state.showTerms ? ' · aka baseline' : ''}</span><strong>${escapeHtml((latest.scope?.projectIds || []).join(', ') || 'Recorded scope')}</strong></div>${metrics}</div>${chart || '<p class="security-muted">Two completed points are needed before a trend line is shown.</p>'}${pointList}${seams}${otherSeries}` : '<p class="security-muted">Run an audit to start this history.</p>'}</section></section>`;
}

function renderExport() {
  return `${renderHeader('Export fix plan')}<section class="security-card security-export-card"><span class="security-eyebrow">Portable report</span><h2>Fix plan Markdown</h2><p>This report contains the findings, coverage gaps, scoped steps, and rotation notes recorded by Orbit.</p><pre class="security-diff security-export-preview">${escapeHtml(state.exportText || 'Loading report…')}</pre><div class="security-card-actions">${actionButton('Copy Markdown', 'copy-export')}${actionButton('Download .md', 'download-export')}${actionButton('Back to fix plan', 'back-plan', { kind: 'quiet' })}</div></section>`;
}

export function renderScanningTools(tools = [], confirmation = null) {
  const descriptions = { semgrep: 'Checks your code for risky patterns.', 'pip-audit': 'Checks pinned Python packages for known vulnerabilities.' };
  const labels = { semgrep: 'Semgrep', 'pip-audit': 'pip-audit' };
  const rows = tools.map((tool) => {
    const name = labels[tool.tool] || tool.tool; const description = descriptions[tool.tool] || 'Adds a deterministic Security check.'; let copy; let actions = '';
    if (tool.uiState === 'installed') { copy = `${name} — Installed · ${description} Version ${tool.version}.`; if (tool.managed) actions = `<button type="button" class="security-action security-action--quiet" data-security-action="prepare-tool-remove" data-security-tool="${escapeHtml(tool.tool)}">Remove</button>`; }
    else if (tool.uiState === 'update-available') { copy = `${name} — Update available · ${description} This Orbit version pins ${tool.pinnedVersion}.`; actions = `<button type="button" class="security-action" data-security-action="prepare-tool-update" data-security-tool="${escapeHtml(tool.tool)}">Update</button>`; }
    else if (tool.status === 'python-missing') { copy = `${name} needs Python · Orbit won't install Python automatically. Install a supported version, then try again.`; actions = `<button type="button" class="security-action" data-security-action="prepare-tool-install" data-security-tool="${escapeHtml(tool.tool)}">Try again</button>`; }
    else if (tool.uiState === 'failed') { copy = `${name} couldn't be installed · Your existing Security setup was not changed.`; actions = `<details class="security-tool-error"><summary>View details</summary><p>${escapeHtml(tool.reason || 'Installation failed.')}</p></details><button type="button" class="security-action" data-security-action="prepare-tool-install" data-security-tool="${escapeHtml(tool.tool)}">Try again</button>`; }
    else { copy = `${name} — Not installed · ${description}`; actions = `<button type="button" class="security-action" data-security-action="prepare-tool-install" data-security-tool="${escapeHtml(tool.tool)}">Install</button>`; }
    return `<article class="security-tool-row"><div><strong>${escapeHtml(copy)}</strong></div><div class="security-tool-actions">${actions}</div></article>`;
  }).join('');
  const unavailable = tools.filter(tool => tool.status !== 'ready').length;
  const readiness = unavailable ? `<p class="security-tools-readiness"><strong>${unavailable} check${unavailable === 1 ? '' : 's'} unavailable</strong> · Code-pattern scanning and Python dependency auditing won't run because their tools aren't installed.</p>` : '<p class="security-tools-readiness"><strong>All scanning tools are ready.</strong></p>';
  let confirm = '';
  if (confirmation) {
    const tool = tools.find(item => item.tool === confirmation.tool);
    if (tool) { const action = confirmation.action; const removing = action === 'remove'; const packages = (tool.packages || []).map(item => `<li><code>${escapeHtml(item.name)}==${escapeHtml(item.version)}</code></li>`).join(''); confirm = `<section class="security-tool-confirm" role="dialog" aria-modal="true"><h3>${removing ? 'Remove' : action === 'update' ? 'Update' : 'Install'} ${escapeHtml(labels[tool.tool] || tool.tool)}?</h3>${removing ? `<p>Orbit will remove only its managed ${escapeHtml(tool.version || tool.pinnedVersion)} directory after active scans finish.</p>` : `<p>Orbit will create a private Python environment for these exact locked packages. ${escapeHtml(tool.downloadSizeCopy || 'Size unavailable until package metadata is checked')}</p><details><summary>Packages and versions (${(tool.packages || []).length})</summary><ul>${packages}</ul></details>`}<div class="security-card-actions"><button type="button" class="security-action" data-security-action="confirm-tool-${escapeHtml(action)}" data-security-tool="${escapeHtml(tool.tool)}">${removing ? 'Remove' : action === 'update' ? 'Update' : 'Install'}</button><button type="button" class="security-action security-action--quiet" data-security-action="cancel-tool-action">Cancel</button></div></section>`; }
  }
  return `<section class="security-scanning-tools"><span class="security-eyebrow">Security settings</span><h2>Scanning tools</h2>${readiness}${rows || '<p class="security-muted">Scanning tool status is unavailable.</p>'}${confirm}</section>`;
}

function renderManage() {
  const schedules = state.data?.schedules || [];
  const setAside = (state.data?.findings || []).filter((finding) => finding.triage);
  const plans = state.data?.plans || [];
  const projectNames = new Map((state.data?.projects || []).map((project) => [project.slug, project.name || project.slug]));
  const scheduleScope = (schedule) => schedule.scope?.projectIds || schedule.projects || [];
  const setAsideMarkup = setAside.map((finding) => `<div><div><strong>${escapeHtml(finding.title)}</strong><small>${escapeHtml(finding.project)} · ${escapeHtml(statusLabel(finding.triage.kind))}${finding.triage.reason ? ` · ${escapeHtml(finding.triage.reason)}` : ''}</small><small class="security-set-aside-meta">${escapeHtml(triageMeta(finding.triage))}</small>${patternSuppressionMeta(finding) ? `<small class="security-set-aside-meta">${escapeHtml(patternSuppressionMeta(finding))}</small>` : ''}</div><div class="security-set-aside-actions">${patternSuppressionAction(finding)}<button type="button" class="security-toggle" data-security-action="restore-finding" data-security-id="${escapeHtml(finding.id)}">Put back</button></div></div>`).join('') || '<p class="security-muted">Nothing is set aside.</p>';
  const runRows = state.data?.runs || [];
  const latestRunAt = Math.max(0, ...runRows.map((run) => new Date(run.finishedAt || run.createdAt).getTime()).filter(Number.isFinite));
  const relativeNow = Date.now() < latestRunAt ? latestRunAt + (3 * 60 * 60 * 1000) : Date.now();
  const runs = runRows.map((run) => { const at = run.finishedAt || run.createdAt; return `<button type="button" class="security-audit-row" data-security-action="recent-run" data-security-id="${escapeHtml(run.id)}"><span class="security-project-dot ${runStatusDotClass(run)}"></span><span class="security-audit-copy"><span class="security-audit-when"><strong>${escapeHtml(formatRelativeDate(at, relativeNow))}</strong><small>${escapeHtml(formatShortDate(at))}</small></span><span class="security-audit-summary">${escapeHtml(auditRunSummary(run))}</span></span><span class="material-symbols-rounded" aria-hidden="true">chevron_right</span></button>`; }).join('') || '<p class="security-muted">No completed audits yet.</p>';
  const planMarkup = plans.map((plan) => `<div><div><strong>${escapeHtml(plan.title || `Plan ${plan.id}`)}</strong><small>${escapeHtml(statusLabel(plan.status || 'draft'))} · ${escapeHtml(formatDate(plan.createdAt || plan.created_at))}</small></div><button type="button" class="security-text-button" data-security-action="open-plan" data-security-id="${escapeHtml(plan.id)}">Open plan</button></div>`).join('') || '<p class="security-muted">No saved fix plans yet.</p>';
  const scheduleMarkup = schedules.map((schedule) => { const scope = scheduleScope(schedule); return `<div><div><strong>${escapeHtml(schedule.name || scope.map((slug) => projectNames.get(slug) || slug).join(', ') || 'Security schedule')}</strong><small>${escapeHtml(schedule.scope?.profile || schedule.profile || 'standard')} · ${schedule.enabled ? 'Enabled' : 'Paused'}</small></div><button type="button" class="security-toggle" data-security-action="toggle-schedule" data-security-id="${escapeHtml(schedule.id)}" aria-pressed="${schedule.enabled ? 'true' : 'false'}">${schedule.enabled ? 'Pause' : 'Enable'}</button></div>`; }).join('') || '<p class="security-muted">No schedules yet.</p>';
  const schedule = schedules[0];
  const costPolicyForms = (state.data?.projects || []).map((project) => {
    const settings = state.data?.costAutomation?.settings?.[project.slug] || {};
    const current = settings.automationPolicy || 'automatic'; const thresholds = settings.thresholds || {};
    return `<form class="security-preferences" data-security-form="cost-policy" data-security-project="${escapeHtml(project.slug)}"><label><strong>${escapeHtml(project.name || project.slug)}</strong><select name="automationPolicy"><option value="automatic"${current === 'automatic' ? ' selected' : ''}>Automatic workflows allowed</option><option value="manual-only"${current === 'manual-only' ? ' selected' : ''}>Manual-only workflows</option></select></label><div class="security-cost-thresholds"><label>Important schedule runs / 24h<input type="number" min="1" step="1" name="scheduleImportant" value="${escapeHtml(thresholds.scheduleImportant ?? 24)}"></label><label>Urgent schedule runs / 24h<input type="number" min="2" step="1" name="scheduleUrgent" value="${escapeHtml(thresholds.scheduleUrgent ?? 144)}"></label><label>Matrix jobs / trigger<input type="number" min="1" step="1" name="matrixFanout" value="${escapeHtml(thresholds.matrixFanout ?? 20)}"></label><label>Database poll minutes<input type="number" min="1" step="1" name="databasePollMinutes" value="${escapeHtml((thresholds.databasePollMs ?? 300000) / 60000)}"></label></div><p>Defaults are 24 important runs, 144 urgent runs, 20 matrix jobs, and 5-minute database polling.</p><button type="submit" class="security-action security-action--quiet">Save cost policy</button></form>`;
  }).join('');
  const costWatchForms = (state.data?.projects || []).map((project) => {
    const settings = state.data?.costWatch?.settings?.[project.slug] || {};
    const providers = settings.providers || {};
    const labels = settings.credentialLabels || {};
    const neonResult = (state.data?.costWatch?.results || []).find(item => item.project === project.slug && item.provider === 'neon');
    const endpointPolicies = settings.neonEndpointPolicies || {};
    const endpoints = (neonResult?.resources || []).map(endpoint => {
      const value = Object.hasOwn(endpointPolicies, endpoint.endpointId) ? endpointPolicies[endpoint.endpointId] : endpoint.shouldAutoSuspend;
      return `<label>${escapeHtml(endpoint.branchName)} · ${escapeHtml(endpoint.endpointId)}<select data-security-neon-endpoint="${escapeHtml(endpoint.endpointId)}"><option value="default"${value == null ? ' selected' : ''}>No expectation</option><option value="required"${value === true ? ' selected' : ''}>Should auto-suspend</option><option value="not-required"${value === false ? ' selected' : ''}>May stay active</option></select></label>`;
    }).join('');
    const providerRow = (provider, title) => `<label><input type="checkbox" name="watch-${provider}"${providers[provider]?.enabled ? ' checked' : ''}> <strong>${escapeHtml(title)}</strong><small>${escapeHtml(labels[provider] || '')}</small></label>`;
    return `<form class="security-preferences" data-security-form="cost-watch" data-security-project="${escapeHtml(project.slug)}"><strong>${escapeHtml(project.name || project.slug)}</strong>${providerRow('vercel','Watch Vercel deployments')}${providerRow('neon','Watch Neon endpoints')}${providerRow('github','Watch GitHub Actions')}${endpoints ? `<div class="security-cost-thresholds">${endpoints}</div>` : ''}<p>Off by default. Enabled providers are checked daily; credentials are read only and never displayed.</p><div class="security-card-actions"><button type="submit" class="security-action security-action--quiet">Save live watch</button><button type="button" class="security-action security-action--quiet" data-security-action="check-cost-watch" data-security-project="${escapeHtml(project.slug)}">Check now</button></div></form>`;
  }).join('');
  const scheduleCard = `${renderScanningTools(state.data?.readiness?.tools || [], state.confirmTool)}<section class="security-schedule-card"><span class="material-symbols-rounded" aria-hidden="true">event_repeat</span><div><strong>Check automatically every week</strong><small>${schedule ? (schedule.enabled ? 'On — Orbit checks the selected projects every week.' : 'Off — audits only run when you click.') : 'Off — audits only run when you click.'}</small></div>${schedule ? `<button type="button" class="security-toggle" data-security-action="toggle-schedule" data-security-id="${escapeHtml(schedule.id)}" aria-label="${schedule.enabled ? 'Pause weekly security audits' : 'Enable weekly security audits'}" aria-pressed="${schedule.enabled ? 'true' : 'false'}"><span></span></button>` : '<button type="button" class="security-toggle" data-security-action="create-schedule" aria-label="Enable weekly security audits" aria-pressed="false"><span></span></button>'}</section>`;
  return `${renderProductHeader()}${renderSubnav('Home')}<section class="security-reference-manage"><header><div><h1 tabindex="-1">Your audits</h1><p>Each audit is compared to the one before, so you can see what changed.</p></div>${actionButton('Run another audit', 'new-run', { icon: 'play_arrow' })}</header><div class="security-manage-links"><button type="button" data-security-action="trends"><span class="material-symbols-rounded" aria-hidden="true">insights</span><span><strong>Trends</strong><small>Where things stand across your projects, and whether they’re getting better over time.</small></span><span class="material-symbols-rounded" aria-hidden="true">arrow_forward</span></button><button type="button" data-security-action="set-aside"><span class="material-symbols-rounded" aria-hidden="true">inventory_2</span><span><strong>Set aside · ${setAside.length}</strong><small>What you’ve dismissed, accepted, or deferred — and when deferrals come back.</small></span><span class="material-symbols-rounded" aria-hidden="true">arrow_forward</span></button></div><section class="security-audit-feed">${runs}</section>${scheduleCard}<details class="security-manage-detail"><summary><span class="material-symbols-rounded" aria-hidden="true">receipt_long</span>Detailed audit log<span class="security-manage-detail-spacer"></span><span class="material-symbols-rounded" aria-hidden="true">expand_more</span></summary><div><section><span class="security-eyebrow">Set aside</span><div class="security-set-aside-list">${setAsideMarkup}</div></section><section><span class="security-eyebrow">Fix plans</span><div class="security-plan-list">${planMarkup}</div></section><section><span class="security-eyebrow">Schedules</span><div class="security-schedule-list">${scheduleMarkup}</div>${actionButton('Create schedule', 'create-schedule')}</section><section><span class="security-eyebrow">Cost and automation policy</span>${costPolicyForms}</section><section><span class="security-eyebrow">Live cost activity</span>${costWatchForms}</section><form class="security-preferences" data-security-form="preferences"><label><input type="checkbox" name="haltOnSecretIntroduction"${state.data?.preferences?.haltOnSecretIntroduction ? ' checked' : ''}> <strong>Pause affected queues when a new saved secret is found</strong></label><label><input type="checkbox" name="haltOnCostAutomationIntroduction"${state.data?.preferences?.haltOnCostAutomationIntroduction ? ' checked' : ''}> <strong>Pause affected queues when committed automation introduces or worsens a cost finding</strong></label><p>Only newly committed introductions and worsenings trigger these options. Existing findings from a full scan never pause a queue.</p><button type="submit" class="security-action security-action--quiet">Save preferences</button></form><form class="security-preferences" data-security-form="terms"><label><input type="checkbox" name="showSecurityTerms"${state.showTerms ? ' checked' : ''}> <strong>Show security terms</strong></label><p>Show brief explanations alongside plain language.</p><button type="submit" class="security-action security-action--quiet">Save display preference</button></form></div></details></section>`;
}

function renderSetAside() {
  const items = (state.data?.findings || []).filter((finding) => finding.triage);
  const itemMarkup = items.map((finding) => `<div><div><strong>${escapeHtml(finding.title)}</strong><small>${escapeHtml(finding.project)} · ${escapeHtml(statusLabel(finding.triage.kind))} · ${escapeHtml(finding.triage.reason || '')}</small><small class="security-set-aside-meta">${escapeHtml(triageMeta(finding.triage))}</small>${patternSuppressionMeta(finding) ? `<small class="security-set-aside-meta">${escapeHtml(patternSuppressionMeta(finding))}</small>` : ''}</div><div class="security-set-aside-actions">${patternSuppressionAction(finding)}<button type="button" class="security-toggle" data-security-action="restore-finding" data-security-id="${escapeHtml(finding.id)}">Put back</button></div></div>`).join('') || '<p class="security-muted">Nothing is set aside.</p>';
  return `${renderHeader('Set aside')}<section class="security-card security-aside-card"><span class="security-eyebrow">Dismissed, accepted, or deferred</span><h2>Findings to revisit</h2><p>Set aside keeps a finding in Orbit’s record. Putting it back makes it visible in the next review.</p><div class="security-set-aside-list">${itemMarkup}</div><div class="security-card-actions">${actionButton('Back to dashboard', 'dashboard', { kind: 'quiet' })}</div></section>`;
}

function renderContent() {
  if (state.loading && !state.data && !state.finding && !state.run) return '<div class="security-loading" role="status">Loading Security mode…</div>';
  if (state.view === 'connect') return renderConnect();
  if (state.view === 'new-run') return renderRunForm();
  if (state.view === 'confirm') return renderConfirm();
  if (state.view === 'clean') return renderClean(state.run, state.run?.findings || [], state.run?.coverage || []);
  if (state.view === 'running' || state.view === 'results') return renderRun(state.run, state.run?.findings || [], state.run?.coverage || []);
  if (state.view === 'finding') return state.finding ? renderFindingDetail(state.finding) : '<div class="security-loading" role="status">Loading finding…</div>';
  if (state.view === 'fix') return renderFix(state.fix);
  if (state.view === 'plan') return renderPlan(state.plan);
  if (state.view === 'trends') return renderTrends();
  if (state.view === 'checklist') return renderChecklistScreen();
  if (state.view === 'export') return renderExport();
  if (state.view === 'manage') return renderManage();
  if (state.view === 'set-aside') return renderSetAside();
  return renderDashboard();
}

function render() {
  const shell = getShell();
  if (!shell) return;
  const previousView = shell.dataset.securityView;
  shell.dataset.securityView = state.view;
  shell.innerHTML = `${renderError()}${state.loading && (state.data || state.finding || state.run) ? '<div class="security-inline-loading" role="status">Updating…</div>' : ''}${renderContent()}`;
  if (previousView && previousView !== state.view) window.setTimeout(() => { shell.querySelector('h1[tabindex="-1"]')?.focus(); shell.scrollTo?.(0, 0); shell.parentElement?.scrollTo?.(0, 0); }, 0);
}

async function loadDashboard() {
  const sequence = ++state.requestSeq;
  setState({ loading: true, error: null });
  try {
    const data = normalizeDashboard(await client.dashboard());
    if (sequence !== state.requestSeq) return;
    let dashboardTrends = data.trends || null;
    if (!dashboardTrends) {
      try { dashboardTrends = await client.trends(); } catch { dashboardTrends = null; }
    }
    if (sequence !== state.requestSeq) return;
    setState({ data, dashboardTrends, loading: false });
  } catch (error) {
    if (sequence !== state.requestSeq) return;
    setState({ loading: false, error });
  }
}

async function loadRun(id, { showResults = false } = {}) {
  try {
    const result = await client.getRun(id);
    const run = { ...(result.run || result), findings: (result.findings || []).map(normalizeFinding), coverage: result.coverage || [] };
    const terminal = !isActiveSecurityRun(run);
    const clean = isCleanSecurityRun(run, run.findings, run.coverage);
    setState({ run, loading: false, error: null, view: showResults ? (clean ? 'clean' : 'results') : (clean ? 'clean' : terminal ? 'results' : 'running') });
    if (isActiveSecurityRun(run)) scheduleRunPoll(id);
    else stopRunPoll();
  } catch (error) {
    setState({ loading: false, error });
  }
}

function scheduleRunPoll(id) {
  stopRunPoll();
  state.pollTimer = window.setTimeout(() => {
    if (!window._securityModeActive || !['running', 'results'].includes(state.view)) return;
    void loadRun(id);
  }, 1600);
}

function stopRunPoll() {
  if (state.pollTimer) window.clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

async function loadFinding(id, { returnView = null } = {}) {
  if (!id) return null;
  setState({ loading: true, error: null, view: 'finding', returnView, checklist: null, checklistChapter: 'all' });
  try {
    const result = await client.getFinding(id);
    const finding = normalizeFinding(result.finding || result);
    setState({ finding, loading: false });
    if ((finding.baselineId || finding.baseline_id) && finding.project) void loadChecklist(finding);
    return finding;
  } catch (error) { setState({ loading: false, error }); }
}

async function openFindingAction(id, next) {
  const finding = await loadFinding(id, { returnView: 'results' });
  if (!finding || state.finding?.id !== finding.id) return;
  if (next === 'fix') {
    await showFixPreview();
    return;
  }
  state.triageDraft = { findingId: finding.id, kind: 'not_problem' };
  render();
}

async function loadChecklist(finding) {
  const baselineId = finding?.baselineId || finding?.baseline_id;
  const project = finding?.project;
  if (!baselineId || !project) return;
  const findingId = finding.id;
  state.checklist = { findingId, baselineId, project, loading: true, error: null, data: null };
  render();
  try {
    const data = await client.checklist({ baselineId, project });
    if (state.finding?.id !== findingId || state.view !== 'finding') return;
    state.checklist = { findingId, baselineId, project, loading: false, error: null, data };
    render();
  } catch (error) {
    if (state.finding?.id !== findingId || state.view !== 'finding') return;
    state.checklist = { findingId, baselineId, project, loading: false, error, data: null };
    render();
  }
}

async function openChecklist(baselineId, project, { returnView = 'results', runId = null } = {}) {
  const context = { id: '__checklist__', baselineId, project, returnView, runId };
  state.checklistContext = context;
  state.checklist = { findingId: context.id, baselineId, project, loading: true, error: null, data: null };
  setState({ view: 'checklist', loading: false, error: null, checklistChapter: 'all' });
  try {
    const data = await client.checklist({ baselineId, project });
    if (state.view !== 'checklist' || state.checklistContext?.id !== context.id) return;
    state.checklist = { findingId: context.id, baselineId, project, loading: false, error: null, data };
    render();
  } catch (error) {
    if (state.view !== 'checklist' || state.checklistContext?.id !== context.id) return;
    state.checklist = { findingId: context.id, baselineId, project, loading: false, error, data: null };
    render();
  }
}

async function assessChecklist(form) {
  const status = String(form.elements.status?.value || 'unassessed');
  const evidence = String(form.elements.evidence?.value || '').trim();
  if (status !== 'unassessed' && !evidence) {
    setState({ error: new Error('Add reviewer rationale or evidence before saving this status.') });
    return;
  }
  setState({ loading: true, error: null });
  try {
    await client.assessChecklist({
      baselineId: form.dataset.securityBaselineId,
      project: form.dataset.securityProject,
      controlId: form.dataset.securityControlId,
      status,
      evidence,
      expectedVersion: form.dataset.securityExpectedVersion === '' ? undefined : Number(form.dataset.securityExpectedVersion),
    });
    if (state.finding) await loadChecklist(state.finding);
    else if (state.checklistContext) await openChecklist(state.checklistContext.baselineId, state.checklistContext.project, state.checklistContext);
    state.loading = false;
    render();
  } catch (error) { setState({ loading: false, error }); }
}

async function loadPlan(id, { returnView = null } = {}) {
  setState({ loading: true, error: null, view: 'plan', ...(returnView ? { returnView } : {}) });
  try {
    const result = await client.getPlan(id);
    const plan = result.plan || result;
    setState({ plan, loading: false });
    if (String(plan?.status || '').toLowerCase() === 'campaign') schedulePlanPoll(id);
    else stopPlanPoll();
  } catch (error) { setState({ loading: false, error }); }
}

function stopPlanPoll() {
  if (state.planPollTimer) window.clearTimeout(state.planPollTimer);
  state.planPollTimer = null;
}

function schedulePlanPoll(id) {
  stopPlanPoll();
  state.planPollTimer = window.setTimeout(() => {
    state.planPollTimer = null;
    if (!window._securityModeActive || state.view !== 'plan') return;
    void loadPlan(id, { returnView: state.returnView });
  }, 1600);
}

async function loadTrends() {
  setState({ view: 'trends', loading: true, error: null });
  try { setState({ trends: await client.trends(), loading: false }); }
  catch (error) { setState({ loading: false, error }); }
}

async function beginRun({ confirmed = false } = {}) {
  const form = state.runForm;
  if (!form.projects.length) return;
  if (!confirmed) { state.view = 'confirm'; state.error = null; render(); return; }
  setState({ loading: true, error: null });
  try {
    const result = await client.startRun({ projects: form.projects, profile: form.profile, ...(form.profile === 'full' ? {breadth:form.breadth,budget:form.budget,confirmed:true} : {}), provider: form.provider || undefined, model: form.model || undefined });
    const run = result.run || result;
    setState({ run: { ...run, findings: [], coverage: [] }, view: 'running', loading: false });
    scheduleRunPoll(run.id);
  } catch (error) { setState({ loading: false, error }); }
}

async function cancelRun() {
  if (!state.run?.id) return;
  setState({ loading: true, error: null });
  try { await client.cancelRun(state.run.id); await loadRun(state.run.id, { showResults: true }); }
  catch (error) { setState({ loading: false, error }); }
}

async function showFixPreview() {
  if (!state.finding?.id) return;
  setState({ loading: true, error: null });
  try { const result = await client.fixPreview(state.finding.id); setState({ fix: result.fix || result, fixGate: false, view: 'fix', loading: false }); }
  catch (error) { setState({ loading: false, error }); }
}

async function approveFix() {
  if (!state.fix?.id) return;
  setState({ loading: true, error: null });
  if (!state.fix.previewHash) { setState({ loading: false, error: new Error('This preview is out of date. Generate a fresh preview before approving.') }); return; }
  try {
    const result = await client.approveFix(state.fix.id, state.fix.previewHash);
    if (result.approved && result.launchUnknown) {
      setState({ fixGate: false, loading: false, error: new Error(`Approved. ${result.launchMessage}`) });
    } else setState({ fix: result.fix || result, fixGate: false, loading: false });
    scheduleFixPoll(state.fix.id);
  }
  catch (error) { setState({ loading: false, error }); }
}

function scheduleFixPoll(id) {
  if (state.fixPollTimer) window.clearTimeout(state.fixPollTimer);
  state.fixPollTimer = window.setTimeout(async () => {
    if (!window._securityModeActive || state.view !== 'fix') return;
    try {
      const result = await client.getFix(id);
      const fix = result.fix || result;
      setState({ fix, loading: false });
      if (!isTerminalFix(fix) && ['approved', 'queued', 'running', 'shipping', 'verifying'].includes(String(fix.status || '').toLowerCase())) scheduleFixPoll(id);
    } catch (error) { setState({ loading: false, error }); }
  }, 1600);
}

async function triage(kind = 'deferred') {
  if (!state.finding?.id) return;
  state.triageDraft = { findingId: state.finding.id, kind };
  render();
}

async function submitTriage(form) {
  const findingId = form.dataset.securityId;
  const kind = form.dataset.securityKind || 'not_problem';
  const reason = String(form.elements.reason?.value || '').trim();
  if (!reason) return;
  const suppressPattern = kind === 'not_problem' && form.elements.suppressPattern?.checked === true;
  try {
    state.loading = true;
    render();
    const returnAtValue = String(form.elements.returnAt?.value || '').trim();
    let returnAt;
    if (kind === 'deferred' && returnAtValue) {
      const parsed = new Date(`${returnAtValue}T09:00:00`);
      if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) throw new Error('Choose a future date for this finding to return.');
      returnAt = parsed.toISOString();
    }
    const returnView = state.returnView;
    await client.triage(findingId, { kind, reason, suppressPattern, ...(returnAt ? { returnAt } : {}) });
    state.triageDraft = null;
    await loadFinding(findingId, { returnView });
  } catch (error) {
    state.loading = false;
    state.error = error;
    render();
  }
}

async function disablePatternSuppression(findingId) {
  if (!findingId) return;
  try {
    state.loading = true;
    render();
    await client.disablePatternSuppression(findingId);
    const returnView = state.view;
    await loadDashboard();
    state.view = returnView;
    render();
  } catch (error) {
    setState({ loading: false, error });
  }
}

async function verifyFinding() {
  if (!state.finding?.id) return;
  setState({ loading: true, error: null });
  try { const result = await client.verifyFinding(state.finding.id); const run = result.run || result; setState({ run: { ...run, findings: [], coverage: [] }, view: 'running', loading: false }); scheduleRunPoll(run.id); }
  catch (error) { setState({ loading: false, error }); }
}

async function createPlan() {
  const runId = state.run?.id;
  if (!runId) return;
  setState({ loading: true, error: null, returnView: 'results' });
  try { const result = await client.createPlan(runId); setState({ plan: result.plan || result, view: 'plan', loading: false }); }
  catch (error) { setState({ loading: false, error }); }
}

async function exportPlan() {
  if (!state.plan?.id) return;
  try {
    const markdown = await client.exportPlan(state.plan.id);
    state.exportText = typeof markdown === 'string' ? markdown : markdown.markdown || '';
    setState({ view: 'export', loading: false });
  } catch (error) { setState({ error }); }
}

async function copyExport() {
  try { await navigator.clipboard.writeText(state.exportText || ''); setState({ error: null }); }
  catch (error) { setState({ error: new Error('Copy is unavailable in this Orbit window. Use Download .md instead.') }); }
}

function downloadExport() {
  const blob = new Blob([state.exportText || ''], { type: 'text/markdown' });
  const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = `orbit-security-plan-${state.plan?.id || 'report'}.md`; link.click(); URL.revokeObjectURL(url);
}

async function startPlan() {
  if (!state.plan?.id) return;
  setState({ loading: true, error: null });
  try { const result = await client.startPlan(state.plan.id); const plan = result.plan || result; setState({ plan, loading: false }); if (String(plan?.status || '').toLowerCase() === 'campaign') schedulePlanPoll(plan.id); }
  catch (error) { setState({ loading: false, error }); }
}

async function pausePlan() {
  if (!state.plan?.id) return;
  setState({ loading: true, error: null });
  try { const result = await client.pausePlan(state.plan.id); stopPlanPoll(); setState({ plan: result.plan || result, loading: false }); }
  catch (error) { setState({ loading: false, error }); }
}

async function loadCampaignStep(planId, stepNumber, request = 'get', previewHash = '') {
  if (!planId || !stepNumber) return;
  state.campaignStep = { planId, stepNumber, loading: true, error: null, data: null };
  render();
  try {
    const method = request === 'preview' ? client.previewCampaignStep : request === 'approve' ? client.approveCampaignStep : request === 'verify' ? client.verifyCampaignStep : request === 'rotation' ? client.confirmCampaignRotation : client.campaignStep;
    const result = request === 'approve' ? await method(planId, stepNumber, previewHash) : await method(planId, stepNumber);
    if (result.approved && result.launchUnknown) {
      state.campaignStep = { planId, stepNumber, loading: false, data: null,
        error: new Error(`Approved. ${result.launchMessage}`) };
      render();
      schedulePlanPoll(planId);
      return;
    }
    const data = result.plan || result.step || result.fix ? result : { step: result };
    if (state.view !== 'plan') return;
    state.campaignStep = { planId, stepNumber, loading: false, error: null, data };
    if (data.plan) state.plan = data.plan;
    render();
  } catch (error) {
    state.campaignStep = { planId, stepNumber, loading: false, error, data: null };
    render();
  }
}

async function restoreFinding(id) {
  const findingId = id || state.finding?.id;
  if (!findingId) return;
  setState({ loading: true, error: null });
  try { await client.restore(findingId); const returnView = state.view === 'set-aside' ? 'set-aside' : 'manage'; await loadDashboard(); state.view = returnView; render(); }
  catch (error) { setState({ loading: false, error }); }
}

function openSettings() {
  if (typeof window.openSettings === 'function') window.openSettings();
  else document.querySelector('[data-settings]')?.click();
}

async function handleAction(element) {
  const action = element.dataset.securityAction;
  const id = element.dataset.securityId;
  const tool = element.dataset.securityTool;
  if (action === 'dashboard' || action === 'refresh') { stopRunPoll(); stopPlanPoll(); state.view = 'dashboard'; state.error = null; await loadDashboard(); return; }
  if (action === 'new-run') { state.view = 'new-run'; state.error = null; render(); return; }
  if (action === 'confirm-run') { await beginRun({ confirmed: true }); return; }
  if (action === 'connect') { state.view = 'connect'; state.error = null; render(); return; }
  if (action === 'open-settings') { openSettings(); return; }
  if (action === 'finding') { await loadFinding(id || element.closest('[data-security-id]')?.dataset.securityId, { returnView: state.view === 'plan' ? 'plan' : state.view === 'results' ? 'results' : null }); return; }
  if (action === 'fix-finding') { await openFindingAction(id, 'fix'); return; }
  if (action === 'triage-finding') { await openFindingAction(id, 'triage'); return; }
  if (action === 'recent-run') { await loadRun(id, { showResults: true }); return; }
  if (action === 'cancel-run') { await cancelRun(); return; }
  if (action === 'fix-preview') { await showFixPreview(); return; }
  if (action === 'approve-fix') { state.fixGate = true; state.error = null; render(); return; }
  if (action === 'cancel-fix-gate') { state.fixGate = false; state.error = null; render(); return; }
  if (action === 'confirm-approve-fix') { await approveFix(); return; }
  if (action === 'refresh-fix') { if (state.fix?.id) { const result = await client.getFix(state.fix.id); setState({ fix: result.fix || result }); } return; }
  if (action === 'back-results') { state.view = state.run ? 'results' : 'dashboard'; state.returnView = null; state.error = null; if (state.run) render(); else await loadDashboard(); return; }
  if (action === 'back-finding') { state.fixGate = false; if (state.returnView === 'plan' && state.plan?.id) { state.view = 'plan'; state.returnView = null; render(); } else if (state.finding?.id) { state.view = 'finding'; render(); } else { state.view = 'dashboard'; await loadDashboard(); } return; }
  if (action === 'back-plan') { state.view = 'plan'; state.returnView = null; render(); return; }
  if (action === 'restore' || action === 'restore-finding') { await restoreFinding(id); return; }
  if (action === 'disable-pattern-suppression') { await disablePatternSuppression(id); return; }
  if (action === 'cancel-triage') { state.triageDraft = null; render(); return; }
  if (action === 'mark-fixed') { const returnView = state.returnView; await client.markFixed(state.finding.id); await loadFinding(state.finding.id, { returnView }); return; }
  if (action === 'rotation') { const returnView = state.returnView; const findingId = state.view === 'fix' ? state.fix?.findingId : state.finding?.id; if (findingId) { await client.rotation(findingId); await loadFinding(findingId, { returnView }); } return; }
  if (action === 'recurring-review') { const details = getShell()?.querySelector('.security-technical-detail'); if (details) { details.open = true; details.querySelector('summary')?.focus(); } return; }
  if (action === 'triage') { await triage(element.dataset.securityKind || 'deferred'); return; }
  if (action === 'verify') { await verifyFinding(); return; }
  if (action === 'create-plan') { await createPlan(); return; }
  if (action === 'start-plan') { await startPlan(); return; }
  if (action === 'export-evidence') { try {await downloadSecurityEvidence(client,state.run.id);setState({error:null});} catch(error) {setState({error});} return; }
  if (action === 'export-plan') { await exportPlan(); return; }
  if (action === 'copy-export') { await copyExport(); return; }
  if (action === 'download-export') { downloadExport(); return; }
  if (action === 'trends') { await loadTrends(); return; }
  if (action === 'manage') { state.view = 'manage'; state.error = null; render(); return; }
  if (action.startsWith('prepare-tool-')) { state.confirmTool = { tool, action: action.slice('prepare-tool-'.length) }; state.error = null; render(); return; }
  if (action === 'cancel-tool-action') { state.confirmTool = null; render(); return; }
  if (action.startsWith('confirm-tool-')) {
    const operation = action.slice('confirm-tool-'.length); const current = state.data?.readiness?.tools?.find(item => item.tool === tool);
    state.confirmTool = null; setState({ loading: true, error: null });
    try { if (operation === 'remove') await client.removeTool(tool, current?.version); else await client.installTool(tool, operation); await loadDashboard(); state.view = 'manage'; render(); }
    catch (error) { try { await loadDashboard(); } catch { /* retain the operation error */ } state.view = 'manage'; setState({ loading: false, error }); }
    return;
  }
  if (action === 'set-aside') { state.view = 'set-aside'; state.error = null; render(); return; }
  if (action === 'open-checklist') { await openChecklist(element.dataset.securityBaselineId, element.dataset.securityProject, { returnView: element.dataset.securityReturnView || 'results', runId: element.dataset.securityRunId || null }); return; }
  if (action === 'back-checklist') { state.view = state.checklistContext?.returnView || 'dashboard'; if (state.view === 'results' && state.checklistContext?.runId) await loadRun(state.checklistContext.runId, { showResults: true }); else if (state.view === 'clean' && state.checklistContext?.runId) await loadRun(state.checklistContext.runId, { showResults: true }); else render(); return; }
  if (action === 'open-plan') { await loadPlan(id, { returnView: state.view === 'manage' ? 'manage' : state.returnView }); return; }
  if (action === 'campaign-step') { await loadCampaignStep(element.dataset.securityPlanId, element.dataset.securityStepNumber); return; }
  if (action === 'campaign-preview') { await loadCampaignStep(element.dataset.securityPlanId, element.dataset.securityStepNumber, 'preview'); return; }
  if (action === 'campaign-approve') { await loadCampaignStep(element.dataset.securityPlanId, element.dataset.securityStepNumber, 'approve', element.dataset.securityPreviewHash || ''); return; }
  if (action === 'campaign-verify') { await loadCampaignStep(element.dataset.securityPlanId, element.dataset.securityStepNumber, 'verify'); return; }
  if (action === 'campaign-rotation') { await loadCampaignStep(element.dataset.securityPlanId, element.dataset.securityStepNumber, 'rotation'); return; }
  if (action === 'plan-fix') { await loadFinding(id, { returnView: 'plan' }); return; }
  if (action === 'plan-step-rotation') { await loadFinding(id, { returnView: 'plan' }); return; }
  if (action === 'plan-fix-status') {
    if (!id) return;
    setState({ loading: true, error: null });
    try { const result = await client.getFix(id); setState({ fix: result.fix || result, view: 'fix', loading: false, returnView: 'plan' }); }
    catch (error) { setState({ loading: false, error }); }
    return;
  }
  if (action === 'pause-plan') { await pausePlan(); return; }
  if (action === 'create-schedule') { await client.createSchedule({ projects: state.data?.projects?.map((p) => p.slug) || [], enabled: true, profile: 'standard' }); await loadDashboard(); state.view = 'manage'; render(); return; }
  if (action === 'toggle-schedule') { const schedule = state.data?.schedules?.find((item) => String(item.id) === String(id)); if (schedule) { await client.updateSchedule(id, { enabled: !schedule.enabled }); await loadDashboard(); state.view = 'manage'; render(); } return; }
  if (action === 'check-cost-watch') { setState({ loading: true, error: null }); await client.checkCostWatch([element.dataset.securityProject]); await loadDashboard(); state.view = 'manage'; render(); return; }
}

function bind() {
  const shell = getShell();
  if (!shell || shell.dataset.securityBound) return;
  shell.dataset.securityBound = 'true';
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('.coord-mode-btn');
    if (button && button.id !== 'coord-mode-btn-security' && window._securityModeActive) exitSecurityMode({ preserveCanvas: true });
  }, true);
  shell.addEventListener('click', (event) => {
    const target = event.target.closest('[data-security-action]');
    if (!target || target.disabled) return;
    event.preventDefault();
    handleAction(target).catch((error) => setState({ loading: false, error }));
  });
  shell.addEventListener('change', (event) => {
    if (event.target.matches('[data-security-checklist-filter]')) {
      state.checklistChapter = event.target.value;
      render();
      return;
    }
    const form = event.target.closest('[data-security-form="run"]');
    if (!form) return;
    if (event.target.name === 'security-project') {
      state.runForm.projects = [...form.querySelectorAll('input[name="security-project"]:checked')].map((input) => input.value);
    } else if (event.target.name === 'security-profile') {
      const fullTransition=state.runForm.profile==='full' || event.target.value==='full';
      state.runForm.profile = event.target.value;
      if(fullTransition) {
        render();
        [...shell.querySelectorAll('input[name="security-profile"]')].find(input=>input.value===state.runForm.profile)?.focus();
      }
    }
    else if (event.target.name === 'security-full-breadth') {
      state.runForm.breadth = event.target.value;
      const budget=form.querySelector('input[name="security-full-budget"]');
      if(budget)budget.min=event.target.value==='quick'?'6':'7';
    }
    else if (event.target.name === 'security-full-budget') state.runForm.budget = Number(event.target.value);
    else if (event.target.name === 'security-depth') state.runForm.depth = event.target.value;
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = state.runForm.projects.length === 0;
  });
  shell.addEventListener('submit', (event) => {
    if (event.target.matches('[data-security-form="triage"]')) {
      event.preventDefault();
      submitTriage(event.target).catch((error) => setState({ loading: false, error }));
      return;
    }
    if (event.target.matches('[data-security-form="run"]')) { event.preventDefault(); beginRun().catch((error) => setState({ loading: false, error })); }
    if (event.target.matches('[data-security-form="preferences"]')) {
      event.preventDefault();
      client.updatePreferences({ haltOnSecretIntroduction: Boolean(event.target.elements.haltOnSecretIntroduction?.checked), haltOnCostAutomationIntroduction: Boolean(event.target.elements.haltOnCostAutomationIntroduction?.checked) }).then(() => loadDashboard()).catch((error) => setState({ loading: false, error }));
    }
    if (event.target.matches('[data-security-form="cost-policy"]')) {
      event.preventDefault();
      const number = name => Number(event.target.elements[name]?.value);
      client.updateCostPolicy(event.target.dataset.securityProject, { automationPolicy: event.target.elements.automationPolicy?.value, thresholds: { scheduleImportant: number('scheduleImportant'), scheduleUrgent: number('scheduleUrgent'), matrixFanout: number('matrixFanout'), databasePollMs: number('databasePollMinutes') * 60000 } }).then(() => loadDashboard()).catch((error) => setState({ loading: false, error }));
    }
    if (event.target.matches('[data-security-form="cost-watch"]')) {
      event.preventDefault();
      const neonEndpointPolicies = {};
      for (const select of event.target.querySelectorAll('[data-security-neon-endpoint]')) {
        neonEndpointPolicies[select.dataset.securityNeonEndpoint] = select.value === 'required' ? true : select.value === 'not-required' ? false : null;
      }
      const providers = Object.fromEntries(['vercel','neon','github'].map(provider => [provider,{enabled:Boolean(event.target.elements[`watch-${provider}`]?.checked)}]));
      client.updateCostWatch(event.target.dataset.securityProject,{providers,neonEndpointPolicies}).then(() => loadDashboard()).catch((error) => setState({loading:false,error}));
    }
    if (event.target.matches('[data-security-form="terms"]')) {
      event.preventDefault();
      state.showTerms = Boolean(event.target.elements.showSecurityTerms?.checked);
      if (typeof globalThis.localStorage?.setItem === 'function') globalThis.localStorage.setItem('orbit-security-show-terms', String(state.showTerms));
      render();
    }
    if (event.target.matches('[data-security-form="checklist-assessment"]')) {
      event.preventDefault();
      assessChecklist(event.target).catch((error) => setState({ loading: false, error }));
    }
  });
}

export function enterSecurityMode() {
  globalThis.exitTriageMode?.({ preserveCanvas: true });
  globalThis.exitLedgerMode?.({ preserveCanvas: true });
  const panel = document.getElementById('security-mode-panel');
  const canvas = document.querySelector('.canvas-zone');
  if (!panel || !canvas) return;
  const modePairs = [['Coordinator', '_coordModeActive'], ['Memtrace', '_memtraceModeActive'], ['Benchmark', '_benchmarkModeActive'], ['Atlas', '_atlasModeActive'], ['Planetarium', '_planetariumModeActive'], ['ImageStudio', '_imageStudioModeActive'], ['Sweep', '_sweepModeActive'], ['Sessions', '_sessionsModeActive']];
  modePairs.forEach(([name, activeName]) => {
    const exitName = `exit${name}Mode`;
    if (globalThis[activeName] && typeof globalThis[exitName] === 'function') globalThis[exitName]({ preserveCanvas: true });
  });
  window._securityModeActive = true;
  localStorage.setItem('orbit-top-mode', 'security');
  canvas.style.display = 'none';
  document.querySelectorAll('[id$="-mode-panel"]').forEach((item) => item.classList.remove('active'));
  panel.classList.add('active');
  document.querySelectorAll('.coord-mode-btn').forEach((button) => button.classList.remove('active'));
  document.getElementById('coord-mode-btn-security')?.classList.add('active');
  bind();
  renderSecurityMode();
}

export function exitSecurityMode(options = {}) {
  window._securityModeActive = false;
  stopRunPoll();
  stopPlanPoll();
  if (state.fixPollTimer) window.clearTimeout(state.fixPollTimer);
  document.getElementById('security-mode-panel')?.classList.remove('active');
  document.getElementById('coord-mode-btn-security')?.classList.remove('active');
  if (!options.preserveCanvas) {
    document.querySelector('.canvas-zone')?.style.removeProperty('display');
    document.getElementById('coord-mode-btn-mc')?.classList.add('active');
    localStorage.setItem('orbit-top-mode', 'mission-control');
  }
}

export async function renderSecurityMode() {
  bind();
  render();
  if (!state.data || state.view === 'dashboard') await loadDashboard();
}

let securityUpdateQueued = false;
export function shouldIgnoreSecurityProgressUpdate(event, view) {
  return Boolean(event?.progress) && view !== 'running';
}

export function handleSecurityUpdate(event = {}) {
  if (!globalThis.window?._securityModeActive || securityUpdateQueued) return;
  // Deep review emits progress after each file. Those events belong only to the
  // active run view; refreshing the dashboard for each one replaces the whole
  // shell, resets scroll position, and makes a background audit visibly jerk.
  if (shouldIgnoreSecurityProgressUpdate(event, state.view)) return;
  const runId = event.runId || event.run_id;
  const findingId = event.findingId || event.finding_id;
  const fixId = event.fixId || event.fix_id;
  const planId = event.planId || event.plan_id;
  if (state.view === 'running' || state.view === 'results') {
    if (runId && String(runId) === String(state.run?.id)) void loadRun(runId, { showResults: state.view === 'results' });
    return;
  }
  if (state.view === 'clean' && runId && String(runId) === String(state.run?.id)) {
    void loadRun(runId, { showResults: true });
    return;
  }
  if (state.view === 'finding' && findingId && String(findingId) === String(state.finding?.id)) {
    void loadFinding(findingId, { returnView: state.returnView });
    return;
  }
  if (state.view === 'plan') {
    const phases = Array.isArray(state.plan?.phases) ? state.plan.phases : [];
    const steps = phases.length ? phases.flatMap((phase) => phase.steps || []) : (Array.isArray(state.plan?.steps) ? state.plan.steps : []);
    const matchingStep = steps.some((step) => (findingId && String(step.findingId || step.finding_id) === String(findingId)) || (fixId && String(step.fixId || step.fix_id) === String(fixId)));
    const planRunId = state.plan?.runId || state.plan?.run_id;
    if ((planId && String(planId) === String(state.plan?.id)) || (runId && planRunId && String(runId) === String(planRunId)) || matchingStep) {
      void loadPlan(state.plan.id);
    }
    return;
  }
  if (state.view === 'set-aside' && findingId) {
    securityUpdateQueued = true;
    queueMicrotask(() => { securityUpdateQueued = false; void loadDashboard().then(() => { if (state.view === 'set-aside') render(); }); });
    return;
  }
  if (state.view !== 'dashboard' && state.view !== 'manage') return;
  securityUpdateQueued = true;
  queueMicrotask(() => { securityUpdateQueued = false; void loadDashboard(); });
}

if (typeof window !== 'undefined') {
  window.OrbitSecurityMode = { enterSecurityMode, exitSecurityMode, renderSecurityMode, handleUpdate: handleSecurityUpdate, createSecurityClient, escapeHtml, normalizeFinding, normalizeDashboard, groupSecurityFindings };
  window.enterSecurityMode = enterSecurityMode;
  window.exitSecurityMode = exitSecurityMode;
  window.renderSecurityMode = renderSecurityMode;
  if (document.readyState !== 'loading') bind();
  else document.addEventListener('DOMContentLoaded', bind, { once: true });
}
