// scripts/test-mobile-projects.mjs
// jsdom QA harness for src/modules/mobile-projects.js (Mobile PWA Sub-D-1).
// Loads the real mobile-shell.js + mobile-projects.js into a jsdom window,
// mounts the shell, and exercises the Projects tab: list states, detail nav,
// section pills (incl. disabled), Queue + actions, Ship modal, Completions, Docs.
//
// Run: node scripts/test-mobile-projects.mjs
// No live server — window.fetch is mocked per-test. Modeled on the Sub-B harness.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JSDOM } from 'jsdom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}`); }
}

function flush(ms = 0) { return new Promise(r => setTimeout(r, ms)); }

// ── Build a mounted jsdom shell with both modules loaded ────────────────
async function makeEnv(fetchImpl) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    // ?mobile=1 forces the shell layout gate to 'mobile'. jsdom defaults to a
    // desktop viewport width, which otherwise leaves the shell unmounted and
    // the detail/section groups below have no #ob-content to render into.
    url: 'http://localhost/?mobile=1',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  });
  const win = dom.window;

  // Activation gates: viewport < 600 + .is-web-tunnel.
  win.matchMedia = (q) => ({
    matches: /max-width/.test(q), media: q,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  });
  win.requestAnimationFrame = (fn) => win.setTimeout(() => fn(Date.now()), 0);
  win.cancelAnimationFrame = (id) => win.clearTimeout(id);

  // Desktop globals the module references lazily.
  win.projColor = (slug) => ({ orbit: '#2E5DA8', danceos: '#7C4A8E', hereforit: '#B23A3A' }[slug] || '#6B7280');
  win.rpPipelineRelativeTime = () => '2m ago';
  win._rpPipelineData = [];
  const toasts = [];
  win.showToast = (msg, type) => { toasts.push({ msg, type }); };
  win.__toasts = toasts;

  win.fetch = fetchImpl || (async () => ({ ok: false, status: 500, json: async () => ({}) }));

  // Load real modules in order.
  const shellSrc = readFileSync(join(ROOT, 'src/modules/mobile-shell.js'), 'utf8');
  const projSrc = readFileSync(join(ROOT, 'src/modules/mobile-projects.js'), 'utf8');
  win.eval(shellSrc);
  win.eval(projSrc);

  // Mount the shell on the Projects tab. The shell mounts via a MutationObserver
  // on the body class, so mount + the projects content-listener wiring can land
  // a tick or two after switchTab — spin until #ob-content is actually wired.
  win.document.body.classList.add('is-web-tunnel');
  win.MobileShell.evaluate();          // mount (sync or next observer tick)
  win.MobileShell.switchTab('projects');
  return { dom, win, toasts };
}

// Resolve once the projects tab content listener is attached (mount + rAF wire).
async function ready(win) {
  for (let i = 0; i < 12; i++) {
    await flush();
    const c = win.document.getElementById('ob-content');
    if (c && c._obPjWired) return c;
  }
  return win.document.getElementById('ob-content');
}

function jsonResp(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function fire(win, el, type = 'click') {
  const ev = new win.Event(type, { bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
}

async function run() {
  console.log('mobile-projects.js — jsdom QA harness\n');

  // ════════════════════════════════════════════════════════════════════
  // GROUP 1 — Projects list states
  // ════════════════════════════════════════════════════════════════════
  console.log('Projects list:');
  {
    const projects = [
      { slug: 'orbit', display_name: 'Orbit' },
      { slug: 'danceos', display_name: 'DanceOS' },
      { slug: 'hereforit', display_name: 'HereForIt' },
    ];
    const { win } = await makeEnv(async (url) => {
      if (url === '/projects') return jsonResp({ projects });
      return jsonResp({}, 404);
    });
    await flush(); await flush();
    const T = win.MobileProjects.__test;

    // 1. List renders the correct project count from mock data.
    const html = T.listInnerHtml();
    const rowCount = (html.match(/data-ob-pj-proj=/g) || []).length;
    check('list renders correct project count from mock data', rowCount === 3);

    // 2. Empty state renders when projects array is empty.
    T.injectProjects([], 'ready');
    check('empty state renders when projects array is empty',
      /No projects configured/.test(T.listInnerHtml()));

    // 3. Error state renders (distinct from empty) when fetch fails.
    T.surf.projects.state = 'error';
    const errHtml = T.listInnerHtml();
    check('error state renders with Retry when fetch fails',
      /Couldn’t load projects/.test(errHtml) && /data-ob-pj-retry="projects"/.test(errHtml));

    // 4. Loading state renders a spinner (distinct from empty/error).
    T.surf.projects.state = 'loading';
    check('loading state renders a spinner', /ob-pj-spin/.test(T.listInnerHtml()));
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 2 — list row meta + live dot derived from the feed
  // ════════════════════════════════════════════════════════════════════
  console.log('\nList row meta:');
  {
    const { win } = await makeEnv(async (url) => jsonResp({ projects: [{ slug: 'orbit', display_name: 'Orbit' }] }));
    await flush(); await flush();
    win._rpPipelineData = [
      { project: 'orbit', status: 'running', time: '2026-05-31T09:00:00Z' },
      { project: 'orbit', status: 'pending_approval', time: '2026-05-31T08:00:00Z' },
    ];
    const T = win.MobileProjects.__test;
    const rowHtml = T.projRowHtml({ slug: 'orbit', display_name: 'Orbit' });
    // 5. Live green dot on rows with a running prompt.
    check('live green dot renders on a running project row', /ob-pj-live/.test(rowHtml));
    // 6. Pending queue count surfaces in the row.
    check('pending queue count surfaces in the row subtitle', /1 queued/.test(rowHtml) || /ob-pj-qpill/.test(rowHtml));
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 3 — Project detail nav + section pills
  // ════════════════════════════════════════════════════════════════════
  console.log('\nProject detail + pills:');
  {
    const { win } = await makeEnv(async (url) => {
      if (url === '/projects') return jsonResp({ projects: [{ slug: 'orbit', display_name: 'Orbit' }] });
      if (url.indexOf('/queue/') === 0) return jsonResp([]);
      return jsonResp({}, 404);
    });
    await ready(win);
    const T = win.MobileProjects.__test;
    T.injectProjects([{ slug: 'orbit', display_name: 'Orbit' }], 'ready');

    // 7. Tapping a project row pushes a detail view.
    const content = win.document.getElementById('ob-content');
    content.innerHTML = T.listInnerHtml();           // ensure list DOM present + wired
    const row = content.querySelector('[data-ob-pj-proj="orbit"]');
    fire(win, row);
    await flush(); await flush();
    check('tapping a project row pushes the detail view',
      !!win.document.querySelector('.ob-pj-detail'));

    // 8. Section pills render all 6 (3 active-capable + 3 disabled).
    const pills = T.pillsHtml();
    const pillCount = (pills.match(/data-ob-pj-pill=/g) || []).length;
    check('section strip renders all 6 pills', pillCount === 6);

    // 9. All 6 section pills ship enabled (CLI/Git/Builds are now functional —
    //    none are rendered disabled). Mirrors the shipped _pillsHtml.
    const disabledCount = (pills.match(/is-disabled/g) || []).length;
    check('all 6 section pills are enabled (none disabled)', disabledCount === 0);

    // 10. Queue is the default active section.
    check('Queue is the default active section',
      win.MobileProjects.getActiveSection() === 'queue');

    // 11. Selecting the CLI pill navigates to the CLI section (it is functional,
    //     not a coming-soon stub).
    win.MobileProjects.setSection('cli');
    check('selecting the CLI pill navigates to the CLI section',
      win.MobileProjects.getActiveSection() === 'cli');
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 4 — Queue sub-view
  // ════════════════════════════════════════════════════════════════════
  console.log('\nQueue sub-view:');
  {
    const { win } = await makeEnv(async () => jsonResp([]));
    await ready(win);
    const T = win.MobileProjects.__test;
    T.setActive('orbit', 'queue');

    const rows = [
      { id: 11, promptNumber: '2168', status: 'pending_approval', description: 'Apollo UI fixes' },
      { id: 12, promptNumber: '2169', status: 'running', description: 'Glossary v2', elapsed: 134 },
      { id: 13, promptNumber: '2150', status: 'completed', description: 'Old shipped one' },
    ];
    T.injectQueue('orbit', rows, 'ready');

    // 12. Queue sub-view renders a StatusPill per item.
    const qhtml = T.queueBodyHtml();
    const pillCount = (qhtml.match(/ob-pj-pillst k-/g) || []).length;
    check('queue sub-view renders a StatusPill per item', pillCount === 3);

    // 13. Awaiting items expose an Approve action.
    check('awaiting item exposes an Approve action', /data-ob-pj-approve/.test(qhtml));

    // 14. Non-terminal items expose a Cancel action; terminal items do not.
    const cancelCount = (qhtml.match(/data-ob-pj-cancel/g) || []).length;
    check('Cancel offered for non-terminal rows only (2 of 3)', cancelCount === 2);

    // 15. Ship FAB present when the queue is non-empty.
    check('Ship FAB present when queue is non-empty', /data-ob-pj-ship="fab"/.test(qhtml));

    // 16. Ship FAB present (and CTA) when the queue is empty.
    T.injectQueue('orbit', [], 'ready');
    const empty = T.queueBodyHtml();
    check('Ship FAB present when queue is empty',
      /data-ob-pj-ship="fab"/.test(empty) && /data-ob-pj-ship="cta"/.test(empty));

    // 17. Queue error state renders with Retry (distinct from empty).
    T.injectQueue('orbit', [], 'error');
    check('queue error state renders with Retry',
      /Couldn’t load queue/.test(T.queueBodyHtml()) && /data-ob-pj-retry="queue"/.test(T.queueBodyHtml()));

    // 18. Cancel triggers a confirmation dialog (not an immediate cancel).
    T.injectQueue('orbit', rows, 'ready');
    const content = win.document.getElementById('ob-content');
    content.innerHTML = '<div class="ob-pj-detail">' + T.queueBodyHtml() + '</div>';
    const cancelBtn = content.querySelector('[data-ob-pj-cancel]');
    fire(win, cancelBtn);
    await flush();
    check('Cancel action opens a confirmation dialog',
      !!win.document.querySelector('[data-ob-pj-confirm]'));
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 5 — Ship modal
  // ════════════════════════════════════════════════════════════════════
  console.log('\nShip modal:');
  {
    let posted = null;
    const { win } = await makeEnv(async (url, opts) => {
      if (url === '/projects') return jsonResp({ projects: [{ slug: 'orbit', display_name: 'Orbit' }] });
      if (opts && opts.method === 'POST' && url.indexOf('/prompt/') === 0) {
        posted = { url, body: JSON.parse(opts.body) };
        return jsonResp({ success: true, number: 2170 });
      }
      if (url.indexOf('/queue/') === 0) return jsonResp([]);
      return jsonResp({}, 404);
    });
    await flush(); await flush();
    const T = win.MobileProjects.__test;
    T.injectProjects([{ slug: 'orbit', display_name: 'Orbit' }], 'ready');
    T.setActive('orbit', 'queue');

    // 19. Ship modal opens on FAB tap (scrim + sheet appended to shell root).
    win.MobileProjects.openShipModal('orbit');
    check('Ship modal opens on FAB tap',
      !!win.document.querySelector('[data-ob-pj-ship-sheet]') && T.isShipOpen());

    // 20. Ship modal POSTs to the enqueue endpoint with { content, complexity }.
    const res = await win.MobileProjects.submitShip('orbit', 'Build a thing', 'low');
    check('Ship submit POSTs { content, complexity } and resolves ok',
      res.ok === true && posted && /^\/prompt\/orbit$/.test(posted.url) &&
      posted.body.content === 'Build a thing' && posted.body.complexity === 'low');
  }
  {
    // 21. Ship modal stays open on POST failure (inline error, no dismiss).
    const { win } = await makeEnv(async (url, opts) => {
      if (url === '/projects') return jsonResp({ projects: [{ slug: 'orbit', display_name: 'Orbit' }] });
      if (opts && opts.method === 'POST') return jsonResp({ success: false, error: 'nope' }, 400);
      return jsonResp({}, 404);
    });
    await flush(); await flush();
    const res = await win.MobileProjects.submitShip('orbit', 'Build a thing', 'low');
    check('Ship submit reports failure (modal stays open path)',
      res.ok === false && /nope/.test(res.error || ''));
  }
  {
    // 22. Cancel (×) requires a confirm dialog when the textarea has content.
    const { win } = await makeEnv(async () => jsonResp({ projects: [] }));
    await flush();
    win.MobileProjects.openShipModal('orbit');
    const scrim = win.document.querySelector('[data-ob-pj-ship-scrim]');
    const ta = scrim.querySelector('[data-ob-pj-ship-ta]');
    ta.value = 'half-written prompt';
    const x = scrim.querySelector('[data-ob-pj-ship-close]');
    fire(win, x);
    await flush();
    check('Ship Cancel with content opens a discard confirm',
      !!win.document.querySelector('[data-ob-pj-confirm]') &&
      !!win.document.querySelector('[data-ob-pj-ship-sheet]'));
  }
  {
    // 23. Cancel (×) with an empty textarea closes immediately (no confirm).
    const { win } = await makeEnv(async () => jsonResp({ projects: [] }));
    await flush();
    win.MobileProjects.openShipModal('orbit');
    const scrim = win.document.querySelector('[data-ob-pj-ship-scrim]');
    const x = scrim.querySelector('[data-ob-pj-ship-close]');
    fire(win, x);
    await flush();
    check('Ship Cancel with empty textarea closes without a confirm',
      !win.document.querySelector('[data-ob-pj-ship-sheet]') &&
      !win.document.querySelector('[data-ob-pj-confirm]'));
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 6 — Completions sub-view
  // ════════════════════════════════════════════════════════════════════
  console.log('\nCompletions sub-view:');
  {
    const { win } = await makeEnv(async () => jsonResp({ entries: [] }));
    await ready(win);
    const T = win.MobileProjects.__test;
    T.setActive('orbit', 'completions');
    const entries = [
      { number: '2167', description: 'Handoff update', status: '✅ Shipped', commit: 'abc1234', date: '2026-05-30', notes: 'all good' },
      { number: '2165', description: 'Stripe webhook', status: '❌ Failed', commit: null, date: '2026-05-29', notes: 'broke' },
      { number: '2158', description: 'Apollo UI', status: '⚠️ Partial', date: '2026-05-28' },
    ];
    T.injectCompletions('orbit', entries, 'ready');

    // 24. Completions sub-view renders one row per entry.
    const chtml = T.completionsBodyHtml();
    const rowCount = (chtml.match(/data-ob-pj-comp=/g) || []).length;
    check('completions sub-view renders rows from mock data', rowCount === 3);

    // 25. Status emoji reflects shipped/failed/partial.
    check('completion rows show ✅ / ❌ / ⚠️ status emoji',
      chtml.indexOf('✅') !== -1 && chtml.indexOf('❌') !== -1 && chtml.indexOf('⚠️') !== -1);

    // 26. Completions empty state renders.
    T.injectCompletions('orbit', [], 'ready');
    check('completions empty state renders', /No completions yet/.test(T.completionsBodyHtml()));

    // 27. Completions error state renders with Retry.
    T.injectCompletions('orbit', [], 'error');
    check('completions error state renders with Retry',
      /Couldn’t load completions/.test(T.completionsBodyHtml()) && /data-ob-pj-retry="completions"/.test(T.completionsBodyHtml()));

    // 28. Tapping a completion row pushes a detail with number/commit/notes.
    T.injectCompletions('orbit', entries, 'ready');
    const detailHtml = T.completionDetailHtml(entries[0]);
    check('completion detail shows number, commit hash, and notes',
      /#2167/.test(detailHtml) && /abc1234/.test(detailHtml) && /all good/.test(detailHtml));

    const content = win.document.getElementById('ob-content');
    content.innerHTML = '<div class="ob-pj-detail">' + T.completionsBodyHtml() + '</div>';
    const crow = content.querySelector('[data-ob-pj-comp="2167"]');
    fire(win, crow);
    await flush(); await flush();
    check('tapping a completion row pushes a detail view',
      !!win.document.querySelector('.ob-pj-cdetail'));
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 7 — Docs sub-view
  // ════════════════════════════════════════════════════════════════════
  console.log('\nDocs sub-view:');
  {
    const { win } = await makeEnv(async () => jsonResp({}, 404));
    await flush();
    const T = win.MobileProjects.__test;
    T.setActive('orbit', 'docs');

    // 29. Docs sub-view renders pre-wrapped text.
    T.injectDocs('orbit', '# Orbit\nHello docs', 'CLAUDE.md', 'ready');
    const dhtml = T.docsBodyHtml();
    check('docs sub-view renders pre-wrapped text',
      /<pre>/.test(dhtml) && /Hello docs/.test(dhtml) && /CLAUDE\.md/.test(dhtml));

    // 30. Docs empty state renders when there is no content.
    T.injectDocs('orbit', '', '', 'ready');
    check('docs empty state renders when no content', /No docs found/.test(T.docsBodyHtml()));

    // 31. Docs error state renders with Retry.
    T.surf.docs.state = 'error';
    check('docs error state renders with Retry',
      /Couldn’t load docs/.test(T.docsBodyHtml()) && /data-ob-pj-retry="docs"/.test(T.docsBodyHtml()));
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 8 — never render fake data on fetch error
  // ════════════════════════════════════════════════════════════════════
  console.log('\nNo fake data on error:');
  {
    const { win } = await makeEnv(async () => { throw new Error('network down'); });
    await flush(); await flush(); await flush();
    const T = win.MobileProjects.__test;
    // 32. After a failed /projects fetch, the list shows an error — not rows.
    const html = T.listInnerHtml();
    check('no project rows rendered on fetch error (error state instead)',
      (html.match(/data-ob-pj-proj=/g) || []).length === 0 &&
      /Couldn’t load projects/.test(html));
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 9 — Git/Deploy sub-view
  // ════════════════════════════════════════════════════════════════════
  console.log('\nGit/Deploy sub-view:');
  {
    const { win } = await makeEnv(async () => jsonResp({ commits: [] }));
    await ready(win);
    const T = win.MobileProjects.__test;
    T.setActive('orbit', 'git');

    // 33. Git sub-view returns loading skeleton before data resolves (Async Pattern)
    T.injectGit('orbit', [], [], 'loading');
    check('git/deploy sub-view renders a spinner when loading',
      /Loading git/.test(T.gitBodyHtml()) || /ob-pj-spin/.test(T.gitBodyHtml()));

    // 34. Commits are rendered correctly
    const commits = [
      { hash: 'abcdef1234567890', shortHash: 'abcdef1', subject: 'scaffold builds UI', author: 'Sivant', date: '2026-05-31T12:00:00Z' }
    ];
    const deploys = [
      { id: 'dep1', source: 'vercel', status: 'success', projectName: 'orbit', slug: 'orbit', ts: '2026-05-31T11:00:00Z' }
    ];
    T.injectGit('orbit', commits, deploys, 'ready');
    const ghtml = T.gitBodyHtml();
    check('git sub-view renders commits with shortHash and author',
      /abcdef1/.test(ghtml) && /Sivant/.test(ghtml) && /scaffold builds UI/.test(ghtml));

    // 35. Deploys filtered by slug are rendered correctly
    check('deploy status surfaces with correct source and title',
      /Vercel · orbit/.test(ghtml) && /deployed/.test(ghtml));

    // 36. Trigger deploy button is disabled with Desktop tooltip/aria-label
    check('trigger deploy button is disabled with desktop message',
      /disabled/.test(ghtml) && /Deploy management only available on Desktop/.test(ghtml));

    // 37. Empty deploys state handled correctly
    T.injectGit('orbit', commits, [], 'ready');
    check('empty deploys show No deploys recorded',
      /No deploys recorded/.test(T.gitBodyHtml()));

    // 38. 401/404 handling for Git log returns correct error states
    T.surf.git.state = 'error';
    T.surf.git.err = 'Permission Denied';
    check('git error state renders Permission Denied',
      /Permission Denied/.test(T.gitBodyHtml()) && /data-ob-pj-retry="git"/.test(T.gitBodyHtml()));

    T.surf.git.err = 'Resource not found';
    check('git error state renders Resource not found',
      /Resource not found/.test(T.gitBodyHtml()));
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 10 — Builds sub-view
  // ════════════════════════════════════════════════════════════════════
  console.log('\nBuilds sub-view:');
  {
    const { win } = await makeEnv(async () => jsonResp([]));
    await ready(win);
    const T = win.MobileProjects.__test;
    T.setActive('orbit', 'builds');

    // 39. Builds sub-view returns loading skeleton before data resolves
    T.injectBuilds('orbit', [], 'loading');
    check('builds sub-view renders a spinner when loading',
      /Loading builds/.test(T.buildsBodyHtml()) || /ob-pj-spin/.test(T.buildsBodyHtml()));

    // 40. Builds history renders rows with correct exit code statuses
    const builds = [
      { id: 1, target: 'android-debug', exit_code: 0, started_at: '2026-05-31T10:00:00Z', ended_at: '2026-05-31T10:10:00Z', duration_ms: 600000 },
      { id: 2, target: 'ios-release', exit_code: 1, started_at: '2026-05-31T11:00:00Z', ended_at: '2026-05-31T11:05:00Z', duration_ms: 300000 }
    ];
    T.injectBuilds('orbit', builds, 'ready');
    win.App = { user: { can: (p) => p === 'build' } }; // Mock build permission
    const bhtml = T.buildsBodyHtml();
    check('builds history renders rows with correct exit code status labels',
      /Completed/.test(bhtml) && /Failed/.test(bhtml) && /build #1/.test(bhtml) && /build #2/.test(bhtml));

    // 41. The retired surface explains where release actions moved.
    check('build history is explicitly read-only and points to Dispatch',
      /Read-only build history/.test(bhtml) && /Release actions moved to Dispatch/.test(bhtml));

    // 42. Permissions cannot restore the retired write control.
    win.App.user.can = () => false;
    check('Build & Ship button is omitted regardless of permissions',
      !/Build &amp; Ship/.test(T.buildsBodyHtml()));

    // 43. A running legacy record remains viewable but cannot expose actions.
    win.App.user.can = () => true;
    const buildsRunning = [
      { id: 3, target: 'android-debug', exit_code: null, started_at: '2026-05-31T12:00:00Z', ended_at: null }
    ];
    T.injectBuilds('orbit', buildsRunning, 'ready');
    check('running legacy history exposes no Build & Ship control',
      !/Build &amp; Ship/.test(T.buildsBodyHtml()));

    // 44. Live Log view renders scrollable code area and scroll button
    T.surf.builds.activeBuildId = 3;
    T.surf.builds.logLines = ['Compiling assets...', 'Done.'];
    const logHtml = T.buildsBodyHtml();
    check('active build log remains readable without a legacy cancel action',
      /Compiling assets\.\.\./.test(logHtml) && /Pause Auto-scroll/.test(logHtml) && !/Cancel Build/.test(logHtml));

    // 45. Stable SSE: retry banner shows when connection lost
    T.surf.builds.connectionState = 'retrying';
    check('connection lost retry banner renders in active log view',
      /Connection lost, retrying\.\.\./.test(T.buildsBodyHtml()));

    // 46. SSE failure fallback: Failed log stream displays initiated but log connection failed warning banner
    T.surf.builds.connectionState = 'failed-init';
    check('warning banner for failed stream initiation renders in active log view',
      /Build process initiated but log connection failed/.test(T.buildsBodyHtml()));

    // 47. 401/404 handling for Builds returns correct error states
    T.surf.builds.activeBuildId = null;
    T.surf.builds.state = 'error';
    T.surf.builds.err = 'Permission Denied';
    check('builds error state renders Permission Denied',
      /Permission Denied/.test(T.buildsBodyHtml()) && /data-ob-pj-retry="builds"/.test(T.buildsBodyHtml()));

    T.surf.builds.err = 'Resource not found';
    check('builds error state renders Resource not found',
      /Resource not found/.test(T.buildsBodyHtml()));
  }

  // ── summary ───────────────────────────────────────────────────────────
  console.log(`\n${'─'.repeat(48)}`);
  console.log(`PASS ${pass} · FAIL ${fail}`);
  if (fail) { console.log('Failed:'); failures.forEach(f => console.log('  - ' + f)); }
  process.exit(fail ? 1 : 0);
}

run().catch(e => { console.error('Harness crashed:', e); process.exit(2); });
