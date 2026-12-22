// Orbit demo mode — project-window tabs, Needs You, top-nav workspaces, settings panels.
// Owner: fixtures/scenario workstream. Synthetic data only (three invented projects, no real paths/people).
(() => {
  const demo = window.__demo;
  const S = demo.state;
  const U = S.util;
  const Q = S.Q;
  const cast = S.cast;
  const fx = demo.fixtures;
  const { iso, sqlTime } = U;
  const slugs = cast.projects.map((p) => p.slug);
  const isSlug = (s) => slugs.includes(s);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const parseT = (s) => Date.parse(String(s).replace(' ', 'T') + (/Z$/.test(String(s)) ? '' : 'Z'));
  const notFound = (msg = 'Not found') => ({ __status: 404, __body: { error: msg } });
  const ymd = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  // ══════════════════════════════════════════════════════════════════════
  // Needs You — derived from the live queue so approve / dismiss / retry stay consistent
  // ══════════════════════════════════════════════════════════════════════
  // Items have the shape src/needs-you.js builds (queueEntry + the projection in buildNeedsYouInventoryGen): the title is
  // the prompt's first line, "What Orbit is doing" / "Work safety" are the projection's fixed sentences, and the
  // admission decides Needs You (counted) or System activity (referenceItems, never counted).
  const needs = (S.needs = S.needs || { dismissed: new Set() });
  const firstLine = (r) => String(r.content || r.description || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || `Prompt #${r.promptNumber}`;
  const promptLabel = (r) => `Prompt #${r.promptNumber}`;
  const isoOf = (t) => (/Z$|T/.test(String(t)) ? String(t) : `${String(t).replace(' ', 'T')}Z`);
  const ADMITTED = { admitted: true, classification: 'needs_user_decision', actionable: true, blocking: true, notSelfResolving: true,
    reason: 'The queue row requires a human decision before work can safely advance.' };
  const NON_RESOLVING = new Set(['ask-apollo', 'cancel', 'dismiss-alarm', 'dismiss-item']);
  function entry(r, kind, reason, actions, extra = {}, admission = ADMITTED) {
    const primaryAction = actions.find((a) => !a.disabled && !NON_RESOLVING.has(a.type)) || null;
    const conditionId = extra.conditionId || { needs_input: 'agent-needs-input', pending_approval: 'pending-approval' }[kind] || `queue-${kind.replaceAll('_', '-')}`;
    return {
      key: `queue:${r.project}:${r.queueRowId}`, kind, project: r.project, queueRowId: r.queueRowId, promptNumber: r.promptNumber,
      title: firstLine(r), reason, actions, commitDisplay: r.commitDisplay || null, createdAt: isoOf(r.createdAt), verificationAdvisory: false,
      ...extra, conditionId, admission, admissionPolicyKey: `queue:${kind}`,
      whatHappened: reason,
      whatOrbitIsDoing: admission.admitted ? 'Orbit paused safely at this decision.' : 'Orbit retained this in System activity.',
      workSafe: 'Orbit has not cloned or double-launched this queue row.',
      userDecision: admission.admitted ? 'Choose the primary action to continue.' : null,
      primaryAction, technicalDetails: { conditionId, metadata: extra.metadata || {} },
    };
  }
  const depTokens = (r) => String(r.dependsOn || '').split(',').map((t) => t.trim().replace(/^#/, '').toLowerCase()).filter(Boolean);
  function needsInventory() {
    const items = [];
    const reference = [];
    const rows = Q.items.slice().sort((a, b) => a.queueRowId - b.queueRowId);
    const TERMINAL = ['failed', 'superseded', 'cancelled'];
    // A terminal parent with prompts waiting behind it is ONE decision, kept on the parent (failed_dependency_decision).
    for (const parent of rows) {
      if (!TERMINAL.includes(parent.status)) continue;
      const dependents = rows.filter((r) => r.status === 'waiting' && r.project === parent.project && depTokens(r).includes(String(parent.promptNumber).toLowerCase()));
      if (!dependents.length) continue;
      // The newest terminal row of that number answers for it (the worker resolves one parent per number).
      const newest = rows.filter((r) => r.project === parent.project && String(r.promptNumber) === String(parent.promptNumber) && TERMINAL.includes(r.status)).pop();
      if (newest !== parent) continue;
      const dependentQueueRowIds = dependents.map((r) => r.queueRowId);
      const dependentTargets = dependents.map((r) => ({ project: r.project, queueRowId: r.queueRowId }));
      const blocked = dependents.map(promptLabel);
      items.push(entry(parent, 'failed_dependency_decision',
        `${blocked.join(', ')} ${dependents.length === 1 ? 'is' : 'are'} blocked because ${promptLabel(parent)} ended ${parent.status}. Choose one decision for this dependency chain: retry the parent, release the dependency, or cancel the dependents.`,
        [{ type: 'retry-parent', project: parent.project, queueRowId: parent.queueRowId, primary: true },
          { type: 'release-dependency', project: parent.project, dependentQueueRowIds, dependentTargets },
          { type: 'cancel-dependents', project: parent.project, dependentQueueRowIds, dependentTargets }],
        { conditionId: 'failed-dependency-decision', metadata: { parentStatus: parent.status, dependentQueueRowIds, dependentTargets, blockedPrompts: blocked } }));
    }
    for (const r of rows) {
      // The agent's own Partial report is a per-prompt outcome: it stays actionable on its Pipeline card and is listed
      // under System activity, never counted (evaluateNeedsYouAdmission, 'queue:reported_partial').
      if (/^partial\b/i.test(String(r.reportStatus || '')) && r.section === 'history') {
        const why = 'This is a per-prompt outcome and remains actionable on its Pipeline card.';
        reference.push({ ...entry(r, 'reported_partial', (r.terminalReason && r.terminalReason.headline) || 'Partial result requires review',
          [{ type: 'retry', queueRowId: r.queueRowId, primary: true }, { type: 'supersede', queueRowId: r.queueRowId }],
          { conditionId: 'reported-partial', metadata: { partialMasterState: { state: 'integrated', availability: 'loaded' } } },
          { admitted: false, classification: 'informational', actionable: true, blocking: true, notSelfResolving: true, surface: 'pipeline', reason: why }),
        referenceReason: why });
        continue;
      }
      if (r.status === 'needs_input' || r.status === 'awaiting_input') {
        const q = String(r.needsInputQuestion || '').trim();
        items.push(entry(r, r.status, q ? `The agent asked: ${q}` : 'The agent stopped and needs your input before it can continue.',
          [{ type: 'answer-input', queueRowId: r.queueRowId, resume: r.status === 'needs_input', primary: true },
            { type: 'reset', queueRowId: r.queueRowId }, { type: 'cancel', queueRowId: r.queueRowId }],
          { question: q || null }));
        continue;
      }
      if (r.status === 'pending_approval') {
        items.push(entry(r, 'pending_approval', 'This prompt will not run until you approve or cancel it.',
          [{ type: 'approve', queueRowId: r.queueRowId }, { type: 'cancel', queueRowId: r.queueRowId }]));
      }
    }
    // sortEntries (src/needs-you.js): by project, then age.
    const sort = (list) => list.sort((a, b) => String(a.project).localeCompare(String(b.project)) || String(a.createdAt).localeCompare(String(b.createdAt)) || a.key.localeCompare(b.key));
    return { items: sort(items), reference: sort(reference) };
  }
  const needsItems = () => needsInventory().items;
  S.needsItems = needsItems;
  const needsSummary = () => ({ ok: true, count: needsItems().length, countIsComplete: true, coverageIssueCount: 0, skippedProjectCount: 0, generatedAt: iso(0), cached: false });
  fx['GET /api/needs-you/summary'] = needsSummary;
  fx['GET /api/needs-you'] = () => {
    const { items, reference } = needsInventory();
    return { ok: true, count: items.length, countIsComplete: true, items, referenceItems: reference, dismissedItems: [], quietItems: [], inspectionErrors: [], inspectionPendingProjects: [], skippedProjects: [] };
  };
  demo.route('POST', /^\/api\/queue\/(\d+)\/accept-verification$/, (ctx) => {
    const row = Q.find(ctx.match[1]);
    if (row) needs.dismissed.add(row.queueRowId);
    return { ok: true };
  });
  demo.route('POST', /^\/queue\/([a-z0-9-]+)\/(\d+)\/reset$/, (ctx) => {
    const row = Q.find(ctx.match[2]);
    if (row) { needs.dismissed.add(row.queueRowId); }
    return row ? S.scn.api.land({ project: row.project, description: row.description, complexity: row.complexity }) && { ok: true, success: true } : notFound();
  });
  demo.route('POST', /^\/api\/queue\/(\d+)\/supersede\b.*$/, (ctx) => { needs.dismissed.add(Number(ctx.match[1])); return { ok: true }; });

  // ══════════════════════════════════════════════════════════════════════
  // Per-project content
  // ══════════════════════════════════════════════════════════════════════
  const INFO = {
    'acme-web': {
      dev: { name: 'dev', command: 'npm run dev', port: 3000, pid: 18432, uptime: '41m' },
      tree: [
        ['README.md', 'f', 2.1], ['package.json', 'f', 1.4], ['next.config.js', 'f', 0.6], ['tsconfig.json', 'f', 0.7], ['.eslintrc.json', 'f', 0.3],
        ['src/app/layout.tsx', 'f', 1.2], ['src/app/page.tsx', 'f', 2.4], ['src/app/(shop)/cart/page.tsx', 'f', 3.8], ['src/app/(shop)/checkout/page.tsx', 'f', 5.1],
        ['src/app/account/orders/page.tsx', 'f', 3.3], ['src/components/Avatar.tsx', 'f', 1.1], ['src/components/UserList.tsx', 'f', 1.9],
        ['src/components/SettingsSheet.tsx', 'f', 3.6], ['src/components/ProductGrid.tsx', 'f', 4.2], ['src/lib/format.ts', 'f', 0.9], ['src/lib/cart.ts', 'f', 2.0],
        ['src/styles/tokens.css', 'f', 2.8], ['tests/checkout.spec.ts', 'f', 2.6], ['tests/avatar.spec.ts', 'f', 1.0], ['public/favicon.ico', 'f', 15.0],
      ],
      files: { 'README.md': '# Acme Web\n\nThe Acme storefront and account area, built with Next.js and TypeScript.\n\n## Develop\n\n```sh\nnpm install\nnpm run dev\n```\n\nThe dev server runs on http://localhost:3000.\n\n## Test\n\n```sh\nnpm test\nnpx playwright test\n```\n',
        'package.json': '{\n  "name": "acme-web",\n  "version": "2.4.0",\n  "private": true,\n  "scripts": {\n    "dev": "next dev",\n    "build": "next build",\n    "start": "next start",\n    "test": "vitest run",\n    "lint": "next lint"\n  },\n  "dependencies": {\n    "next": "^15.1.0",\n    "react": "^19.0.0",\n    "react-dom": "^19.0.0",\n    "date-fns": "^4.1.0"\n  }\n}\n',
        'src/components/Avatar.tsx': "import type { CSSProperties } from 'react';\n\ntype AvatarProps = { name: string; src?: string; size?: number };\n\nconst initials = (name: string) =>\n  name.split(' ').filter(Boolean).slice(0, 2).map((p) => p[0]!.toUpperCase()).join('');\n\nexport function Avatar({ name, src, size = 32 }: AvatarProps) {\n  const style: CSSProperties = { width: size, height: size, borderRadius: '50%' };\n  if (src) return <img src={src} alt={name} style={style} />;\n  return (\n    <span style={style} className=\"avatar avatar--initials\" aria-label={name}>\n      {initials(name)}\n    </span>\n  );\n}\n",
        'src/styles/tokens.css': ':root {\n  --color-surface: #ffffff;\n  --color-ink: #1c1b19;\n  --color-accent: #0ea5e9;\n  --radius-md: 10px;\n  --space-3: 12px;\n}\n\n[data-theme="dark"] {\n  --color-surface: #16171a;\n  --color-ink: #f2efe9;\n  --color-accent: #38bdf8;\n}\n',
        'src/lib/format.ts': "export const formatPrice = (cents: number, currency = 'USD') =>\n  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);\n" },
    },
    'acme-api': {
      dev: { name: 'api', command: 'npm run dev', port: 4000, pid: 20116, uptime: '2h 05m' },
      tree: [
        ['README.md', 'f', 1.8], ['package.json', 'f', 1.3], ['tsconfig.json', 'f', 0.6], ['openapi/orders.yaml', 'f', 6.4], ['openapi/customers.yaml', 'f', 4.0],
        ['src/server.ts', 'f', 1.6], ['src/routes/orders.ts', 'f', 4.9], ['src/routes/customers.ts', 'f', 3.1], ['src/routes/search.ts', 'f', 2.2],
        ['src/middleware/rateLimit.ts', 'f', 1.7], ['src/middleware/requestId.ts', 'f', 0.6], ['src/lib/pagination.ts', 'f', 1.4], ['src/webhooks/retry.ts', 'f', 2.3],
        ['src/db/queries/orders.sql', 'f', 1.2], ['src/db/migrations/0042_order_totals.sql', 'f', 0.8], ['test/orders.test.ts', 'f', 3.5], ['test/search.test.ts', 'f', 2.0],
      ],
      files: { 'README.md': '# Acme API\n\nOrders, catalog and webhooks for Acme. Node, Express and Postgres.\n\n```sh\nnpm run dev      # http://localhost:4000\nnpm test\n```\n',
        'package.json': '{\n  "name": "acme-api",\n  "version": "1.12.3",\n  "scripts": { "dev": "tsx watch src/server.ts", "test": "vitest run", "build": "tsc -p ." },\n  "dependencies": { "express": "^4.21.0", "pg": "^8.13.0", "zod": "^3.23.8" }\n}\n',
        'src/middleware/rateLimit.ts': "import type { Request, Response, NextFunction } from 'express';\n\nconst buckets = new Map<string, { tokens: number; at: number }>();\nconst LIMIT = 60; // requests per minute per key\n\nexport function rateLimit(req: Request, res: Response, next: NextFunction) {\n  const key = String(req.header('x-api-key') ?? req.ip);\n  const now = Date.now();\n  const b = buckets.get(key) ?? { tokens: LIMIT, at: now };\n  b.tokens = Math.min(LIMIT, b.tokens + ((now - b.at) / 60000) * LIMIT);\n  b.at = now;\n  if (b.tokens < 1) {\n    res.setHeader('Retry-After', '1');\n    return res.status(429).json({ error: 'rate_limited' });\n  }\n  b.tokens -= 1;\n  buckets.set(key, b);\n  next();\n}\n" },
    },
    'pocket-notes': {
      dev: { name: 'metro', command: 'npx expo start', port: 8081, pid: 15872, uptime: '18m' },
      tree: [
        ['README.md', 'f', 1.5], ['package.json', 'f', 1.6], ['app.json', 'f', 0.7], ['App.tsx', 'f', 1.1],
        ['src/screens/NoteList.tsx', 'f', 4.6], ['src/screens/NoteEditor.tsx', 'f', 5.2], ['src/components/SyncBanner.tsx', 'f', 1.8], ['src/components/Toolbar.tsx', 'f', 2.3],
        ['src/sync/conflicts.ts', 'f', 3.0], ['src/sync/queue.ts', 'f', 2.4], ['src/db/schema.ts', 'f', 1.9], ['src/theme/colors.ts', 'f', 1.0],
        ['__tests__/sync.test.ts', 'f', 2.8], ['__tests__/NoteList.test.tsx', 'f', 1.7], ['assets/icon.png', 'f', 22.0],
      ],
      files: { 'README.md': '# Pocket Notes\n\nAn offline-first notes app for iOS and Android (React Native + Expo).\n\n```sh\nnpm install\nnpx expo start\n```\n',
        'src/sync/conflicts.ts': "export type Conflict = { noteId: string; local: string; remote: string; detectedAt: number };\n\n// A conflict exists when both sides changed after the last common revision.\nexport function detectConflict(local: { rev: number; body: string }, remote: { rev: number; body: string }, base: number) {\n  return local.rev > base && remote.rev > base && local.body !== remote.body;\n}\n" },
    },
  };
  // Commit messages in a conventional style, derived from prompt descriptions.
  const commitMsg = (desc) => {
    const d = String(desc);
    const lead = /^(fix|resolve)/i.test(d) || /\bfix\b/i.test(d) ? 'fix' : /^(add|introduce|implement)/i.test(d) ? 'feat' : /test/i.test(d) ? 'test' : /^(replace|migrate|trim|reduce)/i.test(d) ? 'refactor' : 'feat';
    return `${lead}: ${d.charAt(0).toLowerCase()}${d.slice(1)}`;
  };
  const BASE_COMMITS = ['chore: bump dependencies', 'docs: refresh the README', 'chore: tighten lint rules', 'test: stabilise flaky suite', 'refactor: extract shared helpers', 'chore: update CI cache key'];

  // ── git ────────────────────────────────────────────────────────────────
  const commitsFor = (slug) => {
    const rows = [...Q.items.filter((r) => r.project === slug && r.section === 'history' && r.commit), ...(Q.olderRows[slug] || [])]
      .sort((a, b) => parseT(b.completedAt) - parseT(a.completedAt));
    const list = rows.map((r) => ({ hash: r.commit, shortHash: r.commit.slice(0, 8), message: commitMsg(r.description), author: 'Orbit Agent', date: ymd(parseT(r.completedAt)), _row: r }));
    BASE_COMMITS.forEach((m, i) => list.push({ hash: U.hex(`${slug}-base-${i}`, 40), shortHash: U.hex(`${slug}-base-${i}`, 8), message: m, author: 'Demo Dev', date: ymd(Date.now() - (45 + i * 3) * 86400000) }));
    return list;
  };
  const dirtyFor = (slug) => {
    const running = Q.items.find((r) => r.project === slug && r.section === 'running');
    if (!running) return [];
    const files = { 'acme-web': ['src/components/SettingsSheet.tsx', 'src/styles/tokens.css'], 'acme-api': ['src/routes/orders.ts', 'src/lib/pagination.ts'], 'pocket-notes': ['src/screens/NoteList.tsx', 'src/components/SwipeRow.tsx'] }[slug];
    return files.map((f) => ({ file: f, status: 'M' }));
  };
  demo.route('GET', /^\/git\/([a-z0-9-]+)\/status$/, (ctx) => {
    const slug = ctx.match[1];
    if (!isSlug(slug)) return { isRepo: false };
    const p = cast.bySlug[slug];
    const mod = dirtyFor(slug);
    return {
      isRepo: true, branch: p.branch, dirty: mod.length > 0, sidebarDirty: false, ahead: 0, behind: 0, upstreamRef: `origin/${p.branch}`,
      remoteHealth: { checkedAt: iso(1), lastSuccessfulCheckAt: iso(1), upstreamRef: `origin/${p.branch}`, upstreamOid: U.hex(`${slug}-tip`, 40), ahead: 0, behind: 0,
        fetchStatus: { ok: true, exitCode: 0, timedOut: false, category: null, stderrSummary: '', operation: 'fetch', remote: 'origin', branch: p.branch, timeoutMs: 20000 },
        upstream: { ok: true, localBranch: p.branch, localRef: `refs/heads/${p.branch}`, upstreamRemote: 'origin', upstreamBranch: p.branch, upstreamRef: `origin/${p.branch}`, upstreamFullRef: `refs/remotes/origin/${p.branch}`, detached: false } },
      publishPolicy: { mode: 'push-upstream', remote: 'origin', branch: p.branch, warningAhead: 3, criticalAhead: 8, refreshIntervalMs: 60000, fetchTimeoutMs: 20000 },
      staged: [], modified: mod, untracked: [], conflicts: [], stagedFiles: [], unstagedFiles: mod, untrackedFiles: [], conflictedFiles: [],
      changedFiles: mod.map((m) => ({ ...m, staged: false, modified: true, kind: 'modified' })), dirtyFiles: mod.map((m) => m.file),
      dirtyCount: mod.length, totalDirtyFiles: mod.length, stagedCount: 0, modifiedCount: mod.length, untrackedCount: 0, conflictCount: 0, conflictStatus: 'clean',
    };
  });
  demo.route('GET', /^\/git\/([a-z0-9-]+)\/log$/, (ctx) => {
    const slug = ctx.match[1];
    const limit = Number(ctx.url && ctx.url.searchParams.get('limit')) || 10;
    const offset = Number(ctx.url && ctx.url.searchParams.get('offset')) || 0;
    const commits = commitsFor(slug).slice(offset, offset + limit).map(({ _row, ...c }) => c);
    return { isRepo: true, commits };
  });
  demo.route('GET', /^\/git\/([a-z0-9-]+)\/branches$/, (ctx) => {
    const p = cast.bySlug[ctx.match[1]];
    if (!p) return { isRepo: false, branches: [] };
    const running = Q.items.find((r) => r.project === p.slug && r.section === 'running');
    const names = [p.branch, `fix/${p.slug === 'acme-web' ? 'cart-badge-count' : p.slug === 'acme-api' ? 'order-total-rounding' : 'sync-retry-loop'}`, 'chore/deps-2026-09', ...(running ? [`orbit/run-q${running.queueRowId}`] : [])];
    return { isRepo: true, branches: names.map((n, i) => ({ name: n, current: i === 0, tracking: i === 0 ? `origin/${p.branch}` : null })) };
  });
  demo.route('GET', /^\/api\/git\/([a-z0-9-]+)\/stash-list$/, () => ({ ok: true, isRepo: true, stashes: [] }));
  demo.route('GET', /^\/api\/git\/([a-z0-9-]+)\/index-lock$/, () => ({ ok: true, exists: false }));
  demo.route('GET', /^\/api\/git\/head\/([a-z0-9-]+)$/, (ctx) => { const p = cast.bySlug[ctx.match[1]]; const h = U.hex(`${ctx.match[1]}-tip`, 40); return { ok: true, project: ctx.match[1], head: h, shortHead: h.slice(0, 12), branch: p ? p.branch : 'main', detached: false, dirty: false, conflict: false, aheadFromBase: null, baseReachable: null, comparisonValid: null }; });
  fx['GET /api/git/publish-matrix'] = { ok: true, nodes: [{ nodeId: cast.nodeId, label: cast.nodeName, mode: 'push-upstream' }] };
  demo.route('GET', /^\/git\/([a-z0-9-]+)\/diff\/([0-9a-f]+)$/, (ctx) => {
    const slug = ctx.match[1];
    const c = commitsFor(slug).find((x) => x.hash.startsWith(ctx.match[2]) || ctx.match[2].startsWith(x.hash.slice(0, 7)));
    if (!c) return { diff: `commit ${ctx.match[2]}\nAuthor: Demo Dev <dev@acme.test>\nDate:   ${new Date().toUTCString()}\n\n    chore: update\n` };
    const files = (c._row && (c._row.changedFiles || null)) || ({ 'acme-web': ['src/components/Avatar.tsx', 'src/components/UserList.tsx'], 'acme-api': ['src/routes/search.ts', 'test/search.test.ts'], 'pocket-notes': ['src/components/SyncBanner.tsx', '__tests__/sync.test.ts'] }[slug]);
    const hunks = files.map((f, i) => `diff --git a/${f} b/${f}\nindex ${U.hex(f + c.hash, 7)}..${U.hex(c.hash + f, 7)} 100644\n--- a/${f}\n+++ b/${f}\n@@ -${10 + i * 6},7 +${10 + i * 6},${12 + i} @@ export function ${f.split('/').pop().replace(/\..*$/, '')}\n   const ready = useReady();\n-  return null;\n+  if (!ready) return null;\n+  // ${c.message}\n+  return render();\n   }\n`).join('');
    return { diff: `commit ${c.hash}\nAuthor: ${c.author} <agent@orbit.local>\nDate:   ${new Date(c.date + 'T15:12:00Z').toUTCString().replace('GMT', '+0000')}\n\n    ${c.message}\n\n    Orbit prompt: ${c._row ? '#' + c._row.promptNumber : 'n/a'}\n\n${hunks}` };
  });
  // Git tab → Issues / Pull Requests sub-tabs (no GitHub remote in the demo).
  demo.route('GET', /^\/api\/github\/.*$/, () => ({ ok: true, configured: false, connected: false, issues: [], pulls: [], items: [], message: 'GitHub is not connected in the demo.' }));

  // ── servers ────────────────────────────────────────────────────────────
  demo.route('GET', /^\/servers\/([a-z0-9-]+)$/, (ctx) => {
    const i = INFO[ctx.match[1]];
    if (!i) return [];
    const d = i.dev;
    return [{ name: d.name, status: 'running', port: d.port, pid: d.pid, command: d.command, uptime: d.uptime, cwd: '.', runtime: 'node', autoStart: true },
      { name: 'test-watch', status: 'stopped', port: null, pid: null, command: 'npm run test -- --watch', uptime: '', cwd: '.', runtime: 'node', autoStart: false }];
  });
  demo.route('GET', /^\/servers\/([a-z0-9-]+)\/detect$/, (ctx) => {
    const i = INFO[ctx.match[1]];
    return { detected: i ? [{ cwd: '.', name: i.dev.name, command: i.dev.command, port: i.dev.port, source: 'package.json scripts', label: 'Development server' }] : [], projectType: 'node', hint: null, hasIndexHtml: false, hasHiddenScripts: false, projectPath: `C:\\Projects\\${ctx.match[1]}` };
  });
  demo.route('GET', /^\/servers\/([a-z0-9-]+)\/tool-suggestions$/, (ctx) => ({ ok: true, suggestions: [], projectPath: `C:\\Projects\\${ctx.match[1]}` }));
  demo.route('GET', /^\/servers\/([a-z0-9-]+)\/([a-z0-9-]+)\/(logs|log)$/, (ctx) => {
    const i = INFO[ctx.match[1]];
    const port = i ? i.dev.port : 3000;
    const lines = [`> ${ctx.match[1]}@dev`, `> ${i ? i.dev.command.replace('npm run ', '') : 'dev'}`, '', `  ready - started server on 0.0.0.0:${port}, url: http://localhost:${port}`, '  event - compiled client and server successfully in 812 ms (1204 modules)', '  wait  - compiling...', '  event - compiled successfully in 96 ms (412 modules)'];
    return { ok: true, running: true, lines, log: lines.join('\n'), logs: lines.join('\n') };
  });
  fx['GET /config'] = () => ({ projects: Object.fromEntries(slugs.map((s) => [s, { claude_project_url: '' }])) });

  // ── files ──────────────────────────────────────────────────────────────
  const fileNodes = (slug, dir) => {
    const i = INFO[slug];
    if (!i) return [];
    const prefix = dir ? `${dir}/` : '';
    const seen = new Map();
    for (const [path, , kb] of i.tree) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const [head, ...tail] = rest.split('/');
      if (tail.length) {
        const d = seen.get(head) || { name: head, path: prefix + head, type: 'directory', childCount: 0, modified: iso(60 * 6) };
        d.childCount += 1; seen.set(head, d);
      } else seen.set(head, { name: head, path, type: 'file', size: Math.round(kb * 1024), modified: iso(60 * 24 * (1 + (path.length % 9))) });
    }
    return [...seen.values()].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
  };
  demo.route('GET', /^\/files\/([a-z0-9-]+)\/tree$/, (ctx) => {
    const dir = (ctx.url && ctx.url.searchParams.get('path')) || '';
    return { path: dir, children: fileNodes(ctx.match[1], dir) };
  });
  demo.route('GET', /^\/files\/([a-z0-9-]+)\/content$/, (ctx) => {
    const slug = ctx.match[1];
    const path = (ctx.url && ctx.url.searchParams.get('path')) || '';
    const i = INFO[slug];
    const hit = i && i.tree.find((t) => t[0] === path);
    if (!hit) return notFound('File not found');
    const content = i.files[path] || `// ${path}\n// (contents omitted in the demo)\n`;
    return { path, content, size: content.length, language: /\.tsx?$/.test(path) ? 'typescript' : /\.json$/.test(path) ? 'json' : /\.css$/.test(path) ? 'css' : 'markdown', binary: false, truncated: false };
  });

  // ── docs / roadmap / reference ─────────────────────────────────────────
  const DOCS = {
    'acme-web': [
      ['architecture.md', 4.2, 2, '# Acme Web architecture\n\nAcme Web is a Next.js (App Router) storefront with a customer account area.\n\n## Layout\n\n- `src/app/(shop)` - catalog, cart and checkout routes\n- `src/app/account` - order history and settings\n- `src/components` - presentational components, no data fetching\n- `src/lib` - formatting, cart logic and API client\n\n## Data flow\n\nServer components fetch from the Acme API; client components only hold UI state. The cart lives in `localStorage` and is reconciled with the server at checkout.\n\n## Rules of thumb\n\n1. Keep components small and typed.\n2. No hard-coded colors; use the tokens in `src/styles/tokens.css`.\n3. Every user-facing string goes through the copy helper.\n'],
      ['conventions.md', 2.6, 6, '# Conventions\n\n- TypeScript strict mode, no `any`.\n- Tests live next to the feature (`tests/`), one spec per user flow.\n- Commit messages: `feat:`, `fix:`, `refactor:`, `test:`, `chore:`.\n- Prompts are small and reviewable; one concern per prompt.\n\n## Definition of done\n\n- [x] Tests pass locally\n- [x] No unrelated files changed\n- [x] Visible change verified in the browser\n'],
      ['design-tokens.md', 3.1, 3, '# Design tokens\n\nColors, spacing and radii are defined once in `src/styles/tokens.css` and switched with `data-theme`.\n\n| Token | Light | Dark |\n|---|---|---|\n| `--color-surface` | #ffffff | #16171a |\n| `--color-ink` | #1c1b19 | #f2efe9 |\n| `--color-accent` | #0ea5e9 | #38bdf8 |\n\n## Adding a token\n\nAdd it to both themes in the same change, then use it in components. Never reference a raw hex value.\n'],
      ['checkout-flow.md', 3.8, 9, '# Checkout flow\n\n1. Cart review\n2. Address (inline validation)\n3. Shipping method\n4. Payment (handled by the provider widget)\n5. Confirmation\n\nThe flow is covered end to end by `tests/checkout.spec.ts`.\n'],
    ],
    'acme-api': [
      ['architecture.md', 3.9, 3, '# Acme API architecture\n\nExpress + Postgres service exposing orders, customers, catalog and webhooks.\n\n## Request path\n\n`requestId` -> `rateLimit` -> auth -> route handler -> `pg` pool\n\n## Conventions\n\n- Validate every input with `zod`.\n- Errors are returned as `application/problem+json`.\n- List endpoints use cursor pagination (`?cursor=`, `?limit=`).\n'],
      ['api-style-guide.md', 3.0, 5, '# API style guide\n\n- Nouns, plural, lower-case: `/v1/orders`.\n- IDs are opaque strings.\n- Timestamps are ISO 8601 in UTC.\n- Idempotent writes accept an `Idempotency-Key` header.\n\n```http\nPOST /v1/orders\nIdempotency-Key: 6f0b7b6a-...\n```\n'],
      ['webhooks.md', 2.4, 8, '# Webhooks\n\nEvents are signed with HMAC-SHA256 (`X-Acme-Signature`). Delivery retries with exponential backoff: 10s, 1m, 10m, 1h, 6h.\n\nVerify the signature with a timing-safe compare before trusting the payload.\n'],
    ],
    'pocket-notes': [
      ['sync-design.md', 4.5, 4, '# Sync design\n\nPocket Notes is offline-first. Every edit is written locally, then queued for sync.\n\n## Conflicts\n\nA conflict exists when both sides changed after the last common revision. The app keeps both versions and shows a banner; the user chooses which to keep.\n\n## Open questions\n\n- How should diverging edits be shown side by side?\n- Should we merge at paragraph granularity?\n'],
      ['architecture.md', 3.2, 5, '# Architecture\n\nReact Native (Expo) app. SQLite for storage, a small sync queue, and a thin API client.\n\n- `src/db` - schema and queries\n- `src/sync` - queue, conflict detection\n- `src/screens` - note list and editor\n'],
      ['release-checklist.md', 1.6, 12, '# Release checklist\n\n- [x] Bump version\n- [x] Run the full test suite\n- [ ] Smoke test on a low-end Android device\n- [ ] Submit to TestFlight\n'],
    ],
  };
  const GLOBAL_DOCS = [
    ['orbit-workflow.md', 3.4, 4, '# Orbit workflow\n\n1. Draft a prompt (context, task, verification).\n2. Queue it; it lands on the Launchpad.\n3. Approve it. Orbit starts an agent in an isolated worktree.\n4. The agent works, commits and reports.\n5. Orbit verifies the commit and settles the outcome: Shipped, Partial or Failed.\n\nApproval is a human decision point.\n'],
    ['writing-good-prompts.md', 2.8, 9, '# Writing good prompts\n\n- One concern per prompt.\n- Name the files to read first.\n- State how to verify the change.\n- List the failure conditions.\n'],
    ['user-profile.md', 1.1, 20, '# Profile\n\nPrefers small, reviewable changes and plain-English summaries.\n'],
  ];
  const docEntry = (scope, slug, [name, kb, daysAgo]) => ({ name, path: name, absolutePath: scope === 'global' ? `C:\\Orbit\\global\\${name}` : `C:\\Projects\\${slug}\\context\\${name}`, size: Math.round(kb * 1024), lastModified: iso(60 * 24 * daysAgo), type: 'markdown', subDir: null });
  demo.route('GET', /^\/api\/context\/([a-z0-9-]+)$/, (ctx) => {
    const slug = ctx.match[1];
    if (slug === 'global' || !isSlug(slug)) return { project: [], global: [] };
    return { project: (DOCS[slug] || []).map((d) => docEntry('project', slug, d)), global: GLOBAL_DOCS.map((d) => docEntry('global', slug, d)) };
  });
  demo.route('GET', /^\/api\/context\/([a-z0-9-]+)\/file$/, (ctx) => {
    const slug = ctx.match[1];
    const path = (ctx.url && ctx.url.searchParams.get('path')) || '';
    const list = slug === 'global' ? GLOBAL_DOCS : (DOCS[slug] || []);
    const d = list.find((x) => x[0] === path);
    return d ? { path, content: d[3] } : notFound('Document not found');
  });

  const ROADMAP = {
    'acme-web': '# Acme Web roadmap\n\n## Phase 1 - Storefront foundations\n- [x] Product list and detail pages\n- [x] Cart with persistence\n- [x] Checkout form with inline validation\n- [x] Order history\n- [x] Avatar component for user lists\n\n## Phase 2 - Polish and performance\n- [x] Lazy-load product gallery images\n- [x] Skeleton loaders for the product grid\n- [ ] Dark-mode tokens for the settings sheet\n- [ ] Keyboard shortcuts on the product grid\n- [ ] Empty and error states for the wishlist\n\n## Phase 3 - Growth\n- [ ] Coupon stacking rules\n- [ ] Saved payment methods\n- [ ] Back-in-stock notifications\n- [ ] Gift cards\n- [ ] Loyalty points\n- [ ] Localized storefronts (DE, FR)\n',
    'acme-api': '# Acme API roadmap\n\n## Phase 1 - Core resources\n- [x] Orders, customers and catalog endpoints\n- [x] Idempotency keys on writes\n- [x] Structured problem+json errors\n\n## Phase 2 - Reliability\n- [x] Rate-limit the public search endpoint\n- [x] Webhook retries with exponential backoff\n- [ ] Cursor pagination on /v1/orders\n- [ ] Per-key usage metrics endpoint\n- [ ] ETag support for catalog reads\n\n## Phase 3 - Platform\n- [ ] Usage-based billing hooks\n- [ ] Audit log export\n- [ ] Sandbox environment\n- [ ] SDKs for TypeScript and Python\n- [ ] Public status page\n- [ ] Webhook replay tool\n',
    'pocket-notes': '# Pocket Notes roadmap\n\n## Phase 1 - Capture\n- [x] Note list and editor\n- [x] Pin notes to the top of the list\n- [x] Markdown preview toggle\n- [x] Attach photos from the camera roll\n\n## Phase 2 - Sync and trust\n- [x] Sync status indicator in the header\n- [x] Offline sync conflict banner\n- [ ] Swipe-to-archive on the note list\n- [ ] Conflict merge UI\n- [ ] Note templates for meeting notes\n\n## Phase 3 - Launch\n- [ ] Reduce cold-start time below 1.5 seconds\n- [ ] Onboarding walkthrough\n- [ ] App Store screenshots\n- [ ] Public beta\n- [ ] Crash reporting\n- [ ] Widget for quick capture\n',
  };
  demo.route('GET', /^\/context\/([a-z0-9-]+)\/roadmap$/, (ctx) => ROADMAP[ctx.match[1]] || notFound('No roadmap'));

  const REFERENCE = {
    'acme-web': '# Acme Web - reference\n\n## Capabilities\n\n### Storefront\nProduct listing with search, a product detail page with a lazy-loaded gallery, and skeleton loaders while data streams in.\n\n### Cart and checkout\nPersistent cart, coupon code field, inline address validation and a provider-hosted payment step.\n\n### Account area\nOrder history with pagination and status filters; a settings sheet with light and dark themes driven by design tokens.\n\n## Conventions\n- Components are presentational; data is fetched in server components.\n- Colors come from `tokens.css` only.\n',
    'acme-api': '# Acme API - reference\n\n## Capabilities\n\n### Orders\nCreate, list and fetch orders. Writes accept an `Idempotency-Key`.\n\n### Search\nPublic search endpoint protected by a token-bucket rate limiter (60 requests/minute/key) that returns `Retry-After` when exhausted.\n\n### Webhooks\nSigned deliveries with exponential backoff retries and a replay-safe event id.\n\n## Conventions\n- Validate with zod; errors are `problem+json`.\n- Request ids are attached by the `requestId` middleware.\n',
    'pocket-notes': '# Pocket Notes - reference\n\n## Capabilities\n\n### Notes\nFast list with pinning, markdown preview and photo attachments.\n\n### Sync\nOffline-first queue with conflict detection. A banner appears when both sides changed; merge UI is planned.\n\n## Conventions\n- Storage is SQLite; every write goes through the sync queue.\n',
  };
  demo.route('GET', /^\/api\/reference-curation\/detail$/, (ctx) => {
    const slug = (ctx.url && ctx.url.searchParams.get('project')) || 'acme-web';
    const done = Q.items.filter((r) => r.project === slug && r.section === 'history' && r.verdict === 'shipped').slice(0, 3);
    return { ok: true, project: slug, explanation: 'Orbit keeps a reviewed reference of what each project can do. New capabilities are proposed after a prompt ships and folded in on review.',
      referenceFile: `${slug}-reference-v3.md`, referencePath: `context/core/${slug}-reference-v3.md`, referenceContent: REFERENCE[slug] || '# Reference\n', deltaPath: `context/core/${slug}-reference-delta.md`,
      pendingCount: done.length, pendingCandidates: done.map((r, i) => ({ candidateId: `cand-${r.queueRowId}`, title: r.description, summary: r.reportSummary, state: 'provisional', promptNumber: r.promptNumber, firstSeenAt: r.completedAt, updatedAt: r.completedAt })),
      schedule: { enabled: true, intervalHours: 24, unreviewedThreshold: 5, lastRunAt: iso(60 * 7), lastSuccessAt: iso(60 * 7), lastReviewModel: 'gpt-6-luna', lastError: null, nextEligibleAt: iso(-60 * 17), pendingTrigger: null, runCount: 14 },
      lastSuccessAt: iso(60 * 7), lastRunAt: iso(60 * 7), lastError: null };
  });

  // ── wiki (findings) ────────────────────────────────────────────────────
  const FINDINGS = {
    'acme-web': [['constraint', 'confirmed', 'Colors must come from tokens.css, never raw hex values.', 'The design-token pass (#131) replaced hard-coded colors; new components that add raw values fail visual review.'], ['fact', 'confirmed', 'Cart state is persisted in localStorage and reconciled at checkout.', 'See src/lib/cart.ts; the server is the source of truth for prices.'], ['gotcha', 'confirmed', 'next/image requires explicit width and height for remote product photos.', 'Missing dimensions cause layout shift on the hero carousel.'], ['fact', 'lead', 'The account orders page paginates client-side after the first 20 rows.', 'Needs verification against the API cursor work.']],
    'acme-api': [['constraint', 'confirmed', 'Every write endpoint must accept an Idempotency-Key header.', 'Retried client requests would otherwise create duplicate orders.'], ['fact', 'confirmed', 'Rate limiting is per API key, falling back to IP.', 'Token bucket, 60 requests per minute; Retry-After is set on 429.'], ['gotcha', 'confirmed', 'Webhook signature checks must use a timing-safe comparison.', 'A plain string compare leaks timing information.'], ['fact', 'stale', 'Orders are paginated with offset/limit.', 'Superseded by cursor pagination work in progress.']],
    'pocket-notes': [['constraint', 'confirmed', 'Every local write goes through the sync queue.', 'Bypassing the queue loses edits made while offline.'], ['gotcha', 'confirmed', 'SQLite WAL mode migrations fail on Android API 28.', 'The migration test suite reports "database is locked" during the WAL switch.'], ['fact', 'confirmed', 'The conflict banner appears when both sides changed after the base revision.', 'See detectConflict in src/sync/conflicts.ts.']],
  };
  const findingRows = (slug) => (FINDINGS[slug] || []).map((f, i) => ({ id: U.hex(`${slug}-f${i}`, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*/, '$1-$2-$3-$4-$5'), project_id: slug, project: slug, assertion: f[2], detail: f[3], kind: f[0], scope: 'project', evidence: [{ kind: 'commit', ref: U.hex(`${slug}-e${i}`, 40) }], status: f[1], status_reason: null, origin_run: 120 - i * 7, origin_runner: 'claude', brief_count: 9 - i, cite_count: 4 - (i % 3), last_cited_run: 140 - i, last_briefed_at: iso(60 * (5 + i)), archived_at: null, created_at: iso(60 * 24 * (20 - i * 3)), updated_at: iso(60 * 24 * (2 + i)) }));
  demo.route('GET', /^\/api\/findings\/([a-z0-9-]+)$/, (ctx) => ({ project: ctx.match[1], findings: findingRows(ctx.match[1]), degraded: null,
    sync: { homeNodeId: cast.nodeId, lastRefreshedAt: iso(3), degraded: null, waitingToSync: 0, isHome: true },
    attention: { homeNode: cast.nodeId, counts: [], roster: [cast.nodeId], peerErrors: [], assignmentComplete: true, message: '' }, syncText: 'Up to date on this machine' }));
  demo.route('GET', /^\/api\/findings\/([a-z0-9-]+)\/pilot$/, (ctx) => {
    const rows = findingRows(ctx.match[1]);
    const by = (s) => rows.filter((r) => r.status === s).length;
    return { startDate: iso(60 * 24 * 30), modeCounts: { on: 41, off: 4, unavailable: 0, none: 0 }, unavailableReasons: [], unavailableByReason: [], totalRuns: 45, findingsRecorded: rows.length,
      findingsByStatus: { lead: by('lead'), confirmed: by('confirmed'), stale: by('stale'), retired: 0 }, briefingsWithAtLeastOneFinding: 37, citations: { real: 26, self: 3 },
      byRunner: [{ runner: 'claude', runs: 45, findings: rows.length, briefedRuns: 41, realCitations: 26, recordedRuns: 43, citeRatePercent: 63 }],
      goNoGo: { citedRate: { current: 63, threshold: 40, unit: 'percent', pass: true }, realCitation: { current: 26, threshold: 10, pass: true }, harmEvents: { current: 0, threshold: 0, pass: true }, growth: { current: rows.length, threshold: 3, unit: 'findings', pass: true }, medianTokens: { current: 820, threshold: 2000, pass: true }, repeatedInvestigation: { manual: true, label: 'Reviewed manually by the operator' } } };
  });
  demo.route('GET', /^\/api\/findings\/([a-z0-9-]+)\/activity$/, () => ({ project: 'demo', activity: [], hasMore: false }));
  demo.route('GET', /^\/api\/findings\/([a-z0-9-]+)\/curation$/, (ctx) => ({ project: ctx.match[1], gate: { due: false, counts: { dispatchedRuns: 6, findingChanges: 1, liveFindings: findingRows(ctx.match[1]).length, nearDuplicatePairs: 0 }, reason: 'insufficient_runs', maxFindings: 50, maxProposals: 5, costEstimateUsd: null, billingEnabled: true }, proposals: [], passes: [], disabledReason: null, operator: false }));

  // ── misc per-project panels ────────────────────────────────────────────
  // One open completion-integrity flag: Acme API #82 was reported Shipped, but the only commit tagged #82 touches
  // COMPLETION_LOG.md (a ghost ship, src/completion-integrity.js GHOST_SHIP). Completions > Flagged > Ghost Ship lists it.
  fx['GET /api/integrity-flags'] = () => {
    const row = (Q.olderRows['acme-api'] || []).find((r) => String(r.promptNumber) === '82');
    if (!row) return { ok: true, total: 0, bySeverity: { high: [], medium: [], low: [] } };
    const logOnly = U.hex('acme-api-82-log', 40);
    const flag = {
      id: 7101, queueRowId: row.queueRowId, promptNumber: '82', class: 'GHOST_SHIP', severity: 'high', posture: 'blocking',
      detail: 'Marked shipped, but every commit tagged #82 touches COMPLETION_LOG only — there is no code/work commit. Ghost ship.',
      evidence: { promptNumber: '82', attributedSource: 'commit-subject', logOnlyCommits: [{ hash: logOnly.slice(0, 12), message: 'docs: completion log for #82' }] },
      detectedAt: sqlTime(60 * 24 * 9), resolvedAt: null, triageText: null, triageAction: null, triageUnavailableUntil: null, triageAttempts: 0,
      triageFailedAt: null, triageFailureReason: null, project: 'acme-api', rowStatus: 'completed',
    };
    return { ok: true, total: 1, bySeverity: { high: [flag], medium: [], low: [] } };
  };
  fx['GET /api/integrity-overrides'] = { ok: true, overrides: [] };
  demo.route('GET', /^\/qa\/detail\/([a-z0-9-]+)\/([0-9a-z]+)$/, () => ({ detail: null, enabled_date: sqlTime(60 * 24 * 30) }));
  demo.route('GET', /^\/release\/config\/([a-z0-9-]+)$/, (ctx) => ({ enabled: false, reason: 'missing', config: null, slug: ctx.match[1], vaultEntries: [] }));
  demo.route('GET', /^\/release\/builds\/([a-z0-9-]+)$/, () => ({ ok: true, builds: [] }));
  demo.route('GET', /^\/release\/(version|intents)\/([a-z0-9-]+)$/, () => ({ ok: true, version: null, intents: [] }));
  demo.route('GET', /^\/api\/deploy\/auto-discover\/([a-z0-9-]+)$/, () => ({ vercel: null, railway: null }));
  demo.route('GET', /^\/api\/projects\/([a-z0-9-]+)\/mobile-builds$/, () => []);
  demo.route('GET', /^\/api\/projects\/([a-z0-9-]+)\/slot-capacity$/, (ctx) => {
    const slug = ctx.match[1];
    const running = Q.items.find((r) => r.project === slug && r.section === 'running');
    const slot = (n) => {
      const busy = running && n === 1;
      return { slotId: n, displayState: busy ? 'in_use' : 'available', poolState: busy ? 'owned' : 'available', lifecycleState: busy ? 'running' : null,
        currentOwner: busy ? { promptNumber: running.promptNumber, queueRowId: running.queueRowId, text: `#${running.promptNumber} ${running.description}` } : null,
        previousOwner: null, launchAttemptId: null, launchAttemptState: null, launchState: busy ? 'accepted' : null, launchStage: busy ? 'registered_running' : null,
        nextRetryAt: null, repairClaimed: false, model: busy ? running.model : null, provider: busy ? 'anthropic' : null,
        agentProcess: busy ? { pid: running.liveProcess.pid, startedAt: running.startedAt, identity: 'claude', alive: true } : null, holderProcesses: [], holderProcessStatus: 'clear',
        worktreePath: `C:\\Projects\\${slug}\\.worktrees\\slot-${n}`, runBranch: busy ? `orbit/run-q${running.queueRowId}` : null, lastActivity: iso(busy ? 0 : 30),
        lease: { state: busy ? 'armed' : 'idle', armedAt: busy ? running.startedAt : null, expiresAt: null }, cleanupError: null, provisioningError: null, blockingReason: null,
        occupiesSlot: !!busy, preventsLaunch: false, links: {}, safeLinks: {}, readOnly: true, forceReleaseAvailable: false, forceReleaseReason: 'Read-only in the demo', currentForOwner: !!busy,
        recentlyReleasedQueueRowId: null, statusKey: busy ? 'running' : 'available', statusLabel: busy ? 'running' : 'available', statusInProgress: !!busy, statusNeedsAttention: false,
        stripSegment: busy ? 'in-use' : 'available', truthfulLaunchStageLabel: null, cardMustNotSayAgentRunning: !busy, cardBadge: null };
    };
    const slots = [1, 2, 3].map(slot);
    return { ok: true, project: slug, visible: true, dependencyMode: 'pool', configuredSlotCount: 3, slots,
      strip: { label: 'Slots', text: running ? '1 of 3 slots in use' : '0 of 3 slots in use', slots: slots.map((s) => ({ slotId: s.slotId, displayState: s.displayState, summary: s.statusLabel, ownerText: s.currentOwner ? s.currentOwner.text : '', blockingReason: null })) },
      occupancy: { configured: 3, occupied: running ? 1 : 0, available: running ? 2 : 3, runningQueueCards: running ? 1 : 0, runningCardsAreNotCapacity: false },
      readOnly: true, forceReleaseAvailable: false, generatedAt: iso(0), revision: `r${S.queue.dataVersion}` };
  });
  demo.route('GET', /^\/api\/prompts\/(\d+)\/move-targets$/, () => ({ ok: true, targets: [], currentNodeId: cast.nodeId }));
  fx['GET /api/settings/local-models'] = { ok: true, models: [], available: false };

  // ══════════════════════════════════════════════════════════════════════
  // Settings panels (read-only in the demo; writes get the "Simulated" toast)
  // ══════════════════════════════════════════════════════════════════════
  const harness = (id, label, status, extra = {}) => ({ id, label, status, supportedProviders: extra.providers || [], supportedModels: [], version: extra.version || null, installationSource: extra.source || null,
    executable: extra.exe || null, authMethod: extra.auth || 'Harness managed', permissionPosture: 'Harness managed', reason: extra.reason || null,
    capabilities: { queuedHeadless: status === 'Ready', pty: status === 'Ready', shell: status === 'Ready', mcp: status === 'Ready', worktrees: status === 'Ready', streaming: status === 'Ready' } });
  fx['GET /api/settings/agent-harnesses'] = { harnesses: [
    harness('claude', 'Claude Code', 'Ready', { providers: ['anthropic'], version: '2.1.4', source: 'npm global', exe: 'claude', auth: 'Subscription sign-in' }),
    harness('codex', 'Codex CLI', 'Ready', { providers: ['openai'], version: '0.52.0', source: 'npm global', exe: 'codex', auth: 'Subscription sign-in' }),
    harness('opencode', 'OpenCode', 'Not installed', { providers: ['anthropic', 'openai'], reason: 'OpenCode was not found on this computer.' }),
  ], defaults: { anthropic: 'claude', openai: 'codex' } };
  fx['GET /api/settings/agent-harness/diagnostics'] = { harnesses: {
    claude: { effectiveHarnessPosture: 'workspace-write', shellAvailable: true, writesAvailable: true, preflightResult: 'passed', blockingRuleSource: null, invocationMode: 'queued headless' },
    codex: { effectiveHarnessPosture: 'workspace-write', shellAvailable: true, writesAvailable: true, preflightResult: 'passed', blockingRuleSource: null, invocationMode: 'queued headless' },
  } };
  fx['GET /config/model-tier-profiles'] = { profiles: [{ id: 1, name: 'Balanced', config: {}, createdAt: iso(60 * 24 * 20), updatedAt: iso(60 * 24 * 3) }] };
  fx['GET /api/settings/google-cli/health-status'] = { healthy: false, checkedAt: iso(30), reason: 'not_configured' };
  fx['GET /vault'] = [];
  fx['GET /api/vault/safety-checks'] = { checks: [], ok: true };
  fx['GET /api/vault/backups'] = { backups: [], history: [] };
  // ══════════════════════════════════════════════════════════════════════
  // iframe documents
  // ══════════════════════════════════════════════════════════════════════
  const pageCss = `:root{--bg:#f7f1e6;--card:#fffaf2;--ink:#2b2118;--mute:#857765;--line:#e6dac5;--acc:#8d4b00;--ok:#2e7d4f;--warn:#b7791f;--bad:#b23a30}
    *{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 'Inter','Geist',system-ui,-apple-system,'Segoe UI',sans-serif}
    a{color:var(--acc)}h1{font-size:20px;margin:0}h2{font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--mute);margin:22px 0 8px}
    .wrap{max-width:1040px;margin:0 auto;padding:22px 26px 40px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px}
    .row{display:flex;align-items:center;gap:12px;padding:11px 14px;border-bottom:1px solid var(--line);cursor:pointer}.row:last-child{border-bottom:0}.row:hover{background:#fff3df}
    .pill{font-size:10.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;padding:2px 8px;border-radius:999px;border:1px solid}
    .ok{color:var(--ok);border-color:#b9dcc6;background:#ecf7f0}.warn{color:var(--warn);border-color:#ecd7a6;background:#fdf5e0}.bad{color:var(--bad);border-color:#ebc0bb;background:#fdecea}
    .mono{font-family:ui-monospace,'Cascadia Mono',Consolas,monospace;font-size:12px}.mute{color:var(--mute)}.grow{flex:1;min-width:0}.t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`;
  const projectFromUrl = (u) => (u.pathname.match(/^\/projects\/([^/]+)\/diary/) || [])[1];
  const runsFor = (slug) => {
    const rows = [...Q.items.filter((r) => r.project === slug && r.section !== 'approval'), ...(Q.olderRows[slug] || [])]
      .sort((a, b) => Number(b.promptNumber) - Number(a.promptNumber)).slice(0, 14);
    return rows;
  };
  const STEPS = ['Read the files named in the prompt', 'Plan the change', 'Edit source files', 'Update the tests', 'Run the test suite', 'Verify the result', 'Commit and report'];
  demo.page((u) => /^\/projects\/[^/]+\/diary\/?$/.test(u.pathname), (u) => {
    const slug = projectFromUrl(u);
    const p = cast.bySlug[slug];
    if (!p) return `<!doctype html><meta charset=utf-8><body style="font:14px system-ui;padding:24px">No diary for this project.`;
    const runs = runsFor(slug);
    const badge = (r) => r.section === 'running' ? '<span class="pill warn">Running</span>' : r.verdict === 'shipped' ? '<span class="pill ok">Shipped</span>' : r.verdict === 'partial' ? '<span class="pill warn">Partial</span>' : '<span class="pill bad">Failed</span>';
    const dur = (r) => { const s = r.elapsed || 0; return s ? `${Math.floor(s / 60)}m ${s % 60}s` : '-'; };
    const when = (r) => new Date(parseT(r.completedAt || r.startedAt || r.createdAt)).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const detail = (r) => `<section id="r${r.promptNumber}" class="run" hidden><a href="#" class="back">&larr; All runs</a>
      <div style="display:flex;align-items:center;gap:12px;margin:10px 0 4px"><h1>#${r.promptNumber} ${esc(r.description)}</h1>${badge(r)}</div>
      <div class="mute">${esc(p.project)} &middot; ${esc(r.model || 'claude-sonnet-5-5')} &middot; ${dur(r)} &middot; ${when(r)}</div>
      <h2>Summary</h2><div class="card" style="padding:14px 16px">${esc(r.reportSummary || 'Run in progress. The diary fills in as the agent works.')}</div>
      <h2>Timeline</h2><div class="card">${STEPS.map((s, i) => `<div class="row" style="cursor:default"><span class="mono mute" style="width:54px">+${String(Math.round((i + 1) * (r.elapsed || 600) / STEPS.length / 60)).padStart(2, '0')}m</span><span class="grow">${esc(s)}</span><span class="mono mute">${i === 4 ? '12 passed' : i === 6 && r.commit ? esc(r.commit.slice(0, 7)) : ''}</span></div>`).join('')}</div>
      <h2>Files changed</h2><div class="card">${(r.changedFiles || FILES_FOR(slug)).map((f) => `<div class="row" style="cursor:default"><span class="mono grow t">${esc(f)}</span><span class="mono mute">+${12 + f.length % 30} -${2 + f.length % 7}</span></div>`).join('')}</div></section>`;
    return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(p.project)} run diary</title><style>${pageCss}</style></head><body><div class="wrap">
      <section id="index"><h1>${esc(p.project)} &middot; run diaries</h1><div class="mute" style="margin-top:2px">Every agent run is recorded: what it read, what it changed and how it verified the result.</div>
      <h2>Recent runs</h2><div class="card">${runs.map((r) => `<div class="row" data-run="${r.promptNumber}"><span class="mono mute" style="width:48px">#${r.promptNumber}</span><span class="grow t">${esc(r.description)}</span>${badge(r)}<span class="mono mute" style="width:64px;text-align:right">${dur(r)}</span><span class="mute" style="width:118px;text-align:right">${when(r)}</span></div>`).join('')}</div></section>
      ${runs.map(detail).join('')}</div>
      <script>(function(){var idx=document.getElementById('index');function show(id){idx.hidden=!!id;document.querySelectorAll('.run').forEach(function(s){s.hidden=s.id!=='r'+id});window.scrollTo(0,0)}
      document.addEventListener('click',function(e){var row=e.target.closest('[data-run]');if(row){show(row.getAttribute('data-run'));return}if(e.target.closest('.back')){e.preventDefault();show(null)}});})();<\/script></body></html>`;
  });
  // Planetarium: a clean empty state (the star-map app is not part of the demo).
  demo.page((u) => /^\/planetarium\/?$/.test(u.pathname), () => `<!doctype html><html><head><meta charset="utf-8"><title>Planetarium</title><style>
    html,body{height:100%;margin:0;background:radial-gradient(ellipse at 50% 120%,#1b2a4a 0%,#0b1020 55%,#05070f 100%);color:#cfd8ee;font:14px/1.5 'Inter',system-ui,sans-serif}
    .c{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;text-align:center;padding:24px}
    .orb{width:74px;height:74px;border-radius:50%;background:radial-gradient(circle at 32% 30%,#ffe3a8,#e9972f 55%,#7a3b08);box-shadow:0 0 60px rgba(233,151,47,.45)}
    h1{margin:6px 0 0;font-size:20px;letter-spacing:.18em;text-transform:uppercase;font-weight:700}p{margin:0;max-width:380px;color:#8f9cc0}
    .s{position:absolute;width:2px;height:2px;background:#fff;border-radius:50%;opacity:.7}</style></head><body>
    ${Array.from({ length: 46 }, (_, i) => `<i class="s" style="left:${(i * 37) % 100}%;top:${(i * 53) % 100}%;opacity:${0.25 + ((i * 7) % 6) / 10}"></i>`).join('')}
    <div class="c"><div class="orb"></div><h1>Planetarium</h1><p>A living star map of your studio, with every project as a world. It is not part of this demo.</p></div></body></html>`);  const FILES_FOR = (slug) => ({ 'acme-web': ['src/components/Avatar.tsx', 'src/components/UserList.tsx', 'tests/avatar.spec.ts'], 'acme-api': ['src/routes/search.ts', 'src/middleware/rateLimit.ts', 'test/search.test.ts'], 'pocket-notes': ['src/components/SyncBanner.tsx', 'src/sync/conflicts.ts', '__tests__/sync.test.ts'] }[slug] || []);
})();
