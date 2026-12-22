import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';
import {
  createSecurityClient,
  escapeHtml,
  groupSecurityFindings,
  summarizeSecurityFindings,
  isActiveSecurityRun,
  runStatusDotClass,
  isTerminalFix,
  isConfirmedFix,
  auditBounds,
  deepCallBoundCopy,
  dependencyCoverageSummary,
  SUPPORTED_LOCKFILE_FORMATS,
  renderChecklist,
  safeHttpsUrl,
  canApproveFix,
  hasUnresolvedPriorityFinding,
  isCleanSecurityRun,
  normalizeDashboard,
  normalizeFinding,
  isRecurringFinding,
  isCampaignStepBlocked,
  renderFix,
  renderRun,
  renderTriageForm,
  renderScanningTools,
  renderCostAutomationGroup,
  shouldIgnoreSecurityProgressUpdate,
  trendChartMarkup,
} from '../src/modules/security-mode.js';

test('Cost and automation renders separately with commit and repository-evidence copy', () => {
  const html = renderCostAutomationGroup({ summary: { important: 2 }, findings: [
    { id: 'policy', domain: 'cost', severity: 'important', state: 'open', project: 'app', path: '.github/workflows/ci.yml', ruleId: 'cost.workflow.policy', title: 'automatic', impact: 'policy', details: { value: ['push'], commit: 'abc123456789' } },
    { id: 'database', domain: 'cost', severity: 'important', state: 'open', project: 'app', path: 'src/poll.js', ruleId: 'cost.database.polling', title: 'Database checked every 5 minutes', impact: 'Orbit found a repeating task that likely keeps a serverless database compute awake.' },
  ] });
  assert.match(html, /Cost and automation/);
  assert.match(html, /Runs automatically on every push/);
  assert.match(html, /\.github\/workflows\/ci\.yml · Added in commit abc1234 · This project is set to manual-only workflows\./);
  assert.match(html, /Database checked every 5 minutes/);
  assert.match(html, /likely keeps a serverless database compute awake/);
  assert.doesNotMatch(html, /fix-preview|Fix this/);
});

test('Scanning tools settings show plain readiness, exact locked packages, and explicit actions', () => {
  const tools = [
    { tool: 'semgrep', status: 'ready', uiState: 'installed', version: '1.177.0', pinnedVersion: '1.177.0', managed: true, packages: [{ name: 'semgrep', version: '1.177.0' }] },
    { tool: 'pip-audit', status: 'missing', uiState: 'not-installed', pinnedVersion: '2.9.0', packages: [{ name: 'pip-audit', version: '2.9.0' }], downloadSizeCopy: 'Size unavailable until package metadata is checked' },
  ];
  const html = renderScanningTools(tools, { tool: 'pip-audit', action: 'install' });
  assert.match(html, /Semgrep — Installed · Checks your code for risky patterns\. Version 1\.177\.0\./);
  assert.match(html, /pip-audit — Not installed · Checks pinned Python packages for known vulnerabilities\./);
  assert.match(html, /1 check unavailable/); assert.match(html, /pip-audit==2\.9\.0/); assert.match(html, /Size unavailable until package metadata is checked/);
  assert.match(html, /data-security-action="confirm-tool-install"/);
});

test('Scanning tools settings explain Python and failed installs without claiming coverage', () => {
  const python = renderScanningTools([{ tool: 'pip-audit', status: 'python-missing', uiState: 'not-installed' }]);
  const failed = renderScanningTools([{ tool: 'semgrep', status: 'failed', uiState: 'failed', reason: '<private failure>' }]);
  assert.match(python, /pip-audit needs Python · Orbit won&#39;t install Python automatically/);
  assert.match(failed, /Semgrep couldn&#39;t be installed · Your existing Security setup was not changed/);
  assert.match(failed, /View details/); assert.doesNotMatch(failed, /<private failure>/); assert.match(failed, /&lt;private failure&gt;/);
});

test('production dashboard loads the Security stylesheet', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(dashboard, /<link\s+rel="stylesheet"\s+href="\/modules\/security-mode\.css">/);
  assert.match(server, /\(\?:js\|cjs\|css\)\$\/\.test\(f\)/);
  assert.match(server, /res\.type\(f\.endsWith\('\.css'\) \? 'text\/css' : 'application\/javascript'\)/);
});

test('Security fills the Orbit workstation while keeping its composition left anchored', () => {
  const css = readFileSync(new URL('../src/modules/security-mode.css', import.meta.url), 'utf8');
  const renderer = readFileSync(new URL('../src/modules/security-mode.js', import.meta.url), 'utf8');
  assert.match(css, /\.security-mode-shell\s*\{[^}]*flex:\s*1;[^}]*width:\s*100%/s);
  assert.doesNotMatch(css, /\.security-mode-shell\s*\{[^}]*margin:\s*[^;}]*auto/s);
  assert.match(css, /\.security-dominant-grid\s*\{[^}]*width:\s*calc\(100% - 100px\);[^}]*max-width:\s*none;[^}]*margin:\s*0 50px 28px/s);
  assert.match(css, /#security-mode-panel\.active\s*>\s*\.security-mode-shell\s*\{[^}]*width:\s*100%;[^}]*min-height:\s*100%/s);
  assert.doesNotMatch(css, /#security-mode-panel\.active\s*>\s*\.security-mode-shell\s*\{[^}]*width:\s*min\(1100px/s);
  // The panel clips overflow; the shell must be pinned to its height so it scrolls
  // instead of growing past the panel and hiding the bottom in short windows.
  assert.match(css, /#security-mode-panel\s*\{[^}]*overflow(?:-y)?:\s*hidden/s);
  assert.match(css, /#security-mode-panel\.active\s*>\s*\.security-mode-shell\s*\{[^}]*(?:^|[\s;{])height:\s*100%/s);
  assert.match(css, /\.security-mode-shell\s*\{[^}]*overflow:\s*auto/s);
  assert.match(css, /\.security-product-header\s*\{[^}]*height:\s*53px/s);
  // Header and sub-navigation rules span the workstation like the cards below them.
  assert.doesNotMatch(css, /\.security-(?:product-header|subnav)\s*\{[^}]*width:\s*min\(\s*1100px/s);
  assert.match(renderer, /class="security-product-header"/);
  assert.match(renderer, /class="security-product-home"[^>]*><img src="\/assets\/onboarding\/orbit-rocket\.png"/);
});

test('audit confirmation keeps the full workstation canvas', () => {
  const css = readFileSync(new URL('../src/modules/security-mode.css', import.meta.url), 'utf8');
  assert.match(css, /#security-mode-panel\.active\s*>\s*\.security-mode-shell:has\(\.security-confirm-page\)\s*\{[^}]*min-height:\s*100%/s);
  assert.doesNotMatch(css, /#security-mode-panel\.active\s*>\s*\.security-mode-shell:has\(\.security-confirm-page\)\s*\{[^}]*height:\s*444px/s);
  assert.match(css, /#security-mode-panel\.active:has\(\.security-confirm-page\)\s*\{[^}]*background:\s*#f0eee9/s);
});

test('escapeHtml protects text rendered into Security cards', () => {
  assert.equal(escapeHtml('<img src=x onerror="boom"> & \'x\''), '&lt;img src=x onerror=&quot;boom&quot;&gt; &amp; &#39;x&#39;');
});

test('normalizeFinding applies safe lifecycle and severity defaults', () => {
  const finding = normalizeFinding({ id: 12, severity: 'unknown', state: 'invented', occurrences: null });
  assert.deepEqual({ id: finding.id, severity: finding.severity, state: finding.state, occurrences: finding.occurrences }, {
    id: '12', severity: 'smaller', state: 'open', occurrences: [],
  });
});

test('normalizeFinding preserves baseline timing as separate server values', () => {
  const finding = normalizeFinding({ id: 'timed', dwell_ms: '7200000', age_ms: '172800000' });
  assert.equal(finding.dwellMs, 7200000);
  assert.equal(finding.ageMs, 172800000);
});

test('normalizeDashboard preserves explicit zero summary counts', () => {
  const data = normalizeDashboard({
    findings: [{ id: 'x', severity: 'urgent', state: 'open' }],
    summary: { urgent: 0, important: 0, smaller: 0 },
  });
  assert.deepEqual(data.summary, { urgent: 0, important: 0, smaller: 0 });
});

test('groupSecurityFindings has deterministic severity buckets', () => {
  const groups = groupSecurityFindings([
    { id: 'a', severity: 'urgent' }, { id: 'b', severity: 'important' }, { id: 'c', severity: 'smaller' },
  ]);
  assert.deepEqual(Object.fromEntries(Object.entries(groups).map(([key, items]) => [key, items.map((item) => item.id)])), {
    urgent: ['a'], important: ['b'], smaller: ['c'],
  });
});

test('audit result summary is derived from the findings displayed in that audit', () => {
  assert.deepEqual(summarizeSecurityFindings([
    { id: 'a', severity: 'urgent' },
    { id: 'b', severity: 'urgent' },
    { id: 'c', severity: 'smaller' },
  ]), { urgent: 2, important: 0, smaller: 1 });
});

test('an empty partial audit reports limited coverage instead of claiming a clean result', () => {
  const html = renderRun({ status: 'partial', projects: ['api'], finishedAt: '2026-09-12T00:00:00.000Z' }, [], [
    { scanner: 'secrets', path: '.mcp.json', status: 'gap', reason: 'Ignored local configuration was outside the repository scan.' },
  ]);
  assert.match(html, /Audit finished with limited coverage/);
  assert.match(html, /This run found <strong>0 urgent problems<\/strong>/);
  assert.match(html, /Earlier unresolved findings stay recorded/);
  assert.doesNotMatch(html, /No urgent or important findings remain in review/);
});

test('active Deep audit progress labels reviewed files instead of projects', () => {
  const html = renderRun({
    status: 'running',
    projects: ['api'],
    progress: { scanner: 'deep', project: 'api', done: 6, total: 60 },
  });
  assert.match(html, /6 of 60 files reviewed · Scanning api/);
  assert.doesNotMatch(html, /60 projects done/);
});

test('background audit progress does not replace the Security dashboard', () => {
  const progress = { runId: 'audit-1', progress: { scanner: 'deep', done: 4, total: 45 } };
  assert.equal(shouldIgnoreSecurityProgressUpdate(progress, 'dashboard'), true);
  assert.equal(shouldIgnoreSecurityProgressUpdate(progress, 'manage'), true);
  assert.equal(shouldIgnoreSecurityProgressUpdate(progress, 'running'), false);
  assert.equal(shouldIgnoreSecurityProgressUpdate({ runId: 'audit-1', status: 'completed' }, 'dashboard'), false);
});

test('audit results keep every smaller finding in a collapsed disclosure', () => {
  const html = renderRun({ status: 'completed', projects: ['api'] }, [
    { id: 'small-1', project: 'api', title: 'Add a defensive header', severity: 'smaller', state: 'open' },
    { id: 'urgent-1', project: 'api', title: 'Remove a saved key', severity: 'urgent', state: 'open' },
    { id: 'small-2', project: 'api', title: 'Tighten a cookie flag', severity: 'smaller', state: 'open' },
  ], []);
  assert.match(html, /<details class="security-smaller-findings"><summary>[^<]*<span[^>]*>expand_more<\/span>2 smaller items<\/summary>/);
  assert.doesNotMatch(html, /<details class="security-smaller-findings" open>/);
  assert.match(html, /Most important · Urgent/);
  assert.match(html, /What Orbit checked/);
});

test('trend chart uses only recorded points and never invents a one-point trend', () => {
  assert.equal(trendChartMarkup([{ date: '2026-09-01', unresolved: 2 }]), '');
  const html = trendChartMarkup([
    { date: '2026-09-01', unresolved: 2 },
    { date: '2026-09-08', unresolved: 1 },
  ]);
  assert.match(html, /<svg[^>]+role="img"/);
  assert.match(html, /2/);
  assert.match(html, /1/);
  const segmented = trendChartMarkup([], { segments: [[{ unresolved: 2 }, { unresolved: 1 }], [{ unresolved: 3 }, { unresolved: 2 }]], seams: [{ reason: 'scope changed' }] });
  assert.equal((segmented.match(/<polyline/g) || []).length, 2);
  assert.match(segmented, /stroke-dasharray/);
});

test('recurring finding review follows persisted lifecycle recurrence count', () => {
  assert.equal(isRecurringFinding({ recurrenceCount: 0, occurrences: [{}, {}, {}] }), false);
  assert.equal(isRecurringFinding({ recurrenceCount: 3, occurrences: [{}] }), true);
});

test('campaign rotation waits for the preceding code step', () => {
  const plan = { phases: [{ steps: [
    { n: 1, kind: 'code', status: 'running' },
    { n: 2, kind: 'rotation', status: 'pending' },
  ] }] };
  assert.equal(isCampaignStepBlocked(plan, plan.phases[0].steps[1]), true);
  plan.phases[0].steps[0].status = 'confirmed';
  assert.equal(isCampaignStepBlocked(plan, plan.phases[0].steps[1]), false);
});

test('active run detection follows server state, not a client timer', () => {
  assert.equal(isActiveSecurityRun({ status: 'running' }), true);
  assert.equal(isActiveSecurityRun({ status: 'completed' }), false);
  assert.equal(isActiveSecurityRun({ status: 'failed' }), false);
});

test('recent audit status dots do not imply a clean result for partial or failed runs', () => {
  assert.equal(runStatusDotClass({ status: 'completed' }), 'security-project-dot--important');
  for (const status of ['partial', 'cancelled', 'failed']) assert.equal(runStatusDotClass({ status }), 'security-project-dot--important');
  assert.equal(runStatusDotClass({ status: 'running' }), 'security-project-dot--neutral');
});

test('fix lifecycle treats verification outcomes as terminal and never re-approves completed work', () => {
  for (const status of ['verification_failed', 'verification_needed', 'regressed']) assert.equal(isTerminalFix({ status }), true);
  assert.equal(canApproveFix({ id: 'f1', previewHash: 'h', status: 'preview' }), true);
  assert.equal(canApproveFix({ id: 'f1', previewHash: 'h', status: 'approval_failed' }), true);
  for (const status of ['confirmed', 'regressed', 'failed', 'queue_missing']) assert.equal(canApproveFix({ id: 'f1', previewHash: 'h', status }), false);
});

test('confirmed fixes have a distinct payoff state', () => {
  assert.equal(isConfirmedFix({ status: 'confirmed' }), true);
  assert.equal(isConfirmedFix({ status: 'verified' }), true);
  assert.equal(isConfirmedFix({ status: 'rotation_needed' }), false);
  assert.equal(isConfirmedFix({ status: 'regressed' }), false);
});

test('audit disclosure names bounded Python advisory metadata checks', () => {
  assert.match(auditBounds('standard').join(' '), /pip-audit/);
  assert.match(auditBounds('standard').join(' '), /names and versions.*PyPI/);
  assert.match(auditBounds('standard').join(' '), /without installing or resolving/);
  assert.match(auditBounds('history').join(' '), /50 most recent commits/);
});

test('audit disclosure says bundled Semgrep rules do not find every instance', () => {
  const copy = auditBounds('standard').join(' ');
  assert.match(copy, /do not find every instance of these problem classes/);
  assert.doesNotMatch(copy, /finds all instances/i);
});

test('audit disclosure names the lockfile formats Orbit reads and what leaves the machine', () => {
  const bounds = auditBounds('standard').join(' ');
  for (const format of SUPPORTED_LOCKFILE_FORMATS) assert.ok(bounds.includes(format), `bounds name ${format}`);
  assert.match(bounds, /only ecosystem, package name, and version to the OSV advisory service/);
  assert.match(bounds, /go\.mod and go\.sum are not read/);
  assert.match(bounds, /workspace, path, git, and alternate-registry entries are counted and reported as a gap/);
  assert.doesNotMatch(bounds, /\bsecure\b|\bsafe\b/i);
});

test('dependency coverage copy reports counts and marks a partly checked lockfile', () => {
  const coverage = [
    { scanner: 'dependencies', path: 'pnpm-lock.yaml', status: 'partial', reason: '140 exact locked versions checked · 3 path or link entries could not be resolved.', metadata: { engine: 'osv', checked: 140, unresolved: 3, unanswered: 0 } },
    { scanner: 'dependencies', path: 'Cargo.lock', status: 'scanned', reason: '2 exact locked versions checked.', metadata: { engine: 'osv', checked: 2, unresolved: 0, unanswered: 0 } },
    { scanner: 'secrets', path: '.', status: 'scanned' },
  ];
  assert.equal(dependencyCoverageSummary(coverage), '142 exact locked versions checked · 3 workspace/path entries could not be resolved');
  assert.equal(dependencyCoverageSummary([{ scanner: 'secrets', path: '.', status: 'scanned' }]), '');
  assert.equal(dependencyCoverageSummary([{ scanner: 'dependencies', path: 'a', status: 'gap', metadata: { engine: 'osv', checked: 0, unanswered: 4 } }]),
    '0 exact locked versions checked · 4 entries the advisory service did not answer');
  const html = renderRun({ status: 'completed', projects: ['api'], finishedAt: '2026-09-12T00:00:00.000Z' }, [], coverage);
  assert.match(html, /142 exact locked versions checked · 3 workspace\/path entries could not be resolved/);
  assert.match(html, /Partly checked/);
  assert.doesNotMatch(html, /No urgent or important findings remain in review/);
});

test('checklist disclosure is collapsed, unassessed, and links only known ASVS references', () => {
  const html = renderChecklist({
    version: '5.0.0',
    status: 'unassessed',
    note: 'Manual evidence is required.',
    references: [
      { id: 'v5.0.0-13.3.1', controlId: 'V13.3.1', url: 'https://raw.githubusercontent.com/OWASP/ASVS/v5.0.0/5.0/docs_en/OWASP_Application_Security_Verification_Standard_5.0.0_en.csv', manualEvidence: 'Review the secret store.' },
      { id: 'evil', url: 'javascript:alert(1)', manualEvidence: '<unsafe>' },
    ],
  });
  assert.match(html, /<details class="security-checklist"><summary>Checklist context<\/summary>/);
  assert.match(html, /OWASP ASVS 5\.0\.0/);
  assert.match(html, /unassessed/);
  assert.match(html, /v5\.0\.0-13\.3\.1/);
  assert.match(html, /https:\/\/raw\.githubusercontent\.com\/OWASP\/ASVS/);
  assert.match(html, /evil/);
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, /<unsafe>/);
});

test('advisory links accept HTTPS DTOs and reject unsafe URL schemes or credentials', () => {
  assert.equal(safeHttpsUrl('https://osv.dev/vulnerability/OSV-1'), 'https://osv.dev/vulnerability/OSV-1');
  for (const value of ['javascript:alert(1)', 'data:text/html,unsafe', 'https://user:pass@example.com/advisory', 'not a URL']) {
    assert.equal(safeHttpsUrl(value), '');
  }
});

test('fix preview labels an empty scoped deletion as a proposed change', () => {
  const html = renderFix({
    id: 'fix-delete', title: 'Remove sensitive logging', type: 'code', status: 'preview',
    previewHash: 'preview', previewKind: 'scoped-task',
    preview: { before: 'console.log(maskedValue);', after: '' }, expectedFiles: ['src/logging.js'], steps: [],
  });
  assert.match(html, /Proposed change/);
  assert.match(html, /Remove this statement\./);
  assert.doesNotMatch(html, /Proposed dependency change/);
});

test('source-withheld scoped preview does not claim a deterministic deletion', () => {
  const html = renderFix({
    id: 'fix-withheld', title: 'Review saved credential', type: 'secret', status: 'preview',
    previewHash: 'preview', previewKind: 'scoped-task',
    preview: { before: 'Source preview withheld because Vault matching is unavailable.', after: null }, expectedFiles: ['config.json'], steps: [],
  });
  assert.match(html, /file-bounded task/);
  assert.doesNotMatch(html, /Remove this statement/);
});

test('standalone fixes require a final scoped approval gate before queue dispatch', () => {
  const fix = {
    id: 'fix-gated', title: 'Remove unsafe call', type: 'code', status: 'preview',
    previewHash: 'reviewed', expectedFiles: ['src/runtime.js'],
    preview: { before: 'eval(value)', after: 'parse(value)' },
    effort: 'Small', failureCondition: 'Stop if another file must change.',
  };
  const preview = renderFix(fix, { gate: false });
  assert.match(preview, /data-security-action="approve-fix"/);
  assert.doesNotMatch(preview, /data-security-action="confirm-approve-fix"/);
  const gate = renderFix(fix, { gate: true });
  assert.match(gate, /Approve this security step/);
  assert.match(gate, /There is no approve all/);
  assert.match(gate, /src\/runtime\.js/);
  assert.match(gate, /Stop if another file must change/);
  assert.match(gate, /data-security-action="confirm-approve-fix"/);
});

test('fix previews label typed steps and reserve rotation copy for secret fixes', () => {
  const code = renderFix({
    id: 'fix-code', title: 'Require an admin role', type: 'code', status: 'preview', previewHash: 'h',
    description: 'Add the approved role check.', steps: ['Review who counts as an admin.', 'Add the role check and run the auth tests.'],
  });
  assert.match(code, /What happens next/);
  assert.match(code, /data-security-step-type="review"/);
  assert.match(code, /data-security-step-type="code"/);
  assert.match(code, /You do:<\/strong> Review this scoped change/);
  assert.doesNotMatch(code, /You do:<\/strong> Confirm the provider-side rotation/);

  const secret = renderFix({
    id: 'fix-secret', title: 'Remove a saved credential', type: 'secret', status: 'rotation_needed', requiresRotation: true,
    description: 'Remove the saved credential from code.', steps: ['Remove the saved credential.', 'You revoke or rotate it with the provider.'],
  });
  assert.match(secret, /data-security-step-type="user-action"/);
  assert.match(secret, /data-security-owner="only-you"/);
  assert.doesNotMatch(secret, /What happens next/);
  assert.match(secret, /confirm the old value no longer works/i);
  assert.match(secret, /data-security-action="rotation"[^>]*>I’ve rotated or revoked it/);
});

test('not-problem triage offers only a strict, unchecked scoped suppression choice', () => {
  const eligible = renderTriageForm({ id: 'f1', project: 'api', path: 'src/auth.js', ruleId: 'unsafe-eval', scanner: 'semgrep', suppressionEligible: true }, 'not_problem');
  assert.match(eligible, /name="suppressPattern"/);
  assert.doesNotMatch(eligible, /name="suppressPattern"[^>]+checked/);
  assert.match(eligible, /Also set aside future matches in this file/);
  assert.match(eligible, /api · src\/auth\.js · unsafe-eval · semgrep/);
  assert.match(eligible, /Every matching finding stays in the record/);
  const secret = renderTriageForm({ id: 'f2', project: 'api', path: 'src\/config.js', ruleId: 'github-pat', type: 'secret', severity: 'urgent', suppressionEligible: false }, 'not_problem');
  assert.doesNotMatch(secret, /name="suppressPattern"/);
  assert.match(secret, /Pattern suppression is unavailable/);
});

test('risk acceptance and deferral use explicit inline forms', () => {
  const accepted = renderTriageForm({ id: 'f1' }, 'risk_accepted');
  assert.match(accepted, /Why are you accepting this risk\?/);
  assert.match(accepted, /Accept this risk/);
  assert.doesNotMatch(accepted, /name="returnAt"/);
  const deferred = renderTriageForm({ id: 'f1' }, 'deferred');
  assert.match(deferred, /Why should this wait\?/);
  assert.match(deferred, /type="date" name="returnAt" required/);
  assert.match(deferred, /Defer this finding/);
});

test('clean eligibility ignores resolved priority findings but keeps unresolved lifecycle states visible', () => {
  assert.equal(hasUnresolvedPriorityFinding([{ severity: 'urgent', state: 'verified-resolved' }]), false);
  assert.equal(hasUnresolvedPriorityFinding([{ severity: 'urgent', state: 'open' }]), true);
  assert.equal(hasUnresolvedPriorityFinding([{ severity: 'important', state: 'regressed' }]), true);
  assert.equal(hasUnresolvedPriorityFinding([{ severity: 'urgent', state: 'marked-resolved' }]), true);
  assert.equal(hasUnresolvedPriorityFinding([{ severity: 'urgent', state: 'open', triage: { kind: 'risk_accepted' } }]), false);
});

test('Clean requires a completed run even when coverage has no gaps', () => {
  const coverage = ['secrets','vault','dependencies','sast','surfaces','config'].map(scanner => ({ scanner, status: 'scanned' }));
  for (const status of ['partial', 'cancelled', 'failed']) assert.equal(isCleanSecurityRun({ status }, [], coverage), false);
  assert.equal(isCleanSecurityRun({ status: 'completed', projects: ['api'] }, [{ severity: 'urgent', state: 'verified-resolved' }], coverage), true);
  assert.equal(isCleanSecurityRun({ status: 'completed', projects: ['api'] }, [{ severity: 'urgent', state: 'open', triage: { kind: 'deferred' } }], coverage), true);
});

test('clean and completed copy require every stored project scanner and Deep coverage with gaps visible', () => {
  const scanners = ['secrets','vault','dependencies','sast','surfaces','config'];
  const rows = scanners.map(scanner => ({ project: 'api', scanner, path: '.', status: 'scanned' }));
  const run = { status: 'completed', projects: ['api'], scope: { profile: 'deep' } };
  assert.equal(isCleanSecurityRun(run, [], rows), false);
  assert.equal(isCleanSecurityRun(run, [], [...rows, { project: 'api', scanner: 'deep', status: 'scanned' }]), true);
  for (const scanner of scanners) {
    const incomplete = rows.filter(row => row.scanner !== scanner);
    assert.equal(isCleanSecurityRun({ ...run, scope: { profile: 'standard' } }, [], incomplete), false);
    const html = renderRun(run, [{ severity: 'important', state: 'open', title: 'Fixture', id: 'one' }], incomplete);
    assert.match(html, /Audit finished with limited coverage/);
    assert.doesNotMatch(html, /<h1[^>]*>Audit complete<\/h1>/);
  }
  assert.equal(isCleanSecurityRun({ ...run, projects: ['api','other'] }, [], rows), false);
  for (const status of ['gap','partial','missing','unavailable','limited','cancelled','unknown']) {
    assert.equal(isCleanSecurityRun(run, [], [...rows, { scanner: 'deep', project: 'api', status }]), false);
  }
  assert.equal(canApproveFix({ id: 'fix', previewHash: 'hash', status: 'preview', vaultCoverage: { complete: false } }), false);
});

test('Security client binds the reviewed preview to native approval without renderer HTTP', async t => {
  const calls = [];
  const saved = { orbit: globalThis.orbit, core: globalThis.OrbitApprovalSubmission };
  t.after(() => { globalThis.orbit = saved.orbit; globalThis.OrbitApprovalSubmission = saved.core; });
  globalThis.OrbitApprovalSubmission = createRequire(import.meta.url)('../src/modules/approval-submission.cjs');
  globalThis.orbit = { approval: { requestNative: async intent => { calls.push(intent); return { ok: true, result: { fix: { id: 'fix-1', status: 'queued' } } }; } } };
  const client = createSecurityClient({
    apiRoot: '/api/security',
    fetchImpl: async () => assert.fail('approval must enter native before network preparation'),
  });
  await client.approveFix('fix-1', 'preview-hash');
  assert.deepEqual(calls, [{ action: 'prepared-approval', kind: 'security-fix', id: 'fix-1', previewHash: 'preview-hash' }]);
});

test('Security client disables one persisted pattern policy by finding id', async () => {
  const calls = [];
  const client = createSecurityClient({ fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  await client.disablePatternSuppression('f/1');
  assert.equal(calls[0].url, '/api/security/findings/f%2F1/suppression/disable');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.body, '{}');
});

test('Security client keeps checklist scope and optimistic version explicit', async () => {
  const calls = [];
  const client = createSecurityClient({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ assessment: { status: 'needs-work' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  await client.checklist({ baselineId: 'base 1', project: 'api/service' });
  await client.assessChecklist({ baselineId: 'base 1', project: 'api/service', controlId: 'v5.0.0-1.3.1', status: 'needs-work', evidence: 'Review pending', expectedVersion: 2 });
  assert.match(calls[0].url, /baselineId=base%201/);
  assert.match(calls[0].url, /project=api%2Fservice/);
  assert.deepEqual(JSON.parse(calls[1].options.body), { baselineId: 'base 1', project: 'api/service', controlId: 'v5.0.0-1.3.1', status: 'needs-work', evidence: 'Review pending', expectedVersion: 2 });
});

test('Security client addresses campaign steps by plan and step number', async t => {
  const calls = [];
  const native = [], saved = { orbit: globalThis.orbit, core: globalThis.OrbitApprovalSubmission };
  t.after(() => { globalThis.orbit = saved.orbit; globalThis.OrbitApprovalSubmission = saved.core; });
  globalThis.OrbitApprovalSubmission = createRequire(import.meta.url)('../src/modules/approval-submission.cjs');
  globalThis.orbit = { approval: { requestNative: async intent => { native.push(intent); return { ok: true, result: { plan: { id: 'p1' }, step: { n: 2 } } }; } } };
  const client = createSecurityClient({ fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ plan: { id: 'p1' }, step: { n: 2 }, fix: { previewHash: 'h' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  await client.campaignStep('p1', 2);
  await client.previewCampaignStep('p1', 2);
  await client.approveCampaignStep('p1', 2, 'h');
  await client.verifyCampaignStep('p1', 2);
  await client.confirmCampaignRotation('p1', 2);
  assert.deepEqual(calls.map((call) => call.url), [
    '/api/security/plans/p1/steps/2',
    '/api/security/plans/p1/steps/2/preview',
    '/api/security/plans/p1/steps/2/verify',
    '/api/security/plans/p1/steps/2/rotation',
  ]);
  assert.deepEqual(native, [{ action: 'prepared-approval', kind: 'security-step', planId: 'p1', stepId: 2, previewHash: 'h' }]);
});

test('DOM surface renders a service-shaped dashboard and escapes finding text', async () => {
  const dom = new JSDOM('<!doctype html><body><div class="canvas-zone"></div><div id="security-mode-panel"><div id="security-mode-shell"></div></div><button id="coord-mode-btn-security"></button></body>', { url: 'http://localhost/' });
  const old = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage, fetch: globalThis.fetch };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  const fetchCalls = [];
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    const body = String(url).includes('/findings/f1')
      ? { finding: { id: 'f1', project: 'api', title: 'Finding detail', impact: 'Review it', severity: 'urgent', state: 'open', type: 'cve', occurrences: [], remediation: { advisory: 'https://osv.dev/vulnerability/OSV-1' } } }
      : String(url).includes('/runs/run1')
        ? { run: { id: 'run1', status: 'completed', projects: ['api'], progress: { done: 1, total: 1 } }, findings: [], coverage: [{ scanner: 'sast', path: 'src', status: 'gap', reason: 'Unavailable' }] }
      : {
        projects: [{ slug: 'api', name: 'API' }],
        findings: [{ id: 'f1', project: 'api', title: '<unsafe finding>', impact: 'Review it', severity: 'urgent', state: 'open', occurrences: [] }],
        runs: [{ id: 'run1', status: 'completed', projects: ['api'], createdAt: '2026-09-12T00:00:00.000Z' }], schedules: [], readiness: { deterministic: true, deep: { available: false, reason: 'Account needed' } },
        summary: { urgent: 1, important: 0, smaller: 0 }, coverage: [{ scanner: 'sast', path: 'src', status: 'gap', reason: 'Unavailable' }],
      };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const ui = await import(`../src/modules/security-mode.js?dom=${Date.now()}`);
    ui.enterSecurityMode();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const shell = dom.window.document.getElementById('security-mode-shell');
    assert.match(shell.textContent, /API/);
    assert.doesNotMatch(shell.innerHTML, /<unsafe finding>/);
    shell.querySelector('[data-security-action="new-run"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const runForm = shell.querySelector('[data-security-form="run"]');
    const standard = runForm.querySelector('input[name="security-profile"][value="standard"]');
    const history = runForm.querySelector('input[name="security-profile"][value="history"]');
    const project = runForm.querySelector('input[name="security-project"]');
    standard.focus();
    standard.checked = false;
    history.checked = true;
    history.focus();
    history.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(dom.window.document.activeElement.name, 'security-profile');
    assert.equal(dom.window.document.activeElement.value, 'history');
    standard.checked = true;
    standard.focus();
    standard.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(dom.window.document.activeElement.name, 'security-profile');
    assert.equal(dom.window.document.activeElement.value, 'standard');
    project.focus();
    project.checked = true;
    project.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(dom.window.document.activeElement.name, 'security-project');
    assert.equal(dom.window.document.activeElement.value, 'api');
    shell.querySelector('[data-security-action="dashboard"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    shell.querySelector('[data-security-action="finding"][data-security-id="f1"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(fetchCalls.some((url) => url.endsWith('/findings/f1')));
    assert.match(shell.textContent, /Finding detail/);
    assert.equal(shell.querySelector('a[href="https://osv.dev/vulnerability/OSV-1"]')?.textContent, 'Read advisory');
    assert.equal(dom.window.document.getElementById('security-mode-panel').classList.contains('active'), true);
    shell.querySelector('[data-security-action="dashboard"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    shell.querySelector('[data-security-action="recent-run"][data-security-id="run1"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(shell.textContent, /Gap/);
  } finally {
    globalThis.window = old.window;
    globalThis.document = old.document;
    globalThis.localStorage = old.localStorage;
    globalThis.fetch = old.fetch;
  }
});

test('results actions open the scoped fix preview or not-a-problem triage directly', async () => {
  const dom = new JSDOM('<!doctype html><body><div class="canvas-zone"></div><div id="security-mode-panel"><div id="security-mode-shell"></div></div><button id="coord-mode-btn-security"></button></body>', { url: 'http://localhost/' });
  const old = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage, fetch: globalThis.fetch };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  const finding = { id: 'f1', project: 'api', title: 'Unsafe dependency', impact: 'Update the dependency.', severity: 'urgent', state: 'open', type: 'cve', occurrences: [], remediation: { title: 'Update it', description: 'Prepare the scoped dependency update.' } };
  globalThis.fetch = async (url) => {
    const path = String(url);
    let body;
    if (path.includes('/runs/run1')) body = { run: { id: 'run1', status: 'completed', projects: ['api'] }, findings: [finding], coverage: [] };
    else if (path.includes('/findings/f1/fix-preview')) body = { fix: { id: 'fix1', type: 'cve', title: 'Update dependency', description: 'Review the scoped update.', status: 'preview', preview: { before: 'old', after: 'new' }, reviewEvidence: { impact: 'The dependency advisory affects the project.' } } };
    else if (path.includes('/findings/f1')) body = { finding };
    else if (path.includes('/trends')) body = { series: [] };
    else body = { projects: [{ slug: 'api', name: 'API' }], findings: [finding], runs: [{ id: 'run1', status: 'completed', projects: ['api'], createdAt: '2026-09-12T00:00:00.000Z' }], schedules: [], plans: [], readiness: { deterministic: true, deep: { available: false, reason: 'Account needed' } }, summary: { urgent: 0, important: 0, smaller: 0 }, coverage: [] };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const ui = await import(`../src/modules/security-mode.js?results-actions=${Date.now()}`);
    ui.enterSecurityMode();
    await tick();
    const shell = dom.window.document.getElementById('security-mode-shell');
    shell.querySelector('[data-security-action="recent-run"][data-security-id="run1"]').click();
    await tick();
    assert.match(shell.textContent, /Orbit found 1 urgent problem, 0 important, and 0 smaller/);
    shell.querySelector('[data-security-action="fix-finding"][data-security-id="f1"]').click();
    await tick();
    await tick();
    assert.equal(shell.dataset.securityView, 'fix');
    assert.match(shell.textContent, /Review the scoped update/);
    shell.querySelector('[data-security-action="dashboard"]').click();
    await tick();
    shell.querySelector('[data-security-action="recent-run"][data-security-id="run1"]').click();
    await tick();
    shell.querySelector('[data-security-action="triage-finding"][data-security-id="f1"]').click();
    await tick();
    assert.equal(shell.dataset.securityView, 'finding');
    assert.equal(shell.querySelector('[data-security-form="triage"]')?.dataset.securityKind, 'not_problem');
    shell.querySelector('[data-security-action="cancel-triage"]').click();
    await tick();
    shell.querySelector('[data-security-action="triage"][data-security-kind="risk_accepted"]').click();
    await tick();
    assert.equal(shell.querySelector('[data-security-form="triage"]')?.dataset.securityKind, 'risk_accepted');
    assert.match(shell.textContent, /Why are you accepting this risk\?/);
    shell.querySelector('[data-security-action="back-results"]').click();
    await tick();
    assert.equal(shell.dataset.securityView, 'results');
    assert.match(shell.textContent, /Audit finished with limited coverage/);
  } finally {
    globalThis.window = old.window;
    globalThis.document = old.document;
    globalThis.localStorage = old.localStorage;
    globalThis.fetch = old.fetch;
  }
});

test('set-aside policy can be disabled for one finding and remains visible after refresh', async () => {
  const dom = new JSDOM('<!doctype html><body><div class="canvas-zone"></div><div id="security-mode-panel"><div id="security-mode-shell"></div></div><button id="coord-mode-btn-security"></button></body>', { url: 'http://localhost/' });
  const old = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage, fetch: globalThis.fetch };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  let disabled = false;
  const finding = () => ({
    id: 'set-aside-1', project: 'api', title: 'Scoped pattern', impact: 'Review it', severity: 'important', state: 'open', type: 'code',
    triage: { kind: 'not_problem', reason: 'Known fixture pattern', actor: 'reviewer', createdAt: '2026-09-12T00:00:00.000Z',
      patternSuppression: { id: 'policy-1', enabled: !disabled, project: 'api', path: 'src/auth.js', ruleId: 'unsafe-eval', scanner: 'semgrep', sourceDecisionId: 'decision-1', actor: 'reviewer', createdAt: '2026-09-12T00:00:00.000Z' } },
    occurrences: [],
  });
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/suppression/disable')) { disabled = true; return new Response(JSON.stringify({ finding: finding() }), { headers: { 'content-type': 'application/json' } }); }
    if (String(url).includes('/trends')) return new Response(JSON.stringify({ series: [] }), { headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ projects: [{ slug: 'api', name: 'API' }], findings: [finding()], runs: [], schedules: [], plans: [], summary: { urgent: 0, important: 0, smaller: 0 }, readiness: { deterministic: true, deep: { available: false, reason: 'Unavailable' } }, coverage: [] }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const ui = await import(`../src/modules/security-mode.js?setaside=${Date.now()}`);
    ui.enterSecurityMode();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const shell = dom.window.document.getElementById('security-mode-shell');
    shell.querySelector('[data-security-action="set-aside"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(shell.textContent, /Policy policy-1/);
    assert.match(shell.textContent, /api · src\/auth\.js · unsafe-eval/);
    const disable = shell.querySelector('[data-security-action="disable-pattern-suppression"]');
    assert.ok(disable);
    disable.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(calls.some((url) => url.endsWith('/findings/set-aside-1/suppression/disable')));
    assert.match(shell.textContent, /Policy policy-1/);
    assert.match(shell.textContent, /api · src\/auth\.js · unsafe-eval/);
    assert.equal(shell.querySelector('[data-security-action="disable-pattern-suppression"]'), null);
  } finally {
    globalThis.window = old.window;
    globalThis.document = old.document;
    globalThis.localStorage = old.localStorage;
    globalThis.fetch = old.fetch;
  }
});


test('the deep confirmation states the model-call bound for both fallback states', () => {
  const off = deepCallBoundCopy(null);
  assert.match(off, /at most one model call per reviewed file/);
  assert.match(off, /Fallback model off/);
  const on = deepCallBoundCopy({ available: true, model: 'fallback-model' });
  assert.match(on, /at most two model calls per reviewed file/);
  assert.match(on, /fallback-model/);
  assert.match(on, /refuses, returns nothing, or returns an unusable response/);
  const renderer = readFileSync(new URL('../src/modules/security-mode.js', import.meta.url), 'utf8');
  assert.match(renderer, /deepCallBoundCopy\(state\.data\?\.readiness\?\.deepFallback\)/);
});
