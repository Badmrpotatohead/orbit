// Orbit demo mode — "Your first 5 minutes with Orbit": the first-run scenes. Owner: features workstream.
//
// Every screen here is the dashboard's own code on demo data; this file only stands in for what Electron's main process and
// Orbit's server would answer:
//   first-launch / first-launch-noagents  the first-launch overlay (src/dashboard.html #first-launch-overlay): Terms, First time
//       here, GitHub / Google, liftoff, Launch Orbit. window.orbit.firstLaunch (electron/preload.cjs) is
//       answered in the page: choosePath resolves as a finished sign-in (no OAuth window, no network), installDcg as installed.
//       The agent-detection line is the one thing not run by the dashboard's own code (see AGENTS below).
//   apollo-welcome   Apollo's onboarding greeting (electron/apollo-window.js openApolloWindow: "[CTA:jump_in|Jump right in]
//       [CTA:build_together|Walk me through it]"), typed by Apollo's own apolloTypeOnboardingTurn, the real CTA click, Apollo's
//       reply, then a ring on the sidebar's Import pill drawn by the dashboard's own applyHighlight (target projects-import-button).
//   import-wizard    the Import wizard (openProjectImportWizard) with window.orbit.importProject answered in the page, then the
//       post-import git history card (_psmGitBootstrapDryRun / _psmGitBootstrapImport) on POST /api/projects/:slug/git-bootstrap.
//   first-prompt     a fresh Apollo thread drafts Acme Web #144 "Change the page title to Hello Orbit", Apollo's gate card, then
//       the Launchpad approve -> Queued -> Running.
//   cli-message      #144 running in Acme Web's CLI tab; a Message Agent note is typed and sent, the agent answers it.
//   completions      Acme Web > Completions with #144 shipped on top; an older Acme Web row is a ghost ship under Flagged.
//
// Fresh workspace: first-launch(-noagents), apollo-welcome and import-wizard start with no projects, an empty Pipeline and no
// Apollo history (or ?fresh=1 on any URL). Everything is fake: Acme Web / Acme API / Pocket Notes,
// the account demo@acme.test. Marks (seconds from the scene start, plus `pageAt`, seconds from navigation
// start, so a capture can line them up with the page clock) are in __demo.state.firstRun.<scene>Marks.
(() => {
  const demo = window.__demo;
  if (!demo || demo.__firstRunLoaded) return;
  demo.__firstRunLoaded = true;
  const S = demo.state;
  const U = S.util;
  const fx = demo.fixtures;
  const isFrame = demo.frame === 'apollo';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const now = () => Date.now();

  const FRESH_SCENES = new Set(['first-launch', 'first-launch-noagents', 'apollo-welcome', 'import-wizard']);
  if (!isFrame && !S.firstRun) {
    const scene = U.params.get('scene');
    S.firstRun = { fresh: FRESH_SCENES.has(scene) || U.params.get('fresh') === '1', imported: new Set(), statusServed: false };
  }
  const FR = S.firstRun || { fresh: false, imported: new Set() };

  // #144 scenes: #143 (the cast's live run) has already shipped, so its replay is not pre-started (cli-replay.js reads this at load).
  const TITLE_SCENES = new Set(['first-prompt', 'cli-message', 'completions']);
  if (!isFrame && TITLE_SCENES.has(U.params.get('scene'))) window.__DEMO_CLI_AUTOSTART = false;

  // ── fresh workspace ────────────────────────────────────────────────────
  if (FR.fresh) {
    if (!isFrame) {
      FR.savedItems = S.queue.items.splice(0);      // an empty Pipeline: nothing queued, run or shipped yet
      S.queue.dataVersion = (S.queue.dataVersion || 1) + 1;
      if (S.apollo) S.apollo.convos = [];
      window.__DEMO_CLI_AUTOSTART = false;          // no agent session is running (cli-replay.js reads this at load)
    }
    // Only the projects imported in this visit exist (fixtures/index.js statusList builds the rows).
    const allStatus = fx['GET /status'];
    fx['GET /status'] = (ctx) => {
      FR.statusServed = true;
      const rows = typeof allStatus === 'function' ? allStatus(ctx) : (allStatus || []);
      return rows.filter((r) => FR.imported.has(r.slug)).map((r) => ({ ...r, created_at: U.iso(0).slice(0, 10) }));   // added today
    };
    const order = fx['GET /config/project-order'];
    fx['GET /config/project-order'] = () => (Array.isArray(order) ? order : []).filter((slug) => FR.imported.has(slug));
    fx['GET /api/git/sidebar-statuses'] = () => ({ statuses: Object.fromEntries([...FR.imported].map((slug) =>
      [slug, { isRepo: true, branch: 'main', dirty: false, sidebarDirty: false, ahead: 0, behind: 0, pending: false }])) });
  }

  if (isFrame) return;   // the Apollo window shares this state; everything below drives the dashboard document

  // ── stand-ins for Electron's main process (window.orbit.firstLaunch / importProject) ──
  // window.orbit must not exist while the dashboard boots (features/native-approval.js installs it once the page is tagged
  // is-web-tunnel); these are added to it when a scene needs them, never earlier.
  const bridge = () => { if (!window.orbit) window.orbit = {}; return window.orbit; };

  const AGENTS = ['Claude Code', 'Codex', 'Grok CLI'];
  function installFirstLaunchBridge({ agents }) {
    bridge().firstLaunch = {
      // A first-time sign-in that has finished: the real choosePath opens the provider in a browser and resolves after the callback.
      // Nothing opens here and nothing leaves the page; the account is the demo's (demo@acme.test).
      choosePath: async (path) => { await sleep(1000); return { ok: true, state: { firstLaunch: true, firstLaunchPath: path, firstLaunchAttempted: true } }; },
      installDcg: async () => { await sleep(500); return agents.length ? { status: 'success', agentResults: [] } : { status: 'not-applicable', agentResults: [] }; },
    };
  }
  // main -> renderer 'first-launch:agent-detection' (src/dashboard.html onAgentDetection). That listener is registered while the
  // page parses, when the demo cannot have a window.orbit yet, so the result is written the way _setFirstLaunchAgentDetectionMessage
  // writes it (same element, data-state and spans), with the message the listener builds.
  function showAgentDetection(foundNames) {
    const found = foundNames.length > 0;
    const names = foundNames.join(', ').replace(/, ([^,]*)$/, foundNames.length > 2 ? ', and $1' : ' and $1');
    const message = found ? `✓ Found ${names || 'coding agent'}` : 'No coding agents found — Apollo can help you set one up';
    const el = document.getElementById('flo-liftoff-status');
    if (!el) return message;
    el.dataset.state = found ? 'found' : 'none';
    el.innerHTML = '';
    const spinner = document.createElement('span');
    spinner.className = 'flo-agent-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'flo-agent-status-text';
    text.textContent = message;
    el.append(spinner, text);
    return message;
  }

  // The project the Import wizard finds in C:\Projects\acme-web (fixtures/index.js cast).
  const IMPORT = { name: 'Acme Web', slug: 'acme-web', path: 'C:\\Projects\\acme-web', type: 'web-app', stack: 'Next.js' };
  function installImportBridge() {
    bridge().importProject = {
      checkGoogleKey: async () => ({ hasKey: false, key: null }),
      pickFolder: async () => { await sleep(700); return IMPORT.path; },
      scanDirectory: async (root) => {
        await sleep(1500);
        const hit = String(root || '').replace(/[\\/]+$/, '').toLowerCase() === IMPORT.path.toLowerCase();
        return { projects: hit ? [{ name: IMPORT.name, path: IMPORT.path, type: IMPORT.type, stack: IMPORT.stack, slug: IMPORT.slug,
          alreadyRegistered: FR.imported.has(IMPORT.slug), checked: !FR.imported.has(IMPORT.slug) }] : [] };
      },
      analyzeProject: async () => {
        await sleep(1200);
        return { detectedStack: 'Next.js, TypeScript, Tailwind', commitCount: 214, lastActivity: `${U.iso(60 * 20).slice(0, 10)} 18:42:10 +0000`,
          truncatedCommits: false, hasClaudeMd: false, hasCompletionLog: false };
      },
      importProjects: async (list) => {
        await sleep(700);
        const results = (list || []).map((p) => {
          const known = S.cast.bySlug[p.slug];
          if (known) FR.imported.add(p.slug);
          return known ? { slug: p.slug, name: p.name, ok: true } : { slug: p.slug, name: p.name, ok: false, error: 'Only the demo projects can be imported here.' };
        });
        S.queue.dataVersion = (S.queue.dataVersion || 1) + 1;
        return { ok: true, results };
      },
    };
  }

  // POST /api/projects/:slug/git-bootstrap (src/routes/settings.js -> src/git-bootstrap.js bootstrapProjectFromGit): the dry run
  // offers to build a history; the real run stores the commits as history "from git". A project that never used Orbit has no
  // native-format commits, so nothing is "recovered" and the counter is unchanged.
  const SUBJECTS = ['feat: product grid with filters', 'fix: cart badge count after quantity edits', 'feat: checkout address form',
    'chore: upgrade Next.js', 'feat: account orders page'];
  demo.route('POST', /^\/api\/projects\/([a-z0-9-]+)\/git-bootstrap$/, async (ctx) => {
    const slug = ctx.match[1];
    if (!S.cast.bySlug[slug]) return { __status: 404, __body: { outcome: 'error', error: `Project '${slug}' not found.` } };
    const dry = !!(ctx.body && ctx.body.dryRun === true);
    await sleep(dry ? 1000 : 1300);
    const counts = { native: 0, foreign: 206, excludedAuto: 8, unparseable: 0 };
    const head = U.hex(`${slug}-head`, 40);
    const base = { outcome: 'ok', parser_version: 1, HEAD: head, path_prefix: '', commit_count: 214, counts,
      ratio: `${counts.native} of ${counts.native + counts.foreign} commits use Orbit's format and can be recovered; ${counts.foreign} use another format and will appear as history from git.`,
      merge_handling: 'Merge-parent hashes are preserved; changed paths are flattened and de-duplicated across parents.',
      native_gap_diagnostics: null, samples: { native: [], foreign: [], unparseable: [] } };
    if (dry) {
      return { ...base, message: 'This repo has 214 commits. Build a history from them?', action: null, dry_run: true,
        attestation: { token: `demo-attest-${U.hex(slug, 16)}`, project: slug, HEAD: head, commit_count: 214 } };
    }
    const samples = SUBJECTS.map((subject, i) => {
      const hash = U.hex(`${slug}-commit-${i}`, 40);
      return { source: 'git-import', source_commit_hash: hash, parse_kind: 'foreign-format', label: 'From git history',
        detail: `reconstructed from commit ${hash.slice(0, 7)}; not completed through Orbit.`, subject };
    });
    return { ...base, dry_run: false, persisted: 206, persistence_complete: true, missing_from_current_history: 0,
      counter_update: 'unchanged-no-native-commits', counter_before: 1, counter_after: 1, active_queue_items: 0,
      message: `${counts.native} recovered, ${counts.unparseable} couldn't be read — view samples.`, derived_samples: samples, stored_entry_count: 206 };
  });
  // Choosing a path in Apollo's greeting (POST /api/onboarding/path, src/routes/onboarding.js) and the nonce it reads first.
  demo.route('POST', /^\/api\/onboarding\/path$/, (ctx) => ({ ok: true, path: (ctx.body && ctx.body.path) || 'power' }));

  // ── Apollo turns these scenes script (fixtures/apollo.js runs S.chatHandlers first) ──
  const kit = () => S.apolloKit;
  const textOf = (m) => String((m && ((m.parts && m.parts[0] && m.parts[0].text) || m.content)) || '');
  const TITLE = 'Change the page title to Hello Orbit';
  const nextWebNumber = () => String(Math.max(S.cast.bySlug['acme-web'].lastN, ...S.queue.items.filter((r) => r.project === 'acme-web').map((r) => Number(r.promptNumber) || 0)) + 1);
  const titleDraft = (n) => `[Orbit] Prompt #${n} — ${TITLE}\ncomplexity: low\n\n## Task\nChange the storefront's page title (the browser tab) from "Acme Web" to "Hello Orbit".\n\n## Verification\n- the home page's tab reads "Hello Orbit"`;
  // A model takes a moment before its first token; the shim awaits a returned promise.
  const after = (ms, body) => new Promise((resolve) => setTimeout(() => resolve(body), ms));
  S.chatHandlers = S.chatHandlers || [];
  if (!S.firstRunChat) {
    S.firstRunChat = true;
    S.chatHandlers.push((msgs, text) => {
      const k = kit();
      if (!k) return null;
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user') || null;
      const lastUserText = textOf(lastUser);
      // Apollo's greeting, "Jump right in": the path for your own project (src/apollo/onboarding-milestones.js: "Keep them out of
      // the Qubic demo"; "Offer + New Project or Import, both in the top left"). The wording is the model's in the product.
      if (/^\[CTA_RESPONSE:jump_in\|/.test(lastUserText)) {
        const answer = "Great, let's get your real work in here. Bring in a project you already have with **Import**, or start a new one with **+ New Project**. Both are at the top left of the sidebar, under Projects.";
        return after(900, k.sse([...k.chunks(answer), { type: 'done', usage: { input: 1600, output: 70 }, byok: false }]));
      }
      if (/^\[CTA_RESPONSE:build_together\|/.test(lastUserText)) {
        const answer = "Let's build a tiny game together: Qubic. I'll set it up and you pick how it looks.";
        return after(900, k.sse([...k.chunks(answer), { type: 'done', usage: { input: 1500, output: 30 }, byok: false }]));
      }
      // "Change the page title to Hello Orbit" -> the drafted prompt; "Yes" -> the gated orbit_queue_prompt call.
      const drafted = [...msgs].reverse().find((m) => m.role === 'model' && textOf(m).includes(`— ${TITLE}`));
      const queued = S.queue.items.find((r) => r.project === 'acme-web' && r.description === TITLE);
      if (/page title/i.test(text) && /hello orbit/i.test(text) && !drafted) {
        const n = nextWebNumber();
        const answer = `Here's a small prompt for **Acme Web**:\n\n\`\`\`\n${titleDraft(n)}\n\`\`\`\n\nWant me to queue it?`;
        return after(1100, k.sse([...k.chunks(answer), { type: 'done', usage: { input: 2400, output: 120 }, byok: false }]));
      }
      if (drafted && !queued && /^\s*(yes|yep|sure|ok(ay)?|go ahead|queue it|do it)\b/i.test(text)) {
        const n = (textOf(drafted).match(/Prompt #(\d+)/) || [])[1] || nextWebNumber();
        const content = titleDraft(n);
        const args = { project: 'acme-web', content, complexity: 'low' };
        const approvalId = k.stage({ project: 'acme-web', description: TITLE, complexity: 'low', content });
        const toolId = `call_${approvalId.slice(7)}`;
        const card = k.gateCard(args);
        return after(700, k.sse([
          ...k.chunks('Queuing it on Acme Web. Approve the card below and it goes to the Launchpad, where it still waits for your approval before it runs.'),
          { type: 'tool_use', id: toolId, name: 'orbit_queue_prompt', input: args },
          { type: 'tool_result', id: toolId, name: 'orbit_queue_prompt', input: args, ok: true,
            output: { result: { confirmation_required: true, approvalId, confirmationCard: card, summary: card.description } } },
          ...k.chunks('\n\nNothing has been queued yet.'),
          { type: 'done', usage: { input: 2600, output: 90 }, byok: false },
        ]));
      }
      // The turn Apollo continues with once its gate card was approved (the tool result comes back to it).
      if (drafted && queued && /^\s*(yes|yep|sure|ok(ay)?|go ahead|queue it|do it)\b/i.test(text)) {
        const answer = `Queued **#${queued.promptNumber}** for Acme Web. It's on the Launchpad, waiting for your approval. Nothing runs until you approve it there.`;
        return after(600, k.sse([...k.chunks(answer), { type: 'done', usage: { input: 2700, output: 40 }, byok: false }]));
      }
      return null;
    });
  }

  // ── scene helpers ──────────────────────────────────────────────────────
  const wait = async (fn, timeout = 8000, step = 80) => {
    const t0 = now();
    while (now() - t0 < timeout) { try { const v = fn(); if (v) return v; } catch { /* keep waiting */ } await sleep(step); }
    return null;
  };
  function clock(name) {
    const t0 = now();
    const marks = (FR[`${name}Marks`] = { pageAt: Math.round(performance.now() / 100) / 10 });
    return {
      t0,
      mark(key) { marks[key] = Math.round((now() - t0) / 100) / 10; },
      async at(s) { const ms = s * 1000 - (now() - t0); if (ms > 0) await sleep(ms); },
    };
  }
  async function typeInto(get, text, perChar = 45) {
    for (let i = 1; i <= text.length; i++) {
      const el = get();
      if (!el) return;
      if (el.ownerDocument.activeElement !== el) el.focus();
      el.value = text.slice(0, i);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(perChar);
    }
  }
  const visible = (el) => !!(el && el.offsetParent !== null);
  const buttonByText = (root, re) => [...(root || document).querySelectorAll('button')].find((b) => re.test((b.textContent || '').replace(/\s+/g, ' ').trim()) && visible(b)) || null;
  const background = (fn) => { (async () => { try { await fn(); } catch (e) { console.warn('[demo] first-run scene step failed', e); } })(); };
  const manual = () => { if (S.scn) S.scn.manual = true; };
  const scenes = (demo.scenes = demo.scenes || {});

  // ── first-launch ──────────────────────────────────────────────────────
  function firstLaunchScene(name, agents) {
    return {
      title: agents.length ? 'First launch: Terms, First time here, sign in, Ready to lift off (agents found), Launch Orbit'
        : 'First launch with no coding agents found: Apollo can help set one up',
      async run() {
        manual();
        await demo.ui.reset();
        installFirstLaunchBridge({ agents });
        if (typeof window.showFirstLaunchOverlay !== 'function') throw new Error('no first-launch overlay');
        window.showFirstLaunchOverlay({ firstLaunch: true, ready: true });
        const overlay = document.getElementById('first-launch-overlay');
        const c = clock(name === 'first-launch' ? 'firstLaunch' : 'firstLaunchNoagents');
        c.mark('welcome');
        background(async () => {
          await c.at(1.5);
          const tos = document.getElementById('flo-consent-tos');
          if (tos && !tos.checked) tos.click();                    // onchange -> _floUpdateConsentGate: both choices brighten
          c.mark('termsTicked');
          await c.at(2.5);
          document.getElementById('first-launch-first-time')?.click();   // firstLaunchSignIn('first_time')
          c.mark('firstTimeClicked');
          await wait(() => visible(document.getElementById('flo-btn-github')), 3000, 40);
          c.mark('signin');
          await c.at(4.0);
          await wait(() => document.getElementById('flo-btn-github') && !document.getElementById('flo-btn-github').disabled, 2000, 40);
          c.mark('buttonsEnabled');
          await c.at(6.0);
          document.getElementById('flo-btn-github')?.click();      // firstLaunchChoose -> window.orbit.firstLaunch.choosePath
          c.mark('githubClicked');
          await wait(() => overlay && overlay.dataset.screen === 'liftoff', 4000, 40);
          c.mark('liftoff');
          await c.at(9.0);
          showAgentDetection(agents);
          c.mark(agents.length ? 'agentsFound' : 'noAgents');
          await c.at(10.5);
          const launch = document.getElementById('flo-liftoff-btn');
          launch?.focus();
          c.mark('launchHover');
          await sleep(350);
          launch?.click();                                          // installDcg, then finishFirstLaunchLiftoff (the shatter)
          c.mark('launchClicked');
          await wait(() => !document.getElementById('first-launch-overlay') || document.getElementById('first-launch-overlay').dataset.visible !== 'true', 5000, 50);
          c.mark('dashboard');
        });
      },
    };
  }
  // Orbit opens on the overlay: show it as soon as the dashboard has defined it, not only when the scene starts after boot.
  if (/^first-launch/.test(U.params.get('scene') || '')) {
    (async () => {
      const show = await wait(() => typeof window.showFirstLaunchOverlay === 'function' && document.getElementById('first-launch-overlay') && window.showFirstLaunchOverlay, 15000, 30);
      if (show) show({ firstLaunch: true, ready: true });
    })();
  }
  scenes['first-launch'] = firstLaunchScene('first-launch', AGENTS);
  scenes['first-launch-noagents'] = firstLaunchScene('first-launch-noagents', []);

  // ── Apollo's window ────────────────────────────────────────────────────
  async function openApolloFrame() {
    const pill = document.getElementById('apollo-pill-btn');
    let panel = document.getElementById('orbit-demo-apollo');
    if (!panel || panel.hidden) pill?.click();          // demo-chrome.js opens the Apollo window on the titlebar pill
    panel = await wait(() => document.getElementById('orbit-demo-apollo'), 4000);
    const frame = panel && panel.querySelector('iframe');
    const ready = await wait(() => {
      const w = frame && frame.contentWindow;
      const d = frame && frame.contentDocument;
      return w && d && d.readyState === 'complete' && d.getElementById('apollo-messages') && typeof w.apolloTypeOnboardingTurn === 'function' && w;
    }, 20000, 120);
    return ready ? { panel, frame, fw: frame.contentWindow, fd: frame.contentDocument } : null;
  }
  // The Pipeline panel. On an empty queue the dashboard's first poll matches the startup hash, so the panel keeps its
  // "Loading…" placeholder (seen here, likely the product too); the panel's own renderer, forced once, draws its real empty state.
  async function openPipelinePanel() {
    demo.ui.home();
    if (!demo.ui.pipelineOpen()) document.getElementById('rp-btn-pipeline')?.click();
    await wait(() => demo.ui.pipelineOpen(), 3000);
    await sleep(500);
    const content = document.getElementById('rp-pipeline-content');
    if (content && !content.querySelector('.rp-pipeline-card') && /Loading/.test(content.textContent || '') && typeof window.rpPipelineRender === 'function') {
      try { window.rpPipelineRender({ force: true, reason: 'demo-empty-queue' }); } catch { /* keeps the placeholder */ }
    }
  }
  function placeApollo(panel, { besidePipeline = false } = {}) {
    if (!panel) return;
    const rp = document.getElementById('right-panel-grid');
    const left = 270;
    if (besidePipeline && rp && rp.getBoundingClientRect().width > 50) panel.style.width = `${Math.max(640, Math.min(880, rp.getBoundingClientRect().left - left - 14))}px`;
    panel.style.left = `${left}px`;
  }
  function closeArtifactsRail(fd) {
    const close = fd && fd.querySelector('.apollo-artifacts-close-btn');
    if (close && close.offsetParent !== null) close.click();
  }
  // Apollo reopens its onboarding card (the Artifacts rail) after every turn; close it each time, as a person would.
  function keepArtifactsRailClosed(fd, ms) {
    const t = setInterval(() => closeArtifactsRail(fd), 250);
    setTimeout(() => clearInterval(t), ms);
  }

  // ── apollo-welcome ────────────────────────────────────────────────────
  const GREETING = "Hey — I'm Apollo, your Orbit AI co-pilot. Want to jump straight into setting up Orbit for your real work, or build something fun together so I can show you the ropes?\n\n[CTA:jump_in|Jump right in][CTA:build_together|Walk me through it]";
  scenes['apollo-welcome'] = { title: "Apollo's welcome on a fresh workspace: Jump right in, then Apollo points to Import (top left)", async run() {
    manual();
    await demo.ui.reset();
    await openPipelinePanel();
    const c = clock('apolloWelcome');
    c.mark('apolloOpening');
    const a = await openApolloFrame();
    if (!a) throw new Error('Apollo did not open');
    placeApollo(a.panel, { besidePipeline: true });
    keepArtifactsRailClosed(a.fd, 16000);
    c.mark('apolloOpen');
    background(async () => {
      await c.at(Math.max(1.0, (now() - c.t0) / 1000 + 0.3));
      closeArtifactsRail(a.fd);
      a.fw.apolloTypeOnboardingTurn(GREETING);                   // electron/apollo-window.js's onboarding opening, typed
      c.mark('greeting');
      await wait(() => a.fd.querySelector('.apollo-cta-row .apollo-cta-btn'), 6000, 50);
      c.mark('buttons');
      await c.at(Math.max(4.5, (now() - c.t0) / 1000 + 1.2));
      const jump = [...a.fd.querySelectorAll('.apollo-cta-btn')].find((b) => b.dataset.ctaId === 'jump_in');
      jump?.click();                                             // the real CTA handler: POST /api/onboarding/path, then a hidden turn
      c.mark('jumpClicked');
      await wait(() => (a.fw._apolloMessages || []).some((m) => m && m.role === 'model' && /top left/.test(((m.parts || [])[0] || {}).text || '')) && !a.fw._apolloStreaming, 8000, 60);
      c.mark('reply');
      await sleep(300);
      closeArtifactsRail(a.fd);                                  // Apollo reopens its onboarding card after a turn
      await c.at(Math.max(6.5, (now() - c.t0) / 1000 + 0.6));
      // The ring is the dashboard's own highlight (src/onboarding-highlight.js, target projects-import-button). In the product this
      // reply only names Import in words: model-written [ACTION:highlight] markers are stripped from streamed replies.
      if (typeof window.applyHighlight === 'function') {
        await window.applyHighlight({ target: 'projects-import-button', style: 'pulse', message: null, autoClear: true, timeout: 30000 }).catch(() => {});
      }
      if (document.querySelector('#sidebar-pills-row [class*="onboarding-highlight"]')) c.mark('importHighlighted');
    });
  } };

  // ── import-wizard ─────────────────────────────────────────────────────
  scenes['import-wizard'] = { title: 'Import: Select Folder, Discover, Analyze, Review & Import, then Build history from 214 commits', async run() {
    manual();
    await demo.ui.reset();
    installImportBridge();
    demo.ui.closePipeline();
    const importBtn = await wait(() => document.querySelector('#sidebar-pills-row button[title="Import Project"]'), 6000);
    if (!importBtn) throw new Error('no Import button');
    const c = clock('importWizard');
    importBtn.click();                                          // openProjectImportWizard()
    c.mark('importClicked');
    const win = await wait(() => (state.windows || []).find((w) => w.tabs.some((t) => t.type === 'import-project-wizard')), 4000);
    if (win) {
      const ws = document.getElementById('workspace');
      const W = ws ? ws.offsetWidth : 1600, H = ws ? ws.offsetHeight : 900;
      demo.ui.layout(win, { x: Math.max(14, Math.round((W - 900) / 2)), y: 24, width: Math.min(900, W - 28), height: Math.min(780, H - 48) });
    }
    const body = () => document.querySelector('[id^="ipw-body-"]');
    background(async () => {
      await c.at(0.5);
      buttonByText(body(), /Browse/)?.click();                    // _ipwPickFolder -> window.orbit.importProject.pickFolder
      await wait(() => document.getElementById('ipw-path') && document.getElementById('ipw-path').value, 3000, 40);
      c.mark('folderPicked');
      await c.at(2.0);
      buttonByText(body(), /Scan for Projects/)?.click();         // step 2: Discover ("Scanning...")
      c.mark('discover');
      await wait(() => buttonByText(body(), /Continue with 1 selected/), 5000, 50);
      c.mark('discovered');
      await c.at(4.0);
      buttonByText(body(), /Continue with 1 selected/)?.click();  // step 3: Analyze
      c.mark('analyze');
      await wait(() => buttonByText(body(), /^Review/), 5000, 50);
      c.mark('analyzed');
      await c.at(6.0);
      buttonByText(body(), /^Review/)?.click();                   // step 4: Review & Import
      c.mark('review');
      await c.at(7.0);
      const consent = body() && [...body().querySelectorAll('input[type="checkbox"]')].find((i) => /I understand, proceed/.test((i.closest('label') || {}).textContent || ''));
      if (consent && !consent.checked) consent.click();
      c.mark('consent');
      await sleep(450);
      buttonByText(body(), /^download\s*Import 1 Project$|^Import 1 Project$/)?.click();   // _ipwExecuteImport
      c.mark('importStarted');
      await wait(() => /Reading/.test((body() && body().textContent) || '') && document.querySelector('[id^="ipw-git-bootstrap-"]'), 5000, 40);
      c.mark('readingHistory');
      await wait(() => buttonByText(body(), /^Build history$/), 6000, 50);
      c.mark('historyOffer');
      await c.at(11.0);
      buttonByText(body(), /^Build history$/)?.click();
      c.mark('buildClicked');
      await wait(() => /recovered/.test((document.querySelector('[id^="ipw-git-bootstrap-"]') || {}).textContent || ''), 6000, 50);
      c.mark('historyBuilt');
      await wait(() => document.querySelector('#sidebar-projects [data-slug="acme-web"]'), 6000, 80);
      c.mark('inSidebar');
    });
  } };

  // ── the run behind #144 ───────────────────────────────────────────────
  // #143 (the cast's live run) ships first, so #144 is Acme Web's only run. The CLI replay is the #144 script.
  function shipLiveRun() {
    const api = S.scn && S.scn.api;
    const live = S.Q.find(S.cast.running.queueRowId);
    if (api && live && live.section === 'running') api.finish(live, 'shipped');
  }
  function titleRow() { return S.queue.items.find((r) => r.project === 'acme-web' && r.description === TITLE && r.status !== 'superseded') || null; }
  function startTitleRun(row) {
    const api = S.scn && S.scn.api;
    if (!api || !row) return row;
    S.scn.cliStarted.add(row.queueRowId);                     // the replay below is this row's, not the project's default script
    api.start(row, { startedMinsAgo: 0.02 });
    if (demo.cli && typeof demo.cli.startSession === 'function') {
      demo.cli.startSession({ sessionId: `demo-session-${row.promptNumber}`, project: 'acme-web', queueRowId: row.queueRowId,
        promptNumber: Number(row.promptNumber), description: row.description, transcript: 'acme-web-title', durationMs: 32000, restart: true });
    }
    return row;
  }
  function ensureTitleRow(kind) {
    const api = S.scn && S.scn.api;
    let row = titleRow();
    if (!row && api) row = api.land({ project: 'acme-web', description: TITLE, complexity: 'low' });
    if (row && !row.content) row.content = titleDraft(row.promptNumber);
    if (!row || !api) return row;
    if (row.section === 'approval') api.approve(row);
    if (kind === 'running' && row.section !== 'running' && row.section !== 'history') startTitleRun(row);
    if (kind === 'shipped') {
      if (row.section !== 'running' && row.section !== 'history') { S.scn.cliStarted.add(row.queueRowId); api.start(row, { startedMinsAgo: 6 }); }
      if (row.section === 'running') {
        api.finish(row, 'shipped', { reportSummary: 'Changed the page title to "Hello Orbit" in the root layout and updated the title test; 2 tests pass. The Open Graph tags and product-page titles are unchanged.',
          changedFiles: ['src/app/layout.tsx', 'tests/title.spec.ts'] });
      }
    }
    return row;
  }

  // ── first-prompt ──────────────────────────────────────────────────────
  scenes['first-prompt'] = { title: 'First prompt: Apollo drafts #144 "Change the page title to Hello Orbit", asks, queues it; approved on the Launchpad, it runs', async run() {
    manual();
    await demo.ui.reset();
    shipLiveRun();
    await demo.ui.openPipeline();
    const a = await openApolloFrame();
    if (!a) throw new Error('Apollo did not open');
    placeApollo(a.panel, { besidePipeline: true });
    try { await a.fw.apolloNewChat(); } catch { /* starts on whatever thread is open */ }
    await sleep(300);
    closeArtifactsRail(a.fd);
    const c = clock('firstPrompt');
    c.mark('freshThread');
    keepArtifactsRailClosed(a.fd, 24000);
    const input = () => a.fd.getElementById('apollo-input');
    const send = () => { const b = a.fd.getElementById('apollo-send-btn'); if (b) b.click(); else if (a.fw.apolloHandleSubmit) a.fw.apolloHandleSubmit(); };
    const dock = (re) => [...a.fd.querySelectorAll('.apollo-msg-wrap, .apollo-msg')].some((m) => re.test(m.textContent || ''));
    background(async () => {
      await c.at(0.5);
      c.mark('typing');
      await typeInto(input, TITLE, 40);
      await sleep(250);
      send();
      c.mark('sent');
      await wait(() => dock(/Want me to queue it\?/), 8000, 50);
      c.mark('drafted');
      closeArtifactsRail(a.fd);
      await c.at(5.4);
      await typeInto(input, 'Yes', 90);
      await c.at(6.0);
      send();
      c.mark('yesSent');
      const approve = await wait(() => a.fd.querySelector('.apollo-confirm-card-approve'), 10000, 60);
      c.mark('gateCard');
      closeArtifactsRail(a.fd);
      await c.at(Math.max(7.5, (now() - c.t0) / 1000 + 1.0));
      approve?.click();                                        // POST /apollo/confirm/:id -> orbit_queue_prompt -> the Launchpad
      c.mark('gateApproved');
      const row = await wait(() => titleRow(), 6000, 60);
      if (row) c.mark('queuedOnLaunchpad');
      try { if (a.fw.apolloUpdateQueue) await a.fw.apolloUpdateQueue(); } catch { /* its own timer refreshes it */ }
      await c.at(9.0);
      const card = row && document.querySelector(`#rp-pipeline-list .rp-pipeline-card[data-queue-row-id="${row.queueRowId}"]`);
      if (card) card.scrollIntoView({ block: 'center', behavior: 'smooth' });
      c.mark('launchpad');
      await c.at(10.5);
      if (row) { if (!demo.ui.click(`#approve-btn-${row.queueRowId}`)) S.scn.api.approve(row); }   // the Launchpad's ✓ (native-approval.js)
      c.mark('approveClicked');
      await wait(() => row && row.section === 'launchpad', 3000, 50);
      c.mark('queued');
      try { if (a.fw.apolloUpdateQueue) await a.fw.apolloUpdateQueue(); } catch { /* its own timer refreshes it */ }
      await c.at(13.0);
      if (row && row.section === 'launchpad') startTitleRun(row);
      c.mark('running');
      await sleep(900);
      const runCard = row && document.querySelector(`#rp-pipeline-list .rp-pipeline-card[data-queue-row-id="${row.queueRowId}"]`);
      if (runCard) runCard.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  } };

  // ── cli-message ───────────────────────────────────────────────────────
  // #144 starts while the page boots (as the cast's #143 does in the other scenes), so the agent is a few steps in when the
  // CLI tab opens and the note arrives mid-run.
  if (U.params.get('scene') === 'cli-message') {
    (async () => {
      if (!(await wait(() => S.scn && S.scn.api && demo.cli && typeof demo.cli.startSession === 'function', 8000, 30))) return;
      S.scn.manual = true;
      shipLiveRun();
      ensureTitleRow('running');
    })();
  }
  scenes['cli-message'] = { title: 'Acme Web #144 live in the CLI tab; "Just the title, skip the rest" sent through Message Agent', async run() {
    manual();
    await demo.ui.reset();
    if (demo.cli) demo.cli.scriptedReplies = true;
    shipLiveRun();
    ensureTitleRow('running');
    await demo.ui.openProject('acme-web', 'CLI', { maximize: true });
    const findBox = () => [...document.querySelectorAll('textarea[id^="pd-cli-message-input-"]')].find(visible);
    const c = clock('cliMessage');
    c.mark('cliOpen');
    background(async () => {
      if (!(await wait(findBox, 15000, 120))) return;
      c.mark('dockReady');
      await c.at(3.0);
      c.mark('typing');
      await typeInto(findBox, 'Just the title, skip the rest', 55);
      await c.at(5.0);
      const box = findBox();
      const sendBtn = box && box.closest('.pw-cli-message-content') && box.closest('.pw-cli-message-content').querySelector('.pw-cli-send-btn');
      sendBtn?.click();
      c.mark('sent');
      const status = () => { const b = findBox(); const dock = b && b.closest('.pw-cli-message-content'); return (dock && dock.textContent) || ''; };
      await wait(() => /Delivered to session/.test(status()), 6000, 60);
      c.mark('delivered');
      await wait(() => /Acknowledged by agent/.test(status()), 8000, 60);
      c.mark('acknowledged');
    });
  } };

  // ── completions ───────────────────────────────────────────────────────
  // #144 shipped on top (Low tier: $). An older Acme Web row, #134 "Order history: paginate and add status filters", is a ghost ship: it was
  // reported Shipped but its only tagged commit touches COMPLETION_LOG.md (src/completion-integrity.js GHOST_SHIP), so it is the
  // open flag under Flagged. Acme API #82 keeps its own flag.
  const GHOST_NUMBER = '134';
  function markWebGhost() {
    const row = (S.Q.olderRows['acme-web'] || []).find((r) => String(r.promptNumber) === GHOST_NUMBER);
    if (!row || row.ghostShip) return row;
    Object.assign(row, { ghostShip: true, integrationContentState: null, integrationContentCheckedAt: null, integratedCommitHash: null });
    const flags = fx['GET /api/integrity-flags'];
    fx['GET /api/integrity-flags'] = (ctx) => {
      const base = typeof flags === 'function' ? flags(ctx) : (flags || { ok: true, total: 0, bySeverity: { high: [], medium: [], low: [] } });
      const logOnly = U.hex('acme-web-134-log', 40);
      const flag = {
        id: 7102, queueRowId: row.queueRowId, promptNumber: GHOST_NUMBER, class: 'GHOST_SHIP', severity: 'high', posture: 'blocking',
        detail: `Marked shipped, but every commit tagged #${GHOST_NUMBER} touches COMPLETION_LOG only — there is no code/work commit. Ghost ship.`,
        evidence: { promptNumber: GHOST_NUMBER, attributedSource: 'commit-subject', logOnlyCommits: [{ hash: logOnly.slice(0, 12), message: `docs: completion log for #${GHOST_NUMBER}` }] },
        detectedAt: U.sqlTime(60 * 24 * 12), resolvedAt: null, triageText: null, triageAction: null, triageUnavailableUntil: null, triageAttempts: 0,
        triageFailedAt: null, triageFailureReason: null, project: 'acme-web', rowStatus: 'completed',
      };
      const high = [...((base.bySeverity && base.bySeverity.high) || []), flag];
      return { ...base, ok: true, total: (base.total || 0) + 1, bySeverity: { ...(base.bySeverity || {}), high } };
    };
    return row;
  }
  // The dashboard reads the integrity flags while it boots, so the flag exists from page load in this scene.
  if (U.params.get('scene') === 'completions') markWebGhost();
  scenes.completions = { title: 'Acme Web > Completions: #144 Shipped on top (number, commit, $ tier); Flagged shows a ghost ship', async run() {
    manual();
    await demo.ui.reset();
    shipLiveRun();
    ensureTitleRow('shipped');
    markWebGhost();
    await demo.ui.openProject('acme-web', 'Completions', { maximize: true });
    const c = clock('completions');
    c.mark('tabOpen');
    background(async () => {
      await wait(() => document.querySelector('.bold-completions-__feed .bold-completions-__row:not(.is-loading), .bold-completions-__feed article'), 9000);
      c.mark('list');
      await c.at(5.0);
      const flagged = [...document.querySelectorAll('button')].find((b) => /^Flagged\b/.test((b.textContent || '').trim()) && visible(b));
      flagged?.click();
      c.mark('flagged');
      await sleep(900);
      const ghostRow = await wait(() => [...document.querySelectorAll('.bold-completions-__feed article, .bold-completions-__feed .bold-completions-__row')].find((r) => r.textContent.includes(`#${GHOST_NUMBER}`) && visible(r)), 3000, 60);
      if (ghostRow) c.mark('ghostRow');
    });
  } };
})();
