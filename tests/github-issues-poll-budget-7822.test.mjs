import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const testDir = mkdtempSync(join(tmpdir(), 'orbit-issues-poll-'));
process.env.ORBIT_CONFIG_DIR = testDir;
const Database = createRequire(import.meta.url)('better-sqlite3');
const legacyDb = new Database(join(testDir, 'queue.db'));
legacyDb.exec(`CREATE TABLE github_issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_slug TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  body_excerpt TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open',
  labels TEXT NOT NULL DEFAULT '[]',
  assignees TEXT NOT NULL DEFAULT '[]',
  apollo_assigned INTEGER NOT NULL DEFAULT 0,
  notified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  html_url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  UNIQUE(project_slug, issue_number)
)`);
legacyDb.close();

const queue = await import('../src/queue.js');
const sync = await import('../src/github-issues-sync.js');
await queue.initQueue();
const db = queue.getDb();
for (const name of ['updated_at', 'correlated_updated_at']) {
  assert.ok(db.prepare(`PRAGMA table_info(github_issues)`).all().some(column => column.name === name));
}
const originalFetch = globalThis.fetch;
const originalNow = Date.now;

test.after(() => {
  sync.stopIssuePolling('alpha');
  sync.stopIssuePolling('beta');
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  db.close();
  rmSync(testDir, { recursive: true, force: true });
});

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('poll did not settle');
}

function issue(number, updatedAt) {
  return {
    number,
    title: `Issue ${number}`,
    body: '',
    state: 'open',
    labels: [],
    assignees: [],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: updatedAt,
    html_url: `https://github.com/acme/alpha/issues/${number}`,
  };
}

test('conditional issue lists, changed-only correlation, and shared reset budget', async () => {
  let now = originalNow();
  Date.now = () => now;
  let remaining = 4000;
  let reset = Math.floor(now / 1000) + 60;
  let openVersion = 1;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    const state = new URL(url).searchParams.get('state');
    const sentEtag = options.headers['If-None-Match'];
    calls.push({ path, state, sentEtag });
    const etag = state === 'open' ? `"open-${openVersion}"` : '"closed-1"';
    const headers = new Headers({
      etag,
      'x-ratelimit-resource': 'core',
      'x-ratelimit-remaining': String(remaining),
      'x-ratelimit-reset': String(reset),
    });
    if (path.endsWith('/events')) {
      return { status: 200, ok: true, headers, json: async () => [] };
    }
    if (sentEtag === etag) {
      return { status: 304, ok: false, headers };
    }
    const issues = state === 'open'
      ? [issue(1, openVersion === 1 ? '2026-01-02T00:00:00Z' : '2026-01-03T00:00:00Z'),
        issue(2, '2026-01-02T00:00:00Z')]
      : [];
    return { status: 200, ok: true, headers, json: async () => issues };
  };

  const alpha = { github_repo: 'acme/alpha', github_token: 'test-token' };
  db.prepare(`INSERT INTO github_issues
    (project_slug, issue_number, title, body, body_excerpt, state, labels, assignees,
     created_at, html_url, fetched_at)
    VALUES (?, ?, ?, '', '', 'open', '[]', '[]', ?, ?, ?)`)
    .run('alpha', 2, 'Legacy issue', Date.parse('2026-01-01T00:00:00Z'),
      'https://github.com/acme/alpha/issues/2', Date.parse('2026-01-04T00:00:00Z'));
  sync.startIssuePolling('alpha', alpha);
  await waitFor(() => db.prepare(`SELECT COUNT(*) AS n FROM github_issues
    WHERE project_slug = 'alpha' AND correlated_updated_at = updated_at`).get().n === 2);
  sync.stopIssuePolling('alpha');
  assert.equal(calls.filter(c => c.path.endsWith('/events')).length, 1,
    'legacy issue last fetched after its update does not trigger a bootstrap correlation');

  calls.length = 0;
  sync.startIssuePolling('alpha', alpha);
  await waitFor(() => calls.length === 2);
  sync.stopIssuePolling('alpha');
  assert.deepEqual(calls.map(c => c.sentEtag), ['"open-1"', '"closed-1"']);
  assert.equal(calls.filter(c => c.path.endsWith('/events')).length, 0);

  calls.length = 0;
  openVersion = 2;
  sync.startIssuePolling('alpha', alpha);
  await waitFor(() => db.prepare(`SELECT correlated_updated_at = updated_at AS done
    FROM github_issues WHERE project_slug = 'alpha' AND issue_number = 1`).get()?.done === 1
    && calls.some(c => c.path.endsWith('/events')));
  sync.stopIssuePolling('alpha');
  assert.equal(calls.filter(c => c.path.endsWith('/events')).length, 1);
  assert.equal(calls.filter(c => c.path.endsWith('/issues')).length, 2);

  calls.length = 0;
  remaining = 499;
  sync.startIssuePolling('alpha', alpha);
  await waitFor(() => calls.length === 1);
  sync.stopIssuePolling('alpha');
  assert.equal(calls[0].sentEtag, '"open-2"');

  calls.length = 0;
  sync.startIssuePolling('beta', { github_repo: 'acme/beta', github_token: 'test-token' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls.length, 0, 'another project shares the account pause');
  sync.stopIssuePolling('beta');

  now = (reset + 1) * 1000;
  reset += 3600;
  remaining = 4000;
  sync.startIssuePolling('beta', { github_repo: 'acme/beta', github_token: 'test-token' });
  await waitFor(() => calls.some(c => c.path === '/repos/acme/beta/issues'));
  sync.stopIssuePolling('beta');
});
