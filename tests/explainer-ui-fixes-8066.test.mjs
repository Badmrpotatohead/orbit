// #8066 — small UI bugs found while building the explainer demo.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { buildNeedsYouInventory } from '../src/needs-you.js';
import { createQueueAllDbReader } from '../src/queue-all-worker-db.js';
import { renderFix, fixStageLabel } from '../src/modules/security-mode.js';
import { DatabaseSync } from './helpers/sqlite.mjs';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const dashboardCss = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const benchmarkSource = readFileSync(new URL('../src/modules/benchmark-mode.js', import.meta.url), 'utf8');

function slice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return source.slice(start, end);
}

// ── 1. Completions delivery / verification chips show an active state ──
test('#8066 choosing a delivery or verification chip lights that chip and clears All', () => {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'dangerously' });
  const { window } = dom;
  const constants = slice(dashboard, 'const COMP_PRIMARY_FILTERS =', 'function _compFilterCounts(');
  const setter = slice(dashboard, 'function setCompValidationFilter(winId, filter) {', 'function _renderCompHeroStats(');
  window.eval(`var _compValidationFilter = new Map(); var COMP_FLAG_SUBFILTERS = []; var filtered = [];
    function filterPdCompletions(winId) { filtered.push(winId); }
    ${constants.replace(/^const /gm, 'var ')}
    ${setter}`);
  const domId = 'w1';
  window.document.body.innerHTML = `
    <div id="pd-comp-dimfilters-${domId}">${window.COMP_DIMENSION_FILTERS.map(([value, label]) =>
      `<button class="bold-completions-__chip" data-comp-filter="${value}" aria-pressed="false">${label}</button>`).join('')}</div>
    ${['all', 'verified', 'flagged', 'unverified'].map(f => `<button id="pd-vf-${f}-${domId}" class="bold-completions-__chip${f === 'all' ? ' is-active' : ''}"></button>`).join('')}`;

  window.setCompValidationFilter('w1', 'delivery:shipped');
  const active = [...window.document.querySelectorAll('.is-active')];
  assert.equal(active.length, 1, 'exactly one chip is lit');
  assert.equal(active[0].getAttribute('data-comp-filter'), 'delivery:shipped');
  assert.equal(active[0].getAttribute('aria-pressed'), 'true');
  assert.equal(window.document.getElementById('pd-vf-all-w1').classList.contains('is-active'), false);

  window.setCompValidationFilter('w1', 'all');
  assert.equal(window.document.querySelector('[data-comp-filter="delivery:shipped"]').classList.contains('is-active'), false);
  assert.equal(window.document.getElementById('pd-vf-all-w1').classList.contains('is-active'), true);

  // The render template and the poll-time chip sync use the same hooks.
  assert.match(dashboard, /id="pd-comp-dimfilters-\$\{domId\}"/);
  assert.match(dashboard, /data-comp-filter="\$\{value\}"/);
  const sync = slice(dashboard, 'function _syncCompFilterChips(', 'function _renderCompFocusRail(');
  assert.match(sync, /_syncCompDimensionChips\(domId, active\)/);
});

// ── 2. Apollo approval card is readable in both themes ──
test('#8066 Apollo gate card text uses theme-flipping on-surface tokens', () => {
  const rule = (selector) => {
    const match = dashboard.match(new RegExp(`\\.${selector} \\{([^}]*)\\}`));
    assert.ok(match, `missing .${selector}`);
    return match[1];
  };
  assert.match(rule('apollo-confirm-card-title'), /color: var\(--theme-color-on-surface\)/);
  assert.match(rule('apollo-confirm-card-val'), /color: var\(--theme-color-on-surface\)/);
  assert.match(rule('apollo-confirm-card-desc'), /color: var\(--theme-color-on-surface-variant\)/);
  assert.match(rule('apollo-confirm-card-key'), /color: var\(--theme-color-on-surface-variant\)/);
  assert.match(rule('apollo-confirm-card-warning'), /color: var\(--theme-color-error\)/);
  // The old values were a border token and pale-in-light longtail tokens.
  assert.doesNotMatch(rule('apollo-confirm-card-val'), /outline-variant/);
  assert.doesNotMatch(rule('apollo-confirm-card-title'), /longtail/);
});

// ── 3. Dispatch Build settings placeholders follow the target ──
function renderTargetRow(target) {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'dangerously' });
  const helpers = slice(dashboard, '// Build command / artifact placeholders follow the target', 'function _pbSettingsVaultOptions(');
  dom.window.eval(`
    function esc(v) { return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function _pbSettingsInputStyle() { return ''; }
    function _pbSettingsSelectOptions(options, selected) { return options.map(o => '<option value="' + o.value + '"' + (String(o.value) === String(selected) ? ' selected' : '') + '>' + o.label + '</option>').join(''); }
    function _pbIcon() { return ''; }
    ${helpers}`);
  dom.window.document.body.innerHTML = dom.window._pbSettingsTargetRow('ios', target);
  return dom.window;
}

test('#8066 ipa targets show no Windows placeholders and disable the forbidden build command', () => {
  const window = renderTargetRow({ label: 'iOS', platform: 'ios', kind: 'ipa' });
  const command = window.document.querySelector('[data-pb-target-command]');
  const artifacts = window.document.querySelector('[data-pb-target-artifacts]');
  assert.equal(command.disabled, true);
  assert.doesNotMatch(command.placeholder, /build:win|\.exe/);
  assert.doesNotMatch(artifacts.placeholder, /build:win|\.exe/);
  assert.match(command.placeholder, /Fastlane/);

  const win = renderTargetRow({ label: 'Windows', platform: 'win', kind: 'exe' });
  assert.equal(win.document.querySelector('[data-pb-target-command]').placeholder, 'npm run build:win');
  assert.equal(win.document.querySelector('[data-pb-target-artifacts]').placeholder, 'dist/*.exe');
  assert.equal(win.document.querySelector('[data-pb-target-command]').disabled, false);

  // Switching the kind to ipa updates the live row.
  const kind = win.document.querySelector('[data-pb-target-kind]');
  kind.value = 'ipa';
  win.pdBuildsSettingsSyncTargetHints(kind);
  assert.equal(win.document.querySelector('[data-pb-target-command]').disabled, true);
  assert.doesNotMatch(win.document.querySelector('[data-pb-target-artifacts]').placeholder, /\.exe/);
});

// ── 4. Retry parent clears the dependency decision ──
function promptRow(id, status, extra = {}) {
  return {
    id, project: 'orbit', status, prompt_number: String(80_660 + id),
    content: `[orbit] Prompt #${80_660 + id} -- retry-parent fixture`,
    created_at: '2026-10-06T00:00:00.000Z', ...extra,
  };
}

function dependencyDecisions(rows) {
  return buildNeedsYouInventory({ rows }).needsYou.filter(entry => entry.kind === 'failed_dependency_decision');
}

test('#8066 a retried parent hands the dependency decision to its successor', () => {
  const parent = promptRow(1, 'failed');
  const dependent = promptRow(2, 'waiting', { depends_on: `#${parent.prompt_number}` });
  assert.equal(dependencyDecisions([parent, dependent]).length, 1, 'a failed parent is a decision');

  // Retry parent: the original becomes superseded and links to the successor.
  const superseded = { ...parent, status: 'superseded', replaced_by_queue_id: 3 };
  const successor = promptRow(3, 'pending_approval', {
    prompt_number: `${parent.prompt_number}a`, authoritative_prompt_number: `${parent.prompt_number}a`,
    retry_of_queue_id: 1, parent_queue_row_id: 1,
  });
  assert.deepEqual(dependencyDecisions([superseded, successor, dependent]), [], 'an in-flight retry clears the item');
  assert.deepEqual(dependencyDecisions([superseded, dependent]), [], 'a successor outside the snapshot is not terminal');
  assert.deepEqual(dependencyDecisions([superseded, { ...successor, status: 'completed' }, dependent]), [],
    'a shipped retry resolves the item');

  const failedRetry = dependencyDecisions([superseded, { ...successor, status: 'failed' }, dependent]);
  assert.equal(failedRetry.length, 1, 'a failed retry is the new decision');
  assert.equal(failedRetry[0].queueRowId, 3, 'the decision is on the successor, not the superseded original');
  assert.equal(failedRetry[0].actions.find(action => action.type === 'retry-parent').queueRowId, 3);
  assert.deepEqual(failedRetry[0].technicalDetails.metadata.dependentQueueRowIds, [2]);
});

test('#8066 the Needs You snapshot loads the terminal lineage of a retried parent', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, authoritative_prompt_number TEXT,
    status TEXT, metadata TEXT, error TEXT, terminal_reason TEXT, needs_input_question TEXT,
    next_recheck_at TEXT, integrated_commit_hash TEXT, integration_push_state TEXT,
    push_confirmed_at TEXT, push_error TEXT, push_result TEXT, commit_verified_hash TEXT,
    reported_commit_hash TEXT, verdict_source TEXT, verdict_source_canonical TEXT, report_summary TEXT, report_seen_at TEXT,
    report_status TEXT, completed_at TEXT, started_at TEXT, created_at TEXT, updated_at TEXT,
    depends_on TEXT, run_commit_hash TEXT, content TEXT, replaced_by_queue_id INTEGER
  )`);
  const add = db.prepare('INSERT INTO prompts (id, project, prompt_number, status, depends_on, replaced_by_queue_id) VALUES (?, ?, ?, ?, ?, ?)');
  add.run(1, 'orbit', '80661', 'superseded', null, 3);
  add.run(2, 'orbit', '80662', 'waiting', '#80661', null);
  add.run(3, 'orbit', '80661a', 'running', null, null);
  const reader = createQueueAllDbReader(db);

  const inFlight = reader.readNeedsYouSnapshot({ candidateStatuses: ['waiting'] });
  assert.deepEqual(inFlight.rows.map(row => Number(row.id)), [1, 2]);
  assert.deepEqual(dependencyDecisions(inFlight.rows), [], 'a running retry is not a decision');

  db.prepare("UPDATE prompts SET status = 'failed' WHERE id = 3").run();
  const failed = reader.readNeedsYouSnapshot({ candidateStatuses: ['waiting'] });
  assert.deepEqual(failed.rows.map(row => Number(row.id)), [1, 2, 3]);
  assert.deepEqual(dependencyDecisions(failed.rows).map(entry => entry.queueRowId), [3]);
});

// ── 5. A notice raised under an open modal is readable above its backdrop ──
function createToastDom() {
  const start = dashboard.indexOf('function showToast(msg, type, projectSlug, action)');
  const end = dashboard.indexOf('// ── Header notification area', start);
  const dom = new JSDOM('<!doctype html><body><div id="titlebar-notification"></div></body>', { runScripts: 'dangerously' });
  dom.window.orbitNotifications = { pushToast() {} };
  dom.window.eval(dashboard.slice(start, end));
  return dom;
}

test('#8066 a success toast raised while the New Prompt modal is open uses the modal-safe portal', () => {
  const dom = createToastDom();
  const { document } = dom.window;
  const modal = document.createElement('div');
  modal.id = 'new-prompt-modal';
  document.body.appendChild(modal);

  const message = 'Draft prompt ready for review. It has not been queued.';
  dom.window.showToast(message, 'success', 'orbit');
  const portal = document.getElementById('modal-error-notification-portal');
  assert.ok(portal);
  assert.equal(portal.textContent, message);
  assert.equal(portal.classList.contains('show'), true);
  assert.equal(portal.classList.contains('type-success'), true);
  assert.equal(portal.getAttribute('role'), 'status');
  assert.equal(portal.getAttribute('aria-live'), 'polite');
  assert.equal(document.getElementById('titlebar-notification').classList.contains('show'), false);

  dom.window.showToast('Broken', 'error');
  assert.equal(portal.getAttribute('role'), 'alert', 'errors stay assertive');
  assert.equal(portal.classList.contains('type-success'), false);

  assert.match(dashboardCss, /#modal-error-notification-portal\.type-success \{/);
});

// ── 6. Approve all names the high/ludicrous prompts it left, and the notice clears ──
function createApproveAllDom({ outcome = 'confirmed', confirmed = 0, pipelineData = [], launchpadData = [] } = {}) {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'dangerously' });
  const { window } = dom;
  window.__notices = [];
  window.__toasts = [];
  window.__submitted = null;
  window.eval(`
    var state = { settings: {}, pipelineData: [] };
    var _rpPipelineData = [];
    function showToast(message, type) { window.__toasts.push({ message, type }); }
    function showHeaderNotification(message, type, autoDismiss) {
      const el = document.createElement('div');
      el.textContent = message;
      el._dismiss = () => { el.dataset.dismissed = 'true'; };
      window.__notices.push(el);
      return el;
    }
    async function refreshPipeline() {}
    async function rpPipelineRefresh() {}
    function _apolloHighSkippedCards() {}
    ${slice(dashboard, 'var _highComplexNotif = null;', 'function _apolloHighSkippedCards(')}
  `);
  window.state.pipelineData = pipelineData;
  window.eval('(rows) => { _rpPipelineData = rows; }')(launchpadData);
  window._apvCore = () => ({
    isInFlight: () => false,
    runStep: (_label, fn) => fn(),
    describeOutcome: (result) => result.outcome === 'confirmed' ? 'Approved.' : 'Approval failed.',
    submitNativeSelection: async (items) => {
      window.__submitted = items.map(item => item.queueRowId);
      return { outcome, tally: { confirmed, rejected: outcome === 'rejected' ? items.length : 0, uncertain: 0 } };
    },
  });
  return window;
}

const pending = (queueRowId, complexity) => ({ queueRowId, project: 'orbit', status: 'pending_approval', complexity });

test('#8066 Approve all names the high or ludicrous prompts it left for individual approval', async () => {
  const rows = [pending(1, 'low'), pending(2, 'medium'), pending(3, 'low'), pending(4, 'medium'), pending(5, 'high')];
  const window = createApproveAllDom({ confirmed: 4, pipelineData: rows, launchpadData: rows });
  const result = await window.pipelineApproveAllQueued();
  assert.deepEqual([...window.__submitted], [1, 2, 3, 4], 'the high prompt is not submitted');
  assert.equal(result.skipped, 1);
  assert.equal(window.__notices.length, 1);
  assert.equal(window.__notices[0].textContent, '✓ 4 prompts approved · 1 high prompt needs its own approval');

  // Clears when the prompt is approved, from whichever surface sees it first.
  assert.equal(window._syncHighComplexNotice([{ ...rows[4] }], { source: 'launchpad' }), false);
  assert.equal(window._syncHighComplexNotice([{ ...rows[4], status: 'queued' }], { source: 'launchpad' }), true);
  assert.equal(window.__notices[0].dataset.dismissed, 'true');
  assert.match(pipelineSource, /window\._syncHighComplexNotice\(_rpPipelineData, \{ source: 'launchpad' \}\)/);
});

test('#8066 the skipped-high notice copy is correct for one, many and mixed tiers', () => {
  const window = createApproveAllDom();
  assert.equal(window._highComplexPartialNoticeText(1, ['ludicrous']), '✓ 1 prompt approved · 1 ludicrous prompt needs its own approval');
  assert.equal(window._highComplexPartialNoticeText(2, ['high', 'high']), '✓ 2 prompts approved · 2 high prompts need their own approval');
  assert.equal(window._highComplexPartialNoticeText(3, ['high', 'ludicrous']), '✓ 3 prompts approved · 2 high or ludicrous prompts need their own approval');
  assert.match(window._highComplexSkipNoticeText(1), /the pending prompt is high or ludicrous complexity\. Approve it individually\./);
  assert.match(window._highComplexSkipNoticeText(3), /all 3 pending prompts are high or ludicrous complexity/);
});

test('#8066 the notice claims approvals only from the native settlement and clears without a stale poll', async () => {
  // #8172 binds approval to the native desktop confirmation: a rejected batch
  // approved nothing, so no "✓ N approved" notice may appear.
  const rows = [pending(1, 'low'), pending(2, 'high')];
  const rejected = createApproveAllDom({ outcome: 'rejected', confirmed: 0, pipelineData: rows, launchpadData: rows });
  await rejected.pipelineApproveAllQueued();
  assert.equal(rejected.__notices.length, 0);

  // Stale-notice bug: the Launchpad sees the approval while the dashboard poll
  // is a cycle behind. The approval is remembered, so the lagging poll cannot
  // keep the notice open, and the next poll clears it.
  const window = createApproveAllDom({ confirmed: 1, pipelineData: rows, launchpadData: rows });
  await window.pipelineApproveAllQueued();
  assert.equal(window.__notices.length, 1);
  assert.equal(window._syncHighComplexNotice([{ ...rows[1], status: 'queued' }], { source: 'launchpad' }), true);

  // A prompt that leaves the Launchpad clears it; one the Launchpad never held
  // waits for the full dashboard list.
  const gone = createApproveAllDom({ confirmed: 1, pipelineData: rows, launchpadData: rows });
  await gone.pipelineApproveAllQueued();
  assert.equal(gone._syncHighComplexNotice([], { source: 'launchpad' }), true, 'left the Launchpad');
  const unseen = createApproveAllDom({ confirmed: 1, pipelineData: rows, launchpadData: [] });
  await unseen.pipelineApproveAllQueued();
  assert.equal(unseen._syncHighComplexNotice([], { source: 'launchpad' }), false, 'Launchpad never held it');
  assert.equal(unseen._syncHighComplexNotice([{ ...rows[1] }]), false, 'still pending on the dashboard');
  assert.equal(unseen._syncHighComplexNotice([]), true, 'gone from the dashboard list');

  // A second Approve all replaces, never stacks, the notice.
  const again = createApproveAllDom({ confirmed: 1, pipelineData: rows, launchpadData: rows });
  await again.pipelineApproveAllQueued();
  await again.pipelineApproveAllQueued();
  assert.equal(again.__notices.length, 2);
  assert.equal(again.__notices[0].dataset.dismissed, 'true');
});

// ── 7. Security fix stage is visible text ──
test('#8066 the standalone fix page shows the fix stage as visible text', () => {
  const html = (status) => renderFix({ id: 'fix-stage', title: 'Remove unsafe call', type: 'code', status, steps: [] }, { gate: false });
  const stage = (markup) => {
    const document = new JSDOM(markup).window.document;
    const el = document.querySelector('[data-security-fix-stage]');
    assert.ok(el, 'stage element present');
    assert.equal(el.classList.contains('security-sr-only'), false, 'stage is not screen-reader only');
    return el.textContent;
  };
  assert.equal(stage(html('running')), 'In progress');
  assert.equal(stage(html('approved')), 'In progress');
  assert.equal(stage(html('verifying')), 'Checking the change');
  assert.equal(fixStageLabel('confirmed'), 'Confirmed fixed');
  assert.equal(fixStageLabel('rotation_needed'), 'Rotation needed');
  assert.equal(fixStageLabel(''), 'Draft');
});

// ── 8. Benchmark detail header wraps instead of clipping its action ──
test('#8066 Benchmark detail header row wraps so the Use anyway button stays visible', () => {
  const head = slice(benchmarkSource, '<div data-bench-detail-head', "${liar ? 'Use anyway' : 'Use this'}");
  assert.match(head, /flex-wrap:wrap/);
  assert.match(head, /min-width:0;overflow-wrap:anywhere/);
  assert.match(head, /flex-shrink:0;white-space:nowrap/);
});
