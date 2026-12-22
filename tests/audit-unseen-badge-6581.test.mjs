import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';

const testDir = mkdtempSync(join(tmpdir(), `orbit-audit-unseen-${randomUUID()}-`));
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const stateSource = readFileSync(new URL('../src/modules/state.js', import.meta.url), 'utf8');
const autoQueueSource = readFileSync(new URL('../src/audit-auto-queue.js', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

after(() => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function insertAuditRow(overrides = {}) {
  const key = randomUUID().slice(0, 8);
  return queue.insertAudit({
    projectSlug: overrides.projectSlug || '__audit_unseen_6581__',
    auditNumber: overrides.auditNumber || key,
    title: overrides.title || `Audit ${key}`,
    filePath: overrides.filePath || join(testDir, `audit-${key}.md`),
    sourcePromptNumber: null,
    extractedFixPrompt: null,
    completedAt: '2026-08-23T12:00:00.000Z',
    origin: overrides.origin || 'commissioned',
    disposition: overrides.disposition || 'pending',
    status: overrides.status || 'new',
    seen: overrides.seen || 0,
  });
}

function auditScriptSlice() {
  const start = dashboard.indexOf("var _auditFilter = 'open';");
  const end = dashboard.indexOf('class DOMWatchdog', start);
  assert.notEqual(start, -1, 'Audit Center client state should exist');
  assert.notEqual(end, -1, 'Audit Center SSE handler should be bounded');
  return dashboard.slice(start, end);
}

function createAuditDom() {
  const elements = new Map([
    ['sidebar-audits-badge', { style: {}, textContent: '' }],
    ['audits-drawer-body', { style: {}, textContent: '', innerHTML: '' }],
  ]);
  const context = {
    console,
    Date,
    Intl,
    JSON,
    Math,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Set,
    Map,
    URLSearchParams,
    Promise,
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      activeElement: null,
      getElementById: id => elements.get(id) || null,
      querySelector: () => null,
      addEventListener: () => {},
    },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    esc: value => String(value ?? ''),
    state: { statuses: [] },
  };
  context.window = context;
  context.safeFetch = (...args) => context._safeFetchImpl(...args);
  context.fetch = (...args) => context._fetchImpl(...args);
  context._getNotificationState = () => context.orbitNotificationStore;
  vm.createContext(context);
  vm.runInContext(stateSource, context);
  vm.runInContext(auditScriptSlice(), context);
  context._auditPaint = () => {};
  return { window: context };
}

test('seen migration baselines historical settled audits exactly once without hiding future audits', () => {
  const projectSlug = '__audit_unseen_migration__';
  db.prepare('DELETE FROM audits WHERE project_slug = ?').run(projectSlug);
  db.prepare('DELETE FROM audit_data_migrations WHERE migration_key = ?')
    .run(queue.AUDIT_SEEN_BASELINE_MIGRATION_KEY);

  const reviewed = insertAuditRow({ projectSlug, status: 'reviewed' });
  const dismissed = insertAuditRow({ projectSlug, status: 'dismissed' });
  const genuinelyNew = insertAuditRow({ projectSlug, status: 'new' });
  db.prepare('UPDATE audits SET seen = 0 WHERE id IN (?, ?)').run(reviewed.id, dismissed.id);

  const first = queue.ensureAuditSeenBaselineMigration(db);
  assert.deepEqual(first, { applied: true, changed: 2 });
  assert.equal(db.prepare('SELECT seen FROM audits WHERE id = ?').get(reviewed.id).seen, 1);
  assert.equal(db.prepare('SELECT seen FROM audits WHERE id = ?').get(dismissed.id).seen, 1);
  assert.equal(db.prepare('SELECT seen FROM audits WHERE id = ?').get(genuinelyNew.id).seen, 0);

  const futureReviewed = insertAuditRow({ projectSlug, status: 'reviewed' });
  assert.deepEqual(queue.ensureAuditSeenBaselineMigration(db), { applied: false, changed: 0 });
  assert.equal(
    db.prepare('SELECT seen FROM audits WHERE id = ?').get(futureReviewed.id).seen,
    1,
    'future non-triage audits start acknowledged and never create unread pressure',
  );

  db.prepare('DELETE FROM audits WHERE project_slug = ?').run(projectSlug);
});

test('default badge counts only commissioned pending Open rows and exact IDs are acknowledged', async () => {
  const first = insertAuditRow({ status: 'new', auditNumber: 'actionable' });
  const hidden = insertAuditRow({ status: 'new', origin: 'agent-volunteered', auditNumber: 'hidden' });
  const resolved = insertAuditRow({ status: 'new', disposition: 'resolved', auditNumber: 'resolved' });
  const reviewed = insertAuditRow({ status: 'reviewed', auditNumber: 'reviewed' });
  db.prepare('UPDATE audits SET seen = 0 WHERE id = ?').run(hidden.id);

  assert.equal(first.inserted, true);
  assert.equal(queue.countUnseenAudits(), 1);
  assert.equal(db.prepare('SELECT seen FROM audits WHERE id = ?').get(resolved.id).seen, 1);
  assert.equal(db.prepare('SELECT seen FROM audits WHERE id = ?').get(reviewed.id).seen, 1);
  assert.deepEqual(
    queue.listAudits('new').filter(row => row.project_slug === '__audit_unseen_6581__').map(row => row.audit_number),
    ['actionable'],
  );
  assert.equal(queue.listAudits('new', { showUnrequested: true }).some(row => row.id === hidden.id), true);
  assert.equal(queue.listAudits('new', { showResolved: true }).some(row => row.id === resolved.id), true);
  assert.equal(queue.countUnseenAudits(), 1, 'opt-in history does not acquire badge semantics');

  await queue.initQueue();
  assert.equal(queue.countUnseenAudits(), 1, 'DB-backed default count survives queue initialization/restart');

  assert.equal(queue.markAuditsSeen([first.id]), 1);
  assert.equal(queue.countUnseenAudits(), 0);
  assert.equal(db.prepare('SELECT seen FROM audits WHERE id = ?').get(hidden.id).seen, 0, 'hidden row was not acknowledged');
  db.prepare('DELETE FROM audits WHERE project_slug = ?').run('__audit_unseen_6581__');
});

test('empty loads acknowledge nothing; populated and paginated loads acknowledge only returned IDs', async () => {
  const success = createAuditDom();
  const { window } = success;
  window._activeDrawer = 'audits';
  const acknowledged = [];
  window._safeFetchImpl = async () => ({
    audits: [{ id: 41 }, { id: 42 }], total: 3, limit: 2, hasMore: true,
    statusCounts: { open: 0, reviewed: 0, dismissed: 0 }, unseenCount: 1,
  });
  window._fetchImpl = async (url, options) => {
    assert.equal(url, '/api/audits/mark-seen');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Content-Type'], 'application/json');
    acknowledged.push(JSON.parse(options.body).ids);
    return { ok: true, json: async () => ({ ok: true, unseenCount: 0 }) };
  };
  await window._auditFetchAndRepaint(window.document.getElementById('audits-drawer-body'), { append: false });
  assert.deepEqual(acknowledged, [[41, 42]]);
  assert.equal(window.document.getElementById('sidebar-audits-badge').style.display, 'none');

  window._safeFetchImpl = async () => ({
    audits: [{ id: 43 }], total: 3, limit: 2, hasMore: false,
    statusCounts: { open: 0, reviewed: 0, dismissed: 0 }, unseenCount: 0,
  });
  await window._auditFetchAndRepaint(window.document.getElementById('audits-drawer-body'), { append: true });
  assert.deepEqual(acknowledged, [[41, 42], [43]], 'pagination acknowledges only the newly returned page');

  const empty = createAuditDom().window;
  empty._activeDrawer = 'audits';
  empty._safeFetchImpl = async () => ({
    audits: [], total: 0, limit: 50, hasMore: false,
    statusCounts: { open: 0, reviewed: 0, dismissed: 0 }, unseenCount: 0,
  });
  empty._fetchImpl = async () => { throw new Error('empty snapshots must not call mark-seen'); };
  await empty._auditFetchAndRepaint(empty.document.getElementById('audits-drawer-body'), { append: false });

  const failed = createAuditDom().window;
  failed._activeDrawer = 'audits';
  failed._updateAuditBadge(3);
  failed._safeFetchImpl = async () => null;
  failed._fetchImpl = async () => {
    throw new Error('mark-seen must not run after a failed list load');
  };
  await failed._auditFetchAndRepaint(failed.document.getElementById('audits-drawer-body'), { append: false });
  assert.equal(Number(failed.document.getElementById('sidebar-audits-badge').textContent), 3);
  assert.notEqual(failed.document.getElementById('sidebar-audits-badge').style.display, 'none');
});

test('audit SSE uses the authoritative unseen count and creates one retractable notification per inserted audit', () => {
  const dom = createAuditDom();
  const { window } = dom;
  window._activeDrawer = null;
  const inserted = {
    type: 'audit-updated',
    auditId: 6581,
    auditInserted: true,
    badgeEligible: true,
    unseenCount: 1,
    newStatus: 'new',
    audit: { id: 6581, projectSlug: 'orbit', auditNumber: '6581', title: 'Badge regression' },
  };

  window._handleAuditSseEvent(inserted);
  window._handleAuditSseEvent(inserted);
  const store = window.orbitNotificationStore;
  assert.equal(store.notifications.items.filter(item => item.category === 'audit').length, 1);
  assert.equal(store.notifications.items[0].repeatCount, 1, 'SSE refreshes must not inflate audit notifications');
  assert.equal(Number(window.document.getElementById('sidebar-audits-badge').textContent), 1);

  window._handleAuditSseEvent({
    type: 'audit-updated',
    auditId: 6582,
    auditInserted: true,
    badgeEligible: false,
    unseenCount: 0,
    newStatus: 'new',
    audit: { id: 6582, projectSlug: 'orbit', auditNumber: '6582', title: 'Hidden import' },
  });
  assert.equal(store.notifications.items.some(item => item.dedupeKey === 'audit|6582'), false);
  assert.equal(window.document.getElementById('sidebar-audits-badge').style.display, 'none');

  window._handleAuditSseEvent({ type: 'audit-updated', auditId: 6581, badgeEligible: false, unseenCount: 0, newStatus: 'reviewed' });
  assert.equal(store.notifications.items.filter(item => item.category === 'audit').length, 0);

  window._handleAuditSseEvent({ type: 'audit-updated', auditId: 6581, badgeEligible: false, unseenCount: 0, newStatus: 'dismissed' });
  assert.equal(store.notifications.items.filter(item => item.category === 'audit').length, 0);
});

test('SSE insertion payload and unseen-count endpoint are wired to the same seen authority', () => {
  assert.match(autoQueueSource, /auditInserted: Boolean\(inserted\)/);
  assert.match(autoQueueSource, /badgeEligible,/);
  assert.match(autoQueueSource, /unseenCount: countUnseenAudits\(\)/);
  assert.match(serverSource, /markAuditsSeen\(req\.body\.ids\)/);
  assert.match(dashboard, /_updateAuditBadge\(data\.unseenCount \?\? 0\)/);
  assert.match(dashboard, /JSON\.stringify\(\{ ids \}\)/);
});
