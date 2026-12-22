// Orbit demo mode — Coordinator mode fixtures + scenes. Owner: features workstream.
//
// One coordinator job decomposes a task into subtasks that run in parallel in their own worktrees; the dashboard
// (src/modules/coordinator.js) polls /coordinators, /coordinators/:id and streams each subtask's terminal over
// /coordinators/:id/subtasks/:subtaskId/stream (an EventSource, driven here through __demo.sse.emit).
//
// State lives in __demo.state.coord. Jobs (all synthetic):
//   #12  acme-web   "Team directory: paginated users and settings form migration"   running (the hero job)
//   #13  acme-api   "Guard order and webhook routes with RateLimiter"               running (second tab)
//   #14  pocket-notes "Swipe-to-archive with undo and offline queue"                plan review (hidden until a scene shows it)
//
// Scenes: coordinator (running, 2 done / 2 running / 1 waiting), coordinator-live (progresses to Ready to merge on its own),
// coordinator-plan (Plan Review with the advisor diff), coordinator-merge (Ready to merge), coordinator-decompose
// (the Auto-Decompose modal producing a plan). Visitors who open Coordinator mode on their own get a slow version of the
// live run (never with ?autoplay=0).
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo) return;
  const S = demo.state;
  const fx = demo.fixtures;
  const U = S.util || { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), hex: (seed, len = 40) => String(seed).padEnd(len, '0').slice(0, len) };
  const sleep = U.sleep;
  const params = new URLSearchParams(location.search);
  const FROZEN = params.get('autoplay') === '0';
  const MIN = 60000;
  const isoAt = (ms) => (ms == null ? null : new Date(ms).toISOString());
  const hex = (seed, len) => (U.hex ? U.hex(seed, len) : String(seed));

  // ── terminal text (the runner's own look: coral bullets, grey results, green/red diffs) ──
  const R = '\x1b[0m', B = '\x1b[1m', D = '\x1b[2m';
  const CORAL = '\x1b[38;2;217;119;87m', GREEN = '\x1b[38;2;78;186;101m', RED = '\x1b[38;2;255;107;128m', GRAY = '\x1b[38;2;136;136;136m', CYAN = '\x1b[38;2;86;182;194m';
  const wrapText = (t, w) => { const out = []; let cur = ''; for (const wd of t.split(' ')) { if ((cur + ' ' + wd).trim().length > w) { out.push(cur); cur = wd; } else cur = (cur + ' ' + wd).trim(); } if (cur) out.push(cur); return out; };
  // The embedded terminal keeps xterm's 80 columns, so every scripted line stays under ~76 visible characters.
  const say = (t) => wrapText(t, 72).map((ln, i) => (i === 0 ? `${CORAL}●${R} ${ln}` : `  ${ln}`)).join('\r\n');
  const tool = (name, arg) => `${CORAL}●${R} ${B}${name}${R}${D}(${arg})${R}`;
  const res = (t) => `  ${GRAY}⎿${R}  ${t}`;
  const add = (n, t) => `      ${GRAY}${String(n).padStart(3)}${R} ${GREEN}+ ${t}${R}`;
  const del = (n, t) => `      ${GRAY}${String(n).padStart(3)}${R} ${RED}- ${t}${R}`;
  const ok = (t) => `    ${GREEN}✓${R} ${t}`;
  const dim = (t) => `    ${GRAY}${t}${R}`;
  const blank = '';
  const OUT = {
    // ── J12 · S3 Wire UserList to the paginated endpoint ──
    1203: {
      init: [
        say('Wiring UserList to the paginated endpoint. Reading the new hook and the component first.'),
        tool('Read', 'src/features/users/useUsers.ts'), res('Read 34 lines'),
        tool('Read', 'src/components/UserList.tsx'), res('Read 118 lines'),
        say('useUsers returns pages, so UserList needs a sentinel row and infinite loading instead of one big map.'),
        tool('Update', 'src/components/UserList.tsx'), res('Updated with 14 additions and 5 removals'),
        del(16, 'export function UserList({ users, onSelect }: UserListProps) {'),
        add(16, 'export function UserList({ onSelect }: UserListProps) {'),
        add(17, 'const { data, fetchNextPage, hasNextPage } = useUsers();'),
        add(18, 'const { ref, inView } = useInView();'),
      ],
      more: [
        [add(19, 'useEffect(() => { if (inView) fetchNextPage(); }, [inView]);')],
        [tool('Update', 'src/pages/admin/users.tsx'), res('Updated with 6 additions and 3 removals')],
        [say('Both call sites compile. Running the UserList tests.'), tool('Bash', 'npm test -- UserList')],
        [dim('> vitest run UserList'), blank],
        [ok('renders rows from the first page (24ms)'), ok('loads the next page when the sentinel is visible (31ms)')],
        [ok('keeps selection while pages append (18ms)'), dim('Tests  3 passed (3)')],
      ],
    },
    // ── J12 · S4 Migrate settings forms to react-hook-form ──
    1204: {
      init: [
        say('Moving the settings forms to react-hook-form so validation lives in one place.'),
        tool('Read', 'src/components/settings/SettingsSheet.tsx'), res('Read 184 lines'),
        tool('Read', 'src/store/settingsStore.ts'), res('Read 71 lines'),
        say('Each section keeps its own useState today. I will lift them into one form and keep the store as the single writer.'),
        tool('Update', 'src/components/settings/SettingsSheet.tsx'), res('Updated with 38 additions and 41 removals'),
        tool('Update', 'src/components/settings/ProfileForm.tsx'), res('Updated with 22 additions and 17 removals'),
        tool('Bash', 'npm test -- SettingsSheet'),
      ],
      more: [
        [dim('> vitest run SettingsSheet'), blank],
        [ok('renders every section (31ms)'), ok('validates the email field (14ms)')],
        [ok('saves through settingsStore (22ms)'), dim('Tests  3 passed (3)')],
        [say('All green. Committing the form migration.')],
      ],
    },
    // ── J12 · S5 Refresh unit tests and snapshots ──
    1205: {
      init: [say('Both feature branches are merged into the phase. Refreshing the affected tests and snapshots.'), tool('Bash', 'npm test -- -u UserList SettingsSheet')],
      more: [
        [dim('> vitest run -u UserList SettingsSheet'), blank],
        [ok('UserList (3)'), ok('SettingsSheet (3)')],
        [dim('3 snapshots updated'), dim('Tests  6 passed (6)')],
        [say('Snapshots refreshed. Committing.')],
      ],
    },
    // ── J13 · S2 Guard createOrder and handleWebhook ──
    1302: {
      init: [
        say('Guarding the two write routes with RateLimiter.consume, using the limits S1 added.'),
        tool('Read', 'src/routes/orders.ts'), res('Read 142 lines'),
        tool('Read', 'src/middleware/RateLimiter.ts'), res('Read 96 lines'),
        say('createOrder already has the auth middleware; the limiter goes right after it so anonymous traffic is cut first.'),
        tool('Update', 'src/routes/orders.ts'), res('Updated with 9 additions and 1 removal'),
        add(44, "router.post('/v1/orders', auth, limit('orders'), createOrder);"),
        tool('Update', 'src/routes/webhooks.ts'), res('Updated with 7 additions and 0 removals'),
        tool('Bash', 'npm test -- orders webhooks'),
      ],
      more: [
        [dim('> vitest run orders webhooks'), blank],
        [ok('POST /v1/orders accepts a normal burst (41ms)'), ok('POST /v1/orders returns 429 over the limit (37ms)')],
        [ok('webhook retries are not counted twice (29ms)')],
        [dim('Tests  7 passed (7)')],
      ],
    },
    // ── J13 · S3 Return Retry-After and a typed 429 body ──
    1303: {
      init: [
        say('Adding Retry-After and a typed 429 body so the web client can back off properly.'),
        tool('Read', 'src/middleware/rateLimit.ts'), res('Read 58 lines'),
        tool('Update', 'src/lib/errors.ts'), res('Updated with 18 additions and 2 removals'),
        add(31, 'export class RateLimitedError extends ApiError {'),
        add(32, '  constructor(readonly retryAfterSec: number) {'),
        add(33, "    super(429, 'rate_limited');"),
      ],
      more: [
        [tool('Update', 'src/middleware/rateLimit.ts'), res('Updated with 11 additions and 3 removals')],
        [say('Header and body are both covered. Running the middleware tests.'), tool('Bash', 'npm test -- rateLimit')],
        [ok('sets Retry-After on 429 (12ms)'), ok('body matches the error schema (9ms)')],
      ],
    },
    // ── J13 · S4 (starts later) ──
    1304: {
      init: [say('Limits are live on the routes. Documenting them in the OpenAPI spec and the rate-limit guide.'), tool('Read', 'openapi/orders.yaml'), res('Read 211 lines')],
      more: [[tool('Update', 'openapi/orders.yaml'), res('Updated with 24 additions and 0 removals')], [tool('Update', 'docs/api/rate-limits.md'), res('Updated with 31 additions and 4 removals')]],
    },
    // ── J14 (after plan approval) ──
    1401: { init: [say('Adding archive and unarchive to NoteRepository, backed by an archivedAt column.'), tool('Read', 'src/data/NoteRepository.ts'), res('Read 88 lines')], more: [[tool('Update', 'src/data/NoteRepository.ts'), res('Updated with 21 additions and 0 removals')]] },
    1402: { init: [say('Building the swipe gesture on SwipeableNoteRow with a haptic tick at the threshold.'), tool('Read', 'src/components/SwipeableNoteRow.tsx'), res('Read 64 lines')], more: [[tool('Update', 'src/components/SwipeableNoteRow.tsx'), res('Updated with 33 additions and 6 removals')]] },
  };
  const FILLER = [
    [dim('running type check...')], [ok('tsc --noEmit (0 errors)')], [say('Looks good. Preparing the commit.')],
  ];

  // ── jobs ────────────────────────────────────────────────────────────────
  const COMPLEXITY_MODEL = { low: 'claude-haiku-4-5', medium: 'claude-sonnet-5-5', high: 'claude-opus-5-5' };
  // Subtasks are ordinary queue rows, so each one runs on whichever agent its model routes to: one job mixes
  // Claude Code, Codex (gpt-*), Grok (grok-*) and Antigravity (gemini-*). Ids from src/model-registry.js.
  const SUBTASK_MODEL = {
    1201: 'gpt-5.6-sol', 1202: 'claude-sonnet-5-5', 1203: 'claude-opus-5-5', 1204: 'gemini-3.1-pro', 1205: 'grok-build-0.1',
    1301: 'grok-build-0.1', 1302: 'gpt-5.6-sol', 1303: 'claude-sonnet-5-5', 1304: 'gemini-3.8-flash',
    1401: 'gpt-5.6-sol', 1402: 'claude-opus-5-5', 1403: 'grok-build-0.1', 1404: 'gemini-3.1-pro',
  };
  const prompt = (title, cx, lines) => `[Orbit] Prompt — ${title}\ncomplexity: ${cx}\n\n## Context\n${lines[0]}\n\n## Task\n${lines[1]}\n\n## Verification\n${lines[2]}\n\n## FAILURE CONDITIONS\n- Touching files outside the listed scope.\n- Leaving tests failing or skipped.`;

  function makeJobs() {
    const now = Date.now();
    const sub = (job, n, o) => ({
      id: job * 100 + n, n, title: o.title, phase: o.phase, complexity: o.cx, model: o.model !== undefined ? o.model : SUBTASK_MODEL[job * 100 + n] || COMPLEXITY_MODEL[o.cx],
      files: o.files, deps: o.deps || [], status: o.status || 'pending', startedMs: o.start != null ? now - o.start * MIN : null,
      completedMs: o.done != null ? now - o.done * MIN : null, step: o.step || '', ins: o.ins || 0, del: o.del || 0, filesChanged: o.fc || 0,
      prompt: prompt(o.title, o.cx, o.p), desc: o.p[1],
    });
    const j12 = {
      id: 12, project: 'acme-web', title: 'Team directory: paginated users and settings form migration', status: 'executing', maxParallel: 3,
      createdMs: now - 14 * MIN, startedMs: now - 11 * MIN, updatedMs: now, branch: 'coord/12/integration',
      shared: 'Next.js app router, React Query for data, Vitest and Testing Library. Use the tokens in src/styles, never hard-coded colors. Keep each subtask under 400 changed lines.',
      cost: { total: 2.31, text: '2 subtasks -> Claude Code, 1 -> Codex, 1 -> Antigravity, 1 -> Grok' }, qa: null,
      subs: [
        sub(12, 1, { title: 'Add useUsers hook with cursor pagination', phase: 1, cx: 'medium', files: ['src/features/users/useUsers.ts', 'src/lib/api/fetchWithRetry.ts'], status: 'completed', start: 11, done: 7, ins: 86, del: 12, fc: 2, p: ['The users table is an unpaginated array today.', 'Add a useUsers hook over GET /api/users with cursor pagination.', 'npm test -- useUsers passes.'] }),
        sub(12, 2, { title: 'Build UserDirectory table with virtualized rows', phase: 1, cx: 'medium', files: ['src/components/UserDirectory.tsx', 'src/components/UserListRow.tsx', 'src/components/UserDirectory.test.tsx'], status: 'completed', start: 11, done: 5, ins: 188, del: 4, fc: 3, p: ['Admin accounts can have thousands of users.', 'Create UserDirectory with react-window rows built from UserListRow.', 'npm test -- UserDirectory passes.'] }),
        sub(12, 3, { title: 'Wire UserList to the paginated endpoint', phase: 2, cx: 'high', files: ['src/components/UserList.tsx', 'src/pages/admin/users.tsx'], deps: [1201, 1202], status: 'running', start: 4, step: 'editing src/components/UserList.tsx', p: ['useUsers and UserDirectory are merged into the phase.', 'Switch UserList and the admin page to the paginated hook with a sentinel row.', 'npm test -- UserList passes.'] }),
        sub(12, 4, { title: 'Migrate settings forms to react-hook-form', phase: 2, cx: 'medium', files: ['src/components/settings/SettingsSheet.tsx', 'src/components/settings/ProfileForm.tsx', 'src/store/settingsStore.ts'], status: 'running', start: 4, step: 'running tests: SettingsSheet', p: ['Each settings section keeps its own useState.', 'Lift them into one react-hook-form instance and keep the store as the single writer.', 'npm test -- SettingsSheet passes.'] }),
        sub(12, 5, { title: 'Refresh unit tests and snapshots', phase: 3, cx: 'low', files: ['src/components/UserList.test.tsx', 'src/components/settings/SettingsSheet.test.tsx'], deps: [1203, 1204], p: ['Phases 1 and 2 changed several components.', 'Update the affected tests and snapshots.', 'The full suite passes.'] }),
      ],
    };
    const j13 = {
      id: 13, project: 'acme-api', title: 'Guard order and webhook routes with RateLimiter', status: 'executing', maxParallel: 3,
      createdMs: now - 11 * MIN, startedMs: now - 9 * MIN, updatedMs: now - 2000, branch: 'coord/13/integration',
      shared: 'Express + Postgres. Limits live in config/rateLimits.json. Every 429 must carry Retry-After. Routes never talk to Redis directly.',
      cost: { total: 1.74, text: '1 subtask -> Codex, 1 -> Claude Code, 1 -> Grok, 1 -> Antigravity' }, qa: null,
      subs: [
        sub(13, 1, { title: 'Add per-route limits to rateLimits.json', phase: 1, cx: 'low', files: ['config/rateLimits.json', 'src/middleware/rateLimit.ts'], status: 'completed', start: 9, done: 7, ins: 41, del: 6, fc: 2, p: ['Limits are hard-coded per middleware.', 'Move them into config/rateLimits.json keyed by route.', 'Config loads in the existing test.'] }),
        sub(13, 2, { title: 'Guard createOrder and handleWebhook with RateLimiter.consume', phase: 2, cx: 'high', files: ['src/routes/orders.ts', 'src/routes/webhooks.ts'], deps: [1301], status: 'running', start: 7, step: 'running tests: orders, webhooks', p: ['Order creation and payment webhooks are unprotected.', 'Apply RateLimiter.consume to both routes using the config keys from S1.', 'orders and webhooks tests pass.'] }),
        sub(13, 3, { title: 'Return Retry-After and a typed 429 body', phase: 2, cx: 'medium', files: ['src/middleware/rateLimit.ts', 'src/lib/errors.ts'], deps: [1301], status: 'running', start: 7, step: 'editing src/lib/errors.ts', p: ['Clients retry blindly on 429.', 'Add Retry-After and a typed RateLimitedError body.', 'rateLimit tests pass.'] }),
        sub(13, 4, { title: 'Document limits in the OpenAPI spec', phase: 3, cx: 'low', files: ['openapi/orders.yaml', 'docs/api/rate-limits.md'], deps: [1302, 1303], p: ['The limits are undocumented.', 'Describe the 429 response and each route limit.', 'The OpenAPI lint passes.'] }),
      ],
    };
    const j14 = {
      id: 14, project: 'pocket-notes', title: 'Swipe-to-archive with undo and offline queue', status: 'pending_gate1', maxParallel: 3, hidden: true,
      createdMs: now - 2 * MIN, startedMs: null, updatedMs: now - 20000, branch: 'coord/14/integration',
      shared: 'React Native, offline-first: the local database is the source of truth. Haptics through the shared useHaptics hook. No new dependencies.',
      cost: { total: 1.62, text: '1 subtask -> Codex, 1 -> Claude Code, 1 -> Grok, 1 -> Antigravity' }, qa: null, advisor: true,
      subs: [
        sub(14, 1, { title: 'Add archive and unarchive to NoteRepository', phase: 1, cx: 'medium', files: ['src/data/NoteRepository.ts', 'src/data/migrations/004_archivedAt.ts'], p: ['Notes can only be deleted today.', 'Add archive and unarchive backed by an archivedAt column and a migration.', 'Repository tests pass.'] }),
        sub(14, 2, { title: 'Swipe gesture on SwipeableNoteRow with haptics', phase: 1, cx: 'high', files: ['src/components/SwipeableNoteRow.tsx', 'src/hooks/useHaptics.ts'], p: ['The list row has no swipe actions.', 'Add a swipe-to-archive gesture with a haptic tick at the threshold.', 'Component tests pass on both platforms.'] }),
        sub(14, 3, { title: 'Undo toast with a five second window', phase: 2, cx: 'low', files: ['src/components/UndoToast.tsx', 'src/hooks/useNotes.ts'], deps: [1401, 1402], p: ['Archiving needs an undo.', 'Show a toast for five seconds that calls unarchive.', 'Toast tests pass.'] }),
        sub(14, 4, { title: 'Offline queue test for archive and unarchive', phase: 2, cx: 'medium', files: ['src/sync/SyncEngine.test.ts'], deps: [1401], p: ['Archives made offline must sync later without conflicts.', 'Add tests that archive while offline and reconcile on reconnect.', 'The sync tests pass.'] }),
      ],
    };
    return [j12, j13, j14];
  }

  const CO = (S.coord = S.coord || {});
  CO.jobs = makeJobs();
  CO.timers = [];
  CO.live = null;

  // ── serialisation (what GET /coordinators[/:id] returns) ────────────────
  const pubSub = (job, s) => ({
    id: s.id, coordinator_id: job.id, title: s.title, prompt: s.prompt, description: s.desc || '', worktree: `coord/${job.id}/sub/s${s.n}`, phase: s.phase, status: s.status,
    commit_hash: s.status === 'completed' ? hex(`${job.id}-${s.id}`, 40) : null, queue_entry_id: 9200 + s.id % 100,
    created_at: isoAt(job.createdMs), updated_at: isoAt(s.completedMs || s.startedMs || job.createdMs), error_message: s.error || null,
    started_at: isoAt(s.startedMs), completed_at: isoAt(s.completedMs), qa_status: s.status === 'completed' ? 'passed' : null,
    files_touched: s.files, depends_on: s.deps, claims: null, verification: null, complexity: s.complexity, model: s.model, retry_count: s.retries || 0,
    unstarted_launch_count: 0, conflicts: [], step: s.step || '', insertions: s.ins, deletions: s.del, files_changed: s.filesChanged || s.files.length,
  });
  const advisorBlob = (job) => {
    const raw = job.subs.slice(0, 3).map((s) => ({ title: s.title, phase: s.phase, complexity: s.complexity, model: s.model, files_touched: s.files, depends_on: [], prompt: s.prompt }));
    raw[1] = { ...raw[1], title: 'Swipe-to-archive on the note list with undo', complexity: 'high', model: 'claude-opus-5-5', files_touched: ['src/components/SwipeableNoteRow.tsx', 'src/components/UndoToast.tsx', 'src/hooks/useNotes.ts'], prompt: raw[1].prompt.replace('Add a swipe-to-archive gesture with a haptic tick at the threshold.', 'Add swipe-to-archive with an undo toast.') };
    raw[2] = { title: 'Wire archive into useNotes', phase: 2, complexity: 'medium', model: 'claude-sonnet-5-5', files_touched: ['src/hooks/useNotes.ts'], depends_on: [], prompt: 'Expose archive from useNotes.' };
    return {
      applied: true, model: 'claude-opus-5', costUSD: 0.0214,
      summary: 'Split the swipe gesture from the undo toast and added the offline-queue test the first plan skipped.',
      changes: ['Split the gesture and the undo toast into separate subtasks', 'Added an explicit offline-queue test (S4)', 'Lowered the toast to a Low-tier subtask: it is one component'],
      raw: { shared_context: 'React Native, offline-first. Haptics through useHaptics.', subtasks: raw },
    };
  };
  const costProjection = (job) => ({
    kind: 'projection', exact: false, label: 'Estimate from current routing', totalUSD: job.cost.total, formattedTotal: `$${job.cost.total.toFixed(2)}`, subtaskCount: job.subs.length,
    tokenEstimate: { inputTokensPerSubtask: 42000, outputTokensPerSubtask: 9000, totalTokensPerSubtask: 51000, totalInputTokens: 42000 * job.subs.length, totalOutputTokens: 9000 * job.subs.length },
    perModel: [], breakdownText: job.cost.text, billingSource: 'subscription', billingNote: 'Each agent runs on its own plan; the estimate shows list-price equivalent.', pricingSource: 'local rate table', missingRate: false,
  });
  const pubJob = (job, withSubs) => {
    const warnings = job.id === 14
      ? [{ type: 'info', message: 'Memtrace: S1 and S2 touch no shared symbols (blast-radius overlap 0), so they can run in parallel. S3 waits for both.' }]
      : [];
    const out = {
      id: job.id, project: job.project, title: job.title, status: job.status, base_commit: hex(`base-${job.id}`, 9), integration_branch: job.branch,
      shared_context: job.shared, max_parallel: job.maxParallel, created_at: isoAt(job.createdMs), updated_at: isoAt(job.updatedMs), started_at: isoAt(job.startedMs),
      integration_qa_status: job.qa, warnings: JSON.stringify(warnings), decompose_error: null, resume_error: null, advisor: job.advisor ? advisorBlob(job) : null,
      max_subtask_retries: 2, prompt_number: job.id === 12 ? 143 : job.id === 13 ? 89 : 58, cost_projection: costProjection(job),
    };
    if (job.qa === 'passed') out.integration_qa_checks = [
      { name: 'test', status: 'passed', detail: '148 passed' }, { name: 'typecheck', status: 'passed', detail: '0 errors' },
      { name: 'build', status: 'passed', detail: '41s' }, { name: 'lint', status: 'passed', detail: '0 warnings' },
    ];
    if (withSubs) out.subtasks = job.subs.map((s) => pubSub(job, s));
    return out;
  };
  const visible = (job) => !job.hidden && !['merged', 'cancelled'].includes(job.status);
  const byId = (id) => CO.jobs.find((j) => String(j.id) === String(id));

  fx['GET /coordinators'] = (ctx) => {
    const want = ctx.url && ctx.url.searchParams.get('statuses');
    const set = want ? new Set(want.split(',')) : null;
    return CO.jobs.filter((j) => !j.hidden && (set ? set.has(j.status) : visible(j))).map((j) => pubJob(j, false));
  };
  demo.route('GET', /^\/coordinators\/(\d+)$/, (ctx) => {
    const job = byId(ctx.match[1]);
    return job ? pubJob(job, true) : { __status: 404, __body: { error: 'coordinator not found' } };
  });
  demo.route('GET', /^\/coordinators\/(\d+)\/diff$/, (ctx) => { const job = byId(ctx.match[1]); return job && job.id === 12 ? { raw: DIFF_12, empty: false } : { raw: '', empty: true }; });

  // ── the live engine ───────────────────────────────────────────────────────
  const streams = new Map();   // subtask id -> { buf, more: [...], cursor, nextAt }
  const connected = new Set(); // stream urls that already received their snapshot
  const subById = (job, id) => job.subs.find((s) => s.id === id);
  const urlFor = (job, s) => `/coordinators/${job.id}/subtasks/${s.id}/stream`;
  const crlf = (lines) => lines.join('\r\n') + '\r\n';

  function beginStream(job, s) {
    const script = OUT[s.id] || { init: [say(`Working on: ${s.title}`)], more: FILLER };
    streams.set(s.id, { buf: crlf(script.init), more: script.more.slice(), cursor: 0, nextAt: Date.now() + 3200 + (s.n % 3) * 600 });
  }
  function endStream(job, s) {
    const url = urlFor(job, s);
    demo.sse.emit({ type: 'done' }, { match: url, event: 'message' });
    streams.delete(s.id); connected.delete(url);
  }
  function changed(job) {
    job.updatedMs = Date.now();
    demo.sse.emit({ type: 'coordinator-subtask-event', coordinatorId: job.id });
  }
  function startSub(job, id, step) {
    const s = subById(job, id); if (!s || s.status === 'running') return;
    s.status = 'running'; s.startedMs = Date.now(); s.step = step || 'starting'; beginStream(job, s); changed(job);
  }
  function finishSub(job, id, extra = {}) {
    const s = subById(job, id); if (!s) return;
    Object.assign(s, { status: 'completed', completedMs: Date.now(), step: '' }, extra); endStream(job, s); changed(job);
  }
  function stepSub(job, id, step) { const s = subById(job, id); if (s) { s.step = step; job.updatedMs = Date.now(); } }
  function toGate2(job) {
    job.status = 'pending_gate2'; job.qa = 'passed'; job.updatedMs = Date.now();
    demo.sse.emit({ type: 'coordinator-subtask-event', coordinatorId: job.id });
    demo.sse.emit({ type: 'coordinator-qa-complete', coordinatorId: job.id, project: job.project, integration_qa_status: 'passed', promptNumber: job.id === 12 ? 143 : undefined });
  }
  function clearTimers() { CO.timers.splice(0).forEach(clearTimeout); }
  const at = (sec, pace, fn) => CO.timers.push(setTimeout(fn, sec * 1000 * pace));

  // Streaming tick: connect new listeners to their buffer, append the next scripted lines.
  setInterval(() => {
    try {
      const open = new Set(demo.sse.openUrls().filter((u) => /\/coordinators\/\d+\/subtasks\/\d+\/stream/.test(u)));
      for (const u of [...connected]) if (!open.has(u)) connected.delete(u);
      for (const job of CO.jobs) for (const s of job.subs) {
        if (s.status !== 'running') continue;
        const st = streams.get(s.id); if (!st) { beginStream(job, s); continue; }
        const url = urlFor(job, s);
        if (open.has(url) && !connected.has(url)) { connected.add(url); demo.sse.emit({ type: 'snapshot', text: st.buf }, { match: url }); }
        if (Date.now() >= st.nextAt && st.cursor < st.more.length) {
          const chunk = crlf(st.more[st.cursor++]); st.buf += chunk; st.nextAt = Date.now() + 2800 + ((s.id % 5) * 400);
          if (connected.has(url)) demo.sse.emit({ type: 'output', text: chunk }, { match: url });
        }
      }
    } catch { /* never break the page for a stream tick */ }
  }, 160);

  // J12 / J13 timelines, in seconds at pace 1. pace > 1 slows them down (visitor mode).
  function runLive(pace) {
    clearTimers();
    const j12 = byId(12), j13 = byId(13);
    CO.live = { pace, startedAt: Date.now() };
    at(6, pace, () => { stepSub(j12, 1204, 'committing form migration'); });
    at(8, pace, () => finishSub(j12, 1204, { ins: 112, del: 58, filesChanged: 3 }));
    at(14, pace, () => { stepSub(j12, 1203, 'running tests: UserList'); });
    at(19, pace, () => { finishSub(j12, 1203, { ins: 63, del: 21, filesChanged: 2 }); startSub(j12, 1205, 'updating snapshots'); });
    at(27, pace, () => finishSub(j12, 1205, { ins: 47, del: 31, filesChanged: 3 }));
    at(29, pace, () => toGate2(j12));
    // J13 keeps going in the background so its tab stays alive without stealing attention.
    at(26, pace, () => finishSub(j13, 1303, { ins: 29, del: 5, filesChanged: 2 }));
    at(62, pace, () => finishSub(j13, 1302, { ins: 36, del: 4, filesChanged: 2 }));
    at(63, pace, () => startSub(j13, 1304, 'editing openapi/orders.yaml'));
  }
  CO.runLive = runLive;

  // ── writes ────────────────────────────────────────────────────────────────
  const okJson = (extra) => ({ success: true, ok: true, ...(extra || {}) });
  demo.route('POST', /^\/coordinators\/(\d+)\/approve-gate1$/, (ctx) => {
    const job = byId(ctx.match[1]); if (!job) return { __status: 404, __body: { error: 'not found' } };
    job.status = 'executing'; job.startedMs = Date.now(); job.updatedMs = Date.now(); job.hidden = false;
    // phase 1 starts right away, phase 2 follows; the same engine drives it.
    const first = job.subs.filter((s) => s.phase === 1);
    first.forEach((s) => startSub(job, s.id, 'starting'));
    at(9, 1, () => { first.forEach((s, i) => at(i * 3, 1, () => finishSub(job, s.id, { ins: 40 + i * 31, del: 6 + i * 3, filesChanged: s.files.length }))); });
    at(18, 1, () => job.subs.filter((s) => s.phase === 2).forEach((s) => startSub(job, s.id, 'starting')));
    at(32, 1, () => job.subs.filter((s) => s.phase === 2).forEach((s, i) => finishSub(job, s.id, { ins: 24 + i * 12, del: 3, filesChanged: s.files.length })));
    at(34, 1, () => { job.status = 'pending_gate2'; job.qa = 'passed'; changed(job); });
    return okJson({ status: 'approved_gate1' });
  });
  demo.route('PATCH', /^\/coordinators\/(\d+)\/plan$/, (ctx) => {
    const job = byId(ctx.match[1]);
    if (job && ctx.body && Array.isArray(ctx.body.subtasks)) ctx.body.subtasks.forEach((p) => { const s = subById(job, p.id); if (s) { s.prompt = p.prompt || s.prompt; if (p.complexity) s.complexity = p.complexity; if (p.model !== undefined) s.model = p.model; } });
    return okJson();
  });
  demo.route('POST', /^\/coordinators\/(\d+)\/cancel$/, (ctx) => {
    const job = byId(ctx.match[1]); if (job) { job.status = 'cancelled'; job.updatedMs = Date.now(); demo.sse.emit({ type: 'coordinator-cancelled', coordinatorId: job.id }); }
    return okJson();
  });
  demo.route('POST', /^\/coordinators\/(\d+)\/merge$/, (ctx) => {
    const job = byId(ctx.match[1]); if (!job) return { __status: 404, __body: { error: 'not found' } };
    job.status = 'merged'; job.updatedMs = Date.now();
    return okJson({ merged: true, commits: job.subs.length });
  });
  demo.route('POST', /^\/coordinators\/(\d+)\/retry-failed$/, (ctx) => {
    const job = byId(ctx.match[1]); if (!job) return { __status: 404, __body: { error: 'Coordinator not found' } };
    const failed = job.subs.filter((s) => s.status === 'failed' || s.status === 'timeout');
    failed.forEach((s) => { s.error = null; s.retries = (s.retries || 0) + 1; s.status = 'pending'; });
    job.status = 'executing'; job.updatedMs = Date.now();
    failed.forEach((s) => startSub(job, s.id, 'retrying: ' + (s.retryStep || 'starting')));
    if (job.onRetry) job.onRetry(failed);
    return okJson({ retriedCount: failed.length, resettledCount: 0 });
  });
  demo.route('POST', /^\/coordinators\/(\d+)\/(force-reset|skip-failed)$/, () => okJson({ retriedCount: 0, skippedCount: 0 }));
  demo.route('POST', /^\/coordinators\/decompose-preview$/, async (ctx) => {
    await sleep(2400); // the real call asks a model; the dashboard shows "Generating plan with Sonnet..." meanwhile
    const task = String((ctx.body && ctx.body.task) || '');
    const project = (ctx.body && ctx.body.project) || 'acme-web';
    return PREVIEWS[/rate|limit|429/i.test(task) ? 'acme-api' : /note|sync|swipe|offline/i.test(task) ? 'pocket-notes' : project === 'acme-api' ? 'acme-api' : project === 'pocket-notes' ? 'pocket-notes' : 'acme-web'];
  });
  let nextId = 20;
  demo.route('POST', /^\/coordinators\/create$/, (ctx) => {
    const b = ctx.body || {}; const id = nextId++;
    const now = Date.now();
    const job = {
      id, project: b.project || 'acme-web', title: b.title || 'New coordinator job', status: 'pending_gate1', maxParallel: b.maxParallel || 4, createdMs: now, startedMs: null, updatedMs: now,
      branch: `coord/${id}/integration`, shared: b.sharedContext || '', cost: { total: 1.2, text: '1x High, 2x Medium' }, qa: null,
      subs: (b.subtasks || []).map((s, i) => ({ id: id * 100 + i + 1, n: i + 1, title: s.title, phase: s.phase || 1, complexity: i === 0 ? 'high' : 'medium', model: null, files: [], deps: [], status: 'pending', startedMs: null, completedMs: null, step: '', ins: 0, del: 0, filesChanged: 0, prompt: s.prompt })),
    };
    CO.jobs.push(job);
    setTimeout(() => demo.sse.emit({ type: 'coordinator-ready', coordinatorId: id, title: job.title, project: job.project }), 300);
    return { success: true, coordinatorId: id };
  });

  const PREVIEWS = {
    'acme-web': {
      coordinator_title: 'Team directory: paginated users and settings form migration',
      shared_context: 'Next.js app router, React Query, Vitest. Use design tokens, never hard-coded colors.',
      subtasks: [
        { title: 'Add useUsers hook with cursor pagination', phase: 1, prompt: 'Create useUsers over GET /api/users with cursor pagination and tests.' },
        { title: 'Build UserDirectory table with virtualized rows', phase: 1, prompt: 'Create UserDirectory using react-window and UserListRow.' },
        { title: 'Wire UserList to the paginated endpoint', phase: 2, prompt: 'Switch UserList and the admin users page to useUsers.' },
        { title: 'Migrate settings forms to react-hook-form', phase: 2, prompt: 'Lift settings sections into one react-hook-form instance.' },
        { title: 'Refresh unit tests and snapshots', phase: 3, prompt: 'Update affected tests and snapshots; the full suite must pass.' },
      ],
      warnings: [{ message: 'Memtrace: subtasks 3 and 4 share no symbols, so they run in parallel in Phase 2.', subtasks: [2, 3] }],
    },
    'acme-api': {
      coordinator_title: 'Guard order and webhook routes with RateLimiter',
      shared_context: 'Express + Postgres. Limits live in config/rateLimits.json. Every 429 carries Retry-After.',
      subtasks: [
        { title: 'Add per-route limits to rateLimits.json', phase: 1, prompt: 'Move limits into config keyed by route.' },
        { title: 'Guard createOrder and handleWebhook with RateLimiter.consume', phase: 2, prompt: 'Apply RateLimiter.consume to both routes.' },
        { title: 'Return Retry-After and a typed 429 body', phase: 2, prompt: 'Add Retry-After and RateLimitedError.' },
        { title: 'Document limits in the OpenAPI spec', phase: 3, prompt: 'Describe the 429 response and each limit.' },
      ],
      warnings: [{ message: 'RateLimiter.consume has 6 direct callers; Memtrace rates this change high risk. Review the plan before approving.', subtasks: [1] }],
    },
    'pocket-notes': {
      coordinator_title: 'Swipe-to-archive with undo and offline queue',
      shared_context: 'React Native, offline-first. Haptics through useHaptics.',
      subtasks: [
        { title: 'Add archive and unarchive to NoteRepository', phase: 1, prompt: 'Add archive and unarchive backed by archivedAt and a migration.' },
        { title: 'Swipe gesture on SwipeableNoteRow with haptics', phase: 1, prompt: 'Add swipe-to-archive with a haptic tick at the threshold.' },
        { title: 'Undo toast with a five second window', phase: 2, prompt: 'Show a toast that calls unarchive within five seconds.' },
        { title: 'Offline queue test for archive and unarchive', phase: 2, prompt: 'Archive offline, reconcile on reconnect, assert no conflicts.' },
      ],
      warnings: [],
    },
  };

  // Plan Review and Ready to merge stack their sections in a flex column that SHRINKS them when the page is shorter than
  // the content (the Integration QA banner collapses to a sliver at 1080p). Let the column scroll instead.
  try {
    const style = document.createElement('style');
    style.id = 'demo-coordinator-layout';
    style.textContent = '#coord-mode-content [style*="overflow:auto;padding-right:4px;display:flex;flex-direction:column"] > * { flex-shrink: 0; }';
    (document.head || document.documentElement).appendChild(style);
  } catch { /* cosmetic */ }

  // ── the combined diff for Ready to merge ──────────────────────────────────
  const DIFF_12 = [
    'diff --git a/src/features/users/useUsers.ts b/src/features/users/useUsers.ts', '--- /dev/null', '+++ b/src/features/users/useUsers.ts', '@@ -0,0 +1,25 @@',
    "+import { useInfiniteQuery } from '@tanstack/react-query';", "+import { fetchWithRetry } from '@/lib/api/fetchWithRetry';", "+import type { User } from '@/types/user';", '+',
    '+export type UserPage = { items: User[]; nextCursor: string | null };', '+',
    '+async function fetchUsers(cursor: string | null, signal?: AbortSignal): Promise<UserPage> {', "+  const qs = new URLSearchParams({ limit: '50' });", "+  if (cursor) qs.set('cursor', cursor);",
    '+  const res = await fetchWithRetry(`/api/users?${qs}`, { signal });', '+  if (!res.ok) throw new Error(`users request failed: ${res.status}`);', '+  return res.json();', '+}', '+',
    '+export function useUsers() {', '+  return useInfiniteQuery({', "+    queryKey: ['users'],", '+    queryFn: ({ pageParam, signal }) => fetchUsers(pageParam, signal),',
    '+    initialPageParam: null as string | null,', '+    getNextPageParam: (last) => last.nextCursor,', '+    staleTime: 30_000,', '+  });', '+}',
    'diff --git a/src/components/UserList.tsx b/src/components/UserList.tsx', '--- a/src/components/UserList.tsx', '+++ b/src/components/UserList.tsx', '@@ -14,17 +14,24 @@',
    " import { UserListRow } from './UserListRow';", "-import type { User } from '@/types/user';", "+import { useUsers } from '@/features/users/useUsers';", "+import { useInView } from '@/hooks/useInView';", ' ',
    '-type UserListProps = { users: User[]; onSelect: (u: User) => void };', '+type UserListProps = { onSelect: (id: string) => void };', ' ',
    '-export function UserList({ users, onSelect }: UserListProps) {', '+export function UserList({ onSelect }: UserListProps) {',
    '+  const { data, fetchNextPage, hasNextPage, isFetchingNextPage } = useUsers();', '+  const { ref, inView } = useInView();',
    '+  useEffect(() => { if (inView && hasNextPage) fetchNextPage(); }, [inView, hasNextPage, fetchNextPage]);', '+  const users = data?.pages.flatMap((p) => p.items) ?? [];',
    '   return (', '     <ul role="list" className="divide-y divide-border">', '-      {users.map((u) => <UserListRow key={u.id} user={u} onSelect={onSelect} />)}',
    '+      {users.map((u) => (', '+        <UserListRow key={u.id} user={u} onSelect={() => onSelect(u.id)} />', '+      ))}',
    '+      <li ref={ref} aria-hidden className="h-8">{isFetchingNextPage ? <Spinner /> : null}</li>', '     </ul>', '   );', ' }',
    'diff --git a/src/components/settings/SettingsSheet.tsx b/src/components/settings/SettingsSheet.tsx', '--- a/src/components/settings/SettingsSheet.tsx', '+++ b/src/components/settings/SettingsSheet.tsx', '@@ -22,26 +22,23 @@',
    " import { useSettingsStore } from '@/store/settingsStore';", "+import { useForm, FormProvider } from 'react-hook-form';", ' ',
    ' export function SettingsSheet({ open, onClose }: SheetProps) {', '-  const [name, setName] = useState(settings.name);', '-  const [email, setEmail] = useState(settings.email);',
    '-  const [notify, setNotify] = useState(settings.notify);', '+  const form = useForm<SettingsValues>({ defaultValues: settings, mode: \'onBlur\' });',
    '+  const onSubmit = form.handleSubmit((values) => save(values));', ' ', '   return (', '-    <Sheet open={open} onClose={onClose}>', '+    <FormProvider {...form}>',
    '+      <Sheet open={open} onClose={onClose}>', '+        <form onSubmit={onSubmit}>', '         <ProfileForm />', '         <NotificationSection />', '+        </form>', '+      </Sheet>', '+    </FormProvider>', '   );', ' }',
    'diff --git a/src/store/settingsStore.ts b/src/store/settingsStore.ts', '--- a/src/store/settingsStore.ts', '+++ b/src/store/settingsStore.ts', '@@ -30,9 +30,12 @@', ' export const useSettingsStore = create<SettingsState>()(',
    '   persist(', '     (set) => ({', '       settings: defaults,', '-      setName: (name) => set((s) => ({ settings: { ...s.settings, name } })),', '-      setEmail: (email) => set((s) => ({ settings: { ...s.settings, email } })),',
    '+      save: (values) => set((s) => ({ settings: { ...s.settings, ...values } })),', '     }),', "     { name: 'settings' },", '   ),', ' );',
    'diff --git a/src/components/UserList.test.tsx b/src/components/UserList.test.tsx', '--- a/src/components/UserList.test.tsx', '+++ b/src/components/UserList.test.tsx', '@@ -8,11 +8,18 @@',
    " describe('UserList', () => {", "-  it('renders every user', () => {", "-    render(<UserList users={fixtureUsers} onSelect={noop} />);", "+  it('renders rows from the first page', async () => {",
    "+    server.use(usersHandler({ pages: 2 }));", "+    render(<UserList onSelect={noop} />, { wrapper: QueryWrapper });", "+    expect(await screen.findAllByRole('listitem')).toHaveLength(51);", '     expect(screen.getByText(fixtureUsers[0].name)).toBeInTheDocument();', '   });', ' });',
  ].join('\n');

  // ── scenes ────────────────────────────────────────────────────────────────
  const ui = () => demo.ui || {};
  const waitFor = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = fn(); if (v) return v; } catch { /* keep waiting */ } await sleep(80); } return null; };
  function freshState({ showPlan = false } = {}) {
    clearTimers(); streams.clear(); connected.clear();
    CO.jobs = makeJobs();
    if (showPlan) byId(14).hidden = false;
    CO.live = null;
  }
  // Basic mode (the demo default) hides the Coordinator button from the top bar; the scenes show it.
  function useAdvancedUi() { try { if (typeof setUiMode === 'function' && document.body.dataset.uiMode !== 'advanced') setUiMode('advanced'); } catch { /* cosmetic */ } }
  async function enter(jobId, opts) {
    if (ui().reset) await ui().reset(); else { try { showMissionControlMode(); } catch { /* already home */ } }
    useAdvancedUi();
    freshState(opts);
    if (opts && opts.prep) opts.prep(byId(jobId));
    CO.sceneActive = true;
    try { _coordModeKnownGateJobs.add(String(jobId)); } catch { /* optional */ }
    await waitFor(() => typeof coordPanelRefresh === 'function' && typeof enterCoordinatorMode === 'function', 12000);
    try { await coordPanelRefresh(); } catch (e) { console.warn('[demo] coordPanelRefresh', e); }
    try { if (typeof fetchCoordinators === 'function') await fetchCoordinators(); } catch { /* optional */ }
    try { enterCoordinatorMode(jobId); } catch (e) { console.warn('[demo] enterCoordinatorMode', e); }
    await waitFor(() => { const c = document.getElementById('coord-mode-content'); return c && c.querySelector('h1'); }, 8000);
    await sleep(900);
    try { if (typeof _coordRunSetDockView === 'function' && _coordRunDockView !== 'tiles' && opts && opts.tiles) _coordRunSetDockView('tiles'); } catch { /* cosmetic */ }
  }

  demo.scenes['coordinator'] = { title: 'Coordinator - one task, five subtasks, agents working in parallel', async run() {
    await enter(12, { tiles: true });
    if (!FROZEN) runLive(3);
  } };
  demo.scenes['coordinator-live'] = { title: 'Coordinator - subtasks finish live and the job reaches Ready to merge', async run() {
    await enter(12, { tiles: true });
    runLive(1);
  } };
  demo.scenes['coordinator-plan'] = { title: 'Coordinator - Plan Review with the advisor diff', async run() {
    await enter(14, { showPlan: true });
  } };
  // The Team directory job (the one the running scenes show) before it starts: five pieces across Claude Code,
  // Codex, Antigravity and Grok, waiting for "Looks good - start".
  demo.scenes['coordinator-plan-team'] = { title: 'Coordinator - Plan Review of the Team directory job, one piece per agent', async run() {
    await enter(12, { prep(job) {
      Object.assign(job, { status: 'pending_gate1', startedMs: null, createdMs: Date.now() - 2 * MIN, updatedMs: Date.now() });
      job.subs.forEach((s) => Object.assign(s, { status: 'pending', startedMs: null, completedMs: null, step: '', ins: 0, del: 0, filesChanged: 0 }));
    } });
  } };
  // One piece fails its tests; Retry failed re-runs only that piece, the rest of the job carries on to Ready to merge.
  demo.scenes['coordinator-retry'] = { title: 'Coordinator - one piece fails, Retry failed re-runs just that piece', async run() {
    await enter(12, { prep(job) {
      const t = Date.now();
      job.status = 'blocked_by_failed_subtask';
      job.subs.forEach((s, i) => Object.assign(s, { status: 'completed', startedMs: t - (12 - i) * MIN, completedMs: t - (7 - i) * MIN, step: '' }));
      [[1, 86, 12, 2], [2, 188, 4, 3], [3, 63, 21, 2]].forEach(([n, a, d, f]) => Object.assign(job.subs[n - 1], { ins: a, del: d, filesChanged: f }));
      const s4 = job.subs[3], s5 = job.subs[4];
      Object.assign(s4, { status: 'failed', completedMs: t - 1 * MIN, ins: 0, del: 0, filesChanged: 0, retryStep: 'running tests: SettingsSheet',
        error: 'Tests failed: SettingsSheet > validates the email field (expected "Enter a valid email", got undefined). The work is kept on its branch.' });
      Object.assign(s5, { status: 'pending', startedMs: null, completedMs: null });
      job.onRetry = () => {
        at(7, 1, () => finishSub(job, s4.id, { ins: 112, del: 58, filesChanged: 3 }));
        at(8, 1, () => startSub(job, s5.id, 'updating snapshots'));
        at(15, 1, () => { finishSub(job, s5.id, { ins: 47, del: 31, filesChanged: 3 }); toGate2(job); });
      };
    } });
    await sleep(6500);
    const btn = [...document.querySelectorAll('#coord-mode-content button')].find((b) => /Retry failed/.test(b.textContent));
    if (btn) btn.click();
  } };
  demo.scenes['coordinator-merge'] = { title: 'Coordinator - Ready to merge, QA green, diff reviewed', async run() {
    if (ui().reset) await ui().reset();
    useAdvancedUi();
    freshState();
    CO.sceneActive = true;
    try { _coordModeKnownGateJobs.add('12'); } catch { /* optional */ }
    const job = byId(12);
    job.subs.forEach((s) => Object.assign(s, { status: 'completed', startedMs: Date.now() - 12 * MIN, completedMs: Date.now() - (4 - (s.n % 3)) * MIN, step: '' }));
    [[1, 86, 12, 2], [2, 188, 4, 3], [3, 63, 21, 2], [4, 112, 58, 3], [5, 47, 31, 3]].forEach(([n, i, d, f]) => { const s = job.subs[n - 1]; s.ins = i; s.del = d; s.filesChanged = f; });
    job.status = 'pending_gate2'; job.qa = 'passed'; job.updatedMs = Date.now();
    await waitFor(() => typeof coordPanelRefresh === 'function' && typeof enterCoordinatorMode === 'function', 12000);
    try { await coordPanelRefresh(); } catch { /* optional */ }
    try { enterCoordinatorMode(12); } catch (e) { console.warn('[demo] enterCoordinatorMode', e); }
    await waitFor(() => { const m = document.getElementById('coord-merge-diff-area'); return m && /\+\d/.test(m.textContent); }, 8000);
    await sleep(700);
  } };
  demo.scenes['coordinator-decompose'] = { title: 'Coordinator - Auto-Decompose turns one task into a phased plan', async run() {
    await enter(12);
    try { _coordShowCreateModal(); _coordCreateSetTab('auto'); } catch (e) { console.warn('[demo] create modal', e); return; }
    const ta = await waitFor(() => document.getElementById('coord-auto-task'), 4000);
    if (!ta) return;
    const task = 'Add a paginated team directory to the admin area and move the account settings forms to react-hook-form, keeping the UI tokens and tests green.';
    for (let i = 8; i <= task.length; i += 8) { ta.value = task.slice(0, i); ta.dispatchEvent(new Event('input', { bubbles: true })); await sleep(45); }
    ta.value = task; ta.dispatchEvent(new Event('input', { bubbles: true }));
    const sel = document.getElementById('coord-auto-project'); if (sel) { sel.value = 'acme-web'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    await sleep(500);
    try { await _coordAutoGenerate(); } catch (e) { console.warn('[demo] generate', e); }
    await waitFor(() => document.getElementById('coord-auto-edit-title'), 5000);
    await sleep(600);
  } };

  // Visitors who open Coordinator mode themselves get the same run, three times slower (nothing moves for the first
  // 20 seconds, so a screenshot or a quick look is the same as the coordinator scene).
  let wrapped = false;
  function wrapEnter() {
    if (wrapped || typeof enterCoordinatorMode !== 'function') return;
    wrapped = true;
    const real = enterCoordinatorMode;
    // eslint-disable-next-line no-global-assign
    enterCoordinatorMode = function demoEnterCoordinatorMode(jobId) {
      const r = real.apply(this, arguments);
      // The job tabs read the panel list; the desktop app fills it from SSE events the demo never sends on its own.
      try { if (typeof coordPanelRefresh === 'function' && !(typeof _coordPanelData !== 'undefined' && _coordPanelData.length)) coordPanelRefresh(); } catch { /* cosmetic */ }
      try { if (!FROZEN && !CO.live && !CO.sceneActive) runLive(3); } catch { /* cosmetic */ }
      return r;
    };
  }
  // Coordinator mode disposes its xterm terminals in the same tick that it creates them (_coordModeStartCliPoll ->
  // _coordModeStopCliPoll after _coordRunAfterRender). xterm's Viewport still has a requestAnimationFrame pending and
  // throws "reading 'dimensions'" from a disposed renderer (its fit loop keeps scheduling frames). Let the dispose land a moment later.
  let patchedDispose = false;
  function patchDispose() {
    if (patchedDispose || typeof _coordRunDisposeTerminal !== 'function' || typeof _coordRunTerminalEntries === 'undefined') return;
    patchedDispose = true;
    const real = _coordRunDisposeTerminal;
    // eslint-disable-next-line no-global-assign
    _coordRunDisposeTerminal = function demoDisposeTerminal(subtaskId) {
      try {
        const entry = _coordRunTerminalEntries.get(String(subtaskId));
        const term = entry && entry.term;
        if (term && !term.__demoDeferred) {
          const dispose = term.dispose.bind(term);
          term.__demoDeferred = true;
          term.dispose = () => { setTimeout(() => { try { dispose(); } catch { /* already gone */ } }, 900); };
        }
      } catch { /* fall through to the real dispose */ }
      return real.apply(this, arguments);
    };
  }
  // The desktop app sizes these terminals through a CLI-session helper (_pdCliFitAndResizeWhenReady) that has nothing to
  // attach to here, so they would stay at xterm's 80x24 and show the TOP of the buffer. Fit them to their box directly.
  let patchedFit = false;
  function patchFit() {
    if (patchedFit || typeof _coordRunFitTerminalWhenReady !== 'function') return;
    patchedFit = true;
    const real = _coordRunFitTerminalWhenReady;
    // eslint-disable-next-line no-global-assign
    _coordRunFitTerminalWhenReady = function demoFitTerminal(entry) {
      const r = real.apply(this, arguments);
      try {
        if (entry && entry.fitAddon && entry.term && entry._termOpened && !entry._disposed && entry.container && entry.container.clientHeight > 0) {
          entry.fitAddon.fit();
          entry.term.scrollToBottom();
        }
      } catch { /* the terminal may be mid-dispose */ }
      return r;
    };
  }
  const wrapTimer = setInterval(() => { wrapEnter(); patchDispose(); patchFit(); if (wrapped && patchedDispose && patchedFit) clearInterval(wrapTimer); }, 300);
})();
