// Orbit demo mode — core fixtures: the cast, shared helpers and startup data.
// Owner: fixtures/scenario workstream. Synthetic data only.
//
// Publishes (for the other fixture files and scenario.js):
//   __demo.state.util   time / hash / id helpers
//   __demo.state.cast   the three demo projects + the live run (see demo/README.md)
//   __demo.state.queue  { items } — the single mutable queue (queue.js owns the rows)
(() => {
  const demo = window.__demo;
  // The Apollo window is a second document (the #apollo hash route) shown in an iframe. It shares the parent's
  // simulated state so what Apollo says and lists matches the pipeline behind it.
  try {
    const parentDemo = location.hash === '#apollo' && window.parent !== window ? window.parent.__demo : null;
    if (parentDemo && parentDemo.state && parentDemo.state.Q) { demo.state = parentDemo.state; demo.frame = 'apollo'; demo.parent = parentDemo; }
  } catch { /* cross-origin parent: stay standalone */ }
  const S = demo.state;
  const fx = demo.fixtures;

  // iframe documents: demo.page(test(URL) => bool, build(URL) => html). demo-chrome.js fills matching iframes.
  demo.pageHandlers = demo.pageHandlers || [];
  demo.page = (test, build) => demo.pageHandlers.push({ test, build });

  // ── helpers ────────────────────────────────────────────────────────────
  const U = (S.util = S.util || {
    bootAt: Date.now(),
    now: () => Date.now(),
    iso: (minsAgo = 0) => new Date(Date.now() - minsAgo * 60000).toISOString(),
    // Orbit's SQLite-style timestamp (UTC): "YYYY-MM-DD HH:MM:SS"
    sqlTime: (minsAgo = 0) => new Date(Date.now() - minsAgo * 60000).toISOString().replace('T', ' ').slice(0, 19),
    // Deterministic pseudo-random so every page load looks identical.
    rng(seed) {
      let a = (seed >>> 0) || 1;
      return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    },
    hex(seed, len = 40) {
      const r = U.rng(String(seed).split('').reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7));
      let out = '';
      while (out.length < len) out += Math.floor(r() * 16).toString(16);
      return out;
    },
    clone: (v) => JSON.parse(JSON.stringify(v)),
    // Minutes since local midnight (History "Today" must never reach into yesterday).
    minsSinceMidnight() {
      const d = new Date();
      return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
    },
    clamp: (n, lo, hi) => Math.max(lo, Math.min(hi, n)),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    params: new URLSearchParams(location.search),
  });
  const { iso, sqlTime } = U;

  // ── the cast ───────────────────────────────────────────────────────────
  const projects = [
    { slug: 'acme-web', project: 'Acme Web', color: '#0EA5E9', colorIndex: 0, lastN: 142, progress: 72, role: 'app',
      desc: 'Storefront and account area', stack: 'Next.js', branch: 'main', createdDaysAgo: 41 },
    { slug: 'acme-api', project: 'Acme API', color: '#F59E0B', colorIndex: 1, lastN: 88, progress: 64, role: 'app',
      desc: 'Orders, catalog and webhooks API', stack: 'Node + Postgres', branch: 'main', createdDaysAgo: 58 },
    { slug: 'pocket-notes', project: 'Pocket Notes', color: '#10B981', colorIndex: 2, lastN: 57, progress: 81, role: 'app',
      desc: 'Offline-first notes app', stack: 'React Native', branch: 'main', createdDaysAgo: 23 },
  ];
  S.cast = S.cast || {
    projects,
    bySlug: Object.fromEntries(projects.map((p) => [p.slug, p])),
    running: { slug: 'acme-web', project: 'Acme Web', promptNumber: 143, queueRowId: 9001, sessionId: 'demo-session-143', runner: 'claude' },
    nodeName: 'demo-workstation',
    nodeId: 'a7c1e2d4-5b36-4f08-9c21-3d5e8f10b7a4',
  };
  S.queue = S.queue || { items: [], dataVersion: 1 };

  // GET /status — derived from the live queue so the sidebar / cards follow the scenario.
  function statusList() {
    const items = S.queue.items || [];
    return projects.map((p, i) => {
      const mine = items.filter((r) => r.project === p.slug);
      const running = mine.find((r) => r.section === 'running');
      const done = mine.filter((r) => r.section === 'history' && r.verdict === 'shipped')
        .sort((a, b) => Date.parse(b.completedAt.replace(' ', 'T') + (b.completedAt.endsWith('Z') ? '' : 'Z')) - Date.parse(a.completedAt.replace(' ', 'T') + (a.completedAt.endsWith('Z') ? '' : 'Z')))[0];
      const todayCount = mine.filter((r) => r.section === 'history' && (r.completedAt || '') >= sqlTime(U.minsSinceMidnight())).length;
      return {
        slug: p.slug, projectId: null, timestamp: iso(0), project: p.project,
        current_prompt: running ? { number: String(running.promptNumber), description: running.description, startedAt: running.startedAt } : null,
        last_completed: done
          ? { number: String(done.promptNumber), description: done.description, commit: done.commitShort, completedAt: done.completedAt.includes('T') ? done.completedAt : done.completedAt.replace(' ', 'T') + 'Z' }
          : { number: String(p.lastN), description: 'Initial scaffold', commit: U.hex(p.slug + 'lc', 8), completedAt: iso(60 * 24) },
        code_status: running ? 'working' : 'idle',
        last_activity_minutes: running ? 0 : 6 + i * 17,
        flags: [], prompts_completed_this_session: todayCount,
        conflictStatus: 'clean', project_status: 'active', progress: p.progress,
        path: `C:\\Projects\\${p.slug}`, created_at: iso(60 * 24 * p.createdDaysAgo).slice(0, 10),
        fileLocks: running ? 2 : 0, fileLocksDetail: [], waiting_prompts: [], color: p.color, colorIndex: p.colorIndex,
        hiddenUntilBuilt: false, icon: null, sidebarIcon: null, projectIconUrl: null, memtraceRepoId: p.slug,
        handoffDefaultMode: 'auto', role: p.role, buildOnly: false, queuePausedReason: null, queueBypassAvailable: false,
        _projectSettings: { worktree: { isolation: 'required', dependencyMode: 'pool', managedByOrbit: true } },
        mobileBuilds: {
          android: { available: p.slug === 'pocket-notes', framework: 'react-native', supported: true, unsupportedReason: null },
          ios: { available: p.slug === 'pocket-notes', framework: 'react-native', supported: true, unsupportedReason: null, requiresMac: true },
          fastlane: { detected: false, lanes: [] },
        },
        group: null,
      };
    });
  }
  S.statusList = statusList;
  fx['GET /status'] = () => statusList();
  fx['GET /status/revision'] = () => ({ revision: (S.queue.dataVersion || 1) });

  const health = {
    ok: true, status: 'ok', port: 4853, pressureStatus: 'normal', liveness: 'alive', degradedReasons: [],
    startup: { ready: true, booting: false, stalled: false, phase: 'ready' },
    responsiveness: { status: 'ok' }, uptime: 93600, uptime_seconds: 93600, projects: projects.length,
    isLocalhost: true, mcp_online: true, authority: 'local', local: { listening: true, authoritative: true, port: 4853 },
  };
  fx['GET /health'] = health;
  fx['GET /deploy/health'] = health;
  fx['GET /version'] = { version: '1.8.0', running: '1.8.0', available: '1.8.0', environment: 'production',
    availability: { state: 'current', trustworthy: true } };
  fx['GET /projects/versions'] = Object.fromEntries(projects.map((p) => [p.slug, p.slug === 'acme-web' ? '2.4.0' : p.slug === 'acme-api' ? '1.12.3' : '2.4.0'])); // pocket-notes matches its Dispatch + mobile release data
  fx['GET /api/project-groups'] = { groups: [], colors: {} };
  fx['GET /config/project-order'] = projects.map((p) => p.slug);
  fx['GET /node/info'] = { nodeName: S.cast.nodeName, platform: 'win32', connectedNodes: 0, relayConnected: false, relayReconnecting: false };
  fx['GET /api/nodes'] = { ok: true, schemaVersion: 1, fetchedAt: Date.now(), nodes: [{
    nodeId: S.cast.nodeId, id: S.cast.nodeId, name: S.cast.nodeName, nodeName: S.cast.nodeName, displayLabel: 'This machine',
    online: true, isLocal: true, platform: 'win32', projects: projects.map((p) => p.slug),
  }] };
  fx['GET /relay/status'] = { connected: false, nodes: [], lastError: null, reconnecting: false, relayState: 'disabled', hasApiKey: false };
  fx['GET /api/node-authority/offline-session'] = { offline: false, confirmationRequired: false, continued: false, declined: false, warning: null, sessionStart: null, provenance: null, lastReport: null };
  fx['GET /api/node-channel/summary'] = { ok: true, unreadNotes: 0, oldestUnreadAt: null, oldestUnreadAgeMs: null };

  // ── auth: on a public host the dashboard treats itself as remote and shows
  // the access-token form (dashboard.html auth gate, `getStoredToken`). Seed a
  // demo token and validate it as a localhost session, which is how every
  // localhost run already behaves.
  try { if (!localStorage.getItem('orbit_token')) localStorage.setItem('orbit_token', 'demo'); } catch {
    try { sessionStorage.setItem('orbit_token', 'demo'); } catch { /* storage blocked */ }
  }
  fx['POST /api/auth/validate-token'] = { ok: true, valid: true, isLocalhost: true };
  // The seeded token makes the sidebar offer Logout, which would bring the
  // token form back; the demo has no session to end.
  try {
    const st = document.createElement('style');
    st.textContent = '#logout-btn{display:none!important}';
    (document.head || document.documentElement).appendChild(st);
  } catch { /* cosmetic */ }

  // ── onboarding / settings (set so the first-run tour never shows) ──────
  const onboarded = { firstLaunchAttempted: true, firstLaunchCompleted: true, onboardingComplete: true, alphaGuideSeen: true,
    setupArcSkipped: true, apolloMinimizeTooltipShown: true,
    // First drawer opens otherwise pop a "panel explainer" modal over the demo.
    guideFirstOpenSeen: { memtrace: true, sweep: true, audits: true, 'sandbox-sessions': true } };
  // Advanced shows the Security / Benchmark / Coordinator / Memtrace entry points,
  // which Basic hides. The shim resolves #ui=basic before these settings are fetched.
  const uiMode = demo.options.uiMode;
  fx['GET /config/settings'] = { ...onboarded, uiMode, nodeName: S.cast.nodeName };
  fx['GET /api/settings'] = { ...onboarded };
  const milestones = Object.fromEntries(['qubic_create', 'qubic_play_vanilla', 'q1_vibe_chosen', 'q3_theme_chosen', 'qubicBuildQueued', 'qubicBuilt', 'iconsEmbedded', 'appIconSet', 'worldsUnlocked',
    'agentSetupComplete', 'mcpSetupComplete', 'firstProjectImported', 'orbitBasicsRead', 'completedOnboarding', 'firstApolloAction'].map((k) => [k, true]));
  fx['GET /api/onboarding/state'] = { ...onboarded, firstLaunch: false, milestones, pathChosen: 'guided', plannerChosen: 'apollo', guidedState: { currentStep: 'complete', answers: { vibe: 'cozy', object: 'lantern', chatSurface: 'apollo' } } };
  fx['GET /onboarding/state'] = fx['GET /api/onboarding/state'];
  fx['GET /api/setup-checklist'] = {
    foundation: ['agent_configured', 'project_added', 'first_prompt', 'mcp_connected', 'git_ready', 'apollo_ready'].map((id) => ({ id, complete: true, override: false, skippedByUser: false, method: 'auto', completedAt: iso(60 * 24 * 20) })),
    power: [], foundationComplete: true, allComplete: true, nextIncomplete: null, setupArcSkipped: true,
    cardDismissed: true, powerTourBannerShown: true, agentSetupPending: false, setupArcDismissCount: 0, apolloMinimizeTooltipShown: true,
  };

  // ── providers / accounts ───────────────────────────────────────────────
  fx['GET /api/settings/codex/auth-status'] = { authenticated: true, configured: true, binaryFound: true, error: null };
  fx['GET /api/settings/grok/auth-status'] = { authenticated: false, configured: false, binaryFound: false, error: null };
  fx['GET /cli/available'] = { available: true };
  fx['GET /config/model-tiers'] = {
    local: { provider: 'local', model: '', effort: 'default', authMode: 'local', host: '', fallbackModel: null },
    low: { provider: 'anthropic', model: 'claude-haiku-4-5', effort: 'high', customBaseUrl: '', fallbackModel: 'claude-sonnet-5' },
    medium: { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'high', custom: '', customBaseUrl: '', fallbackModel: 'claude-sonnet-5' },
    // High routes to OpenAI, so High prompts run on Codex (the queue rows use the same models, fixtures/queue.js MODELS).
    high: { provider: 'openai', model: 'gpt-6-sol', effort: 'xhigh', authMode: 'subscription', custom: '', customBaseUrl: '', fallbackModel: 'claude-opus-5-5' },
    ludicrous: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'max', authMode: 'subscription', fallbackModel: 'claude-opus-5', custom: '', customBaseUrl: '' },
    coordinatorReview: { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'high', authMode: 'subscription', fallbackModel: null },
    _geminiCliBinaryStatus: false, _detectedAgents: ['claude', 'codex'],
  };
  fx['GET /api/provider-key-aliases'] = { anthropic: ['anthropic'], google: ['google'], openai: ['openai'], deepseek: ['deepseek'], openrouter: ['openrouter'], minimax: ['minimax'], xai: ['xai'], zhipu: ['zhipu'] };
  fx['GET /api/vault/health'] = { damaged: false, initialized: true, backup: null };
  fx['GET /api/vault-key-migration/status'] = { status: 'current', dismissed: true, updatedAt: null, lastError: null, keychainAvailable: true, keychainError: null };
  fx['GET /image-studio/status'] = { configured: false, running: false, port: null, health: { healthy: false }, configSource: 'config' };
  fx['GET /api/mobile/transcribe/available'] = { available: false };
  fx['GET /credits'] = { signedIn: true, authenticated: true, balance: 18450, credits: 18450, currency: 'credits', plan: 'Pro', tier: 'pro', email: 'demo@acme.test' };
  fx['GET /credits/transactions'] = { transactions: [] };
  fx['GET /credits/tiers'] = { tiers: [] };
  fx['GET /api/spend-gate/state'] = { enabled: true, todaySpendUsd: 14.2, softCapUsd: 75, hardCeilingUsd: 150, timezone: 'UTC', state: 'covered', overrideActive: false };

  // ── quota ──────────────────────────────────────────────────────────────
  const quotaProvider = (pct, extra = {}) => ({ status: 'ok', authMode: 'session', lastUpdated: Date.now(), lastUpdatedAgeMs: 20000,
    currentPct: pct, todayDelta: 6, todayDeltaPct: 6, snapshotDate: iso(0).slice(0, 10), snapshotTime: Date.now(),
    fiveHour: { usedPct: pct, resetsAt: Date.now() + 2.4 * 3600e3 }, sevenDay: { usedPct: Math.round(pct * 0.6), resetsAt: Date.now() + 3.1 * 86400e3 },
    claudeAuthDown: false, claudeAuthMessage: null, session: { connected: true, needsReconnect: false, error: null }, ...extra });
  fx['GET /api/devtools/quota'] = { providerChecksPausedReason: null, quotaAvailable: true, claudeAuthDown: false, claudeAuthMessage: null,
    claude: quotaProvider(31), codex: { status: 'not_configured', currentPct: 0, lastUpdated: null }, gemini: { status: 'not_configured', currentPct: 0, lastUpdated: null } };
  fx['GET /api/devtools/quota/dismissals'] = { ok: true, dismissals: [] };

  // ── system pressure (healthy) ──────────────────────────────────────────
  fx['GET /api/pressure'] = () => ({
    score: 18, level: 'ok', forcedRed: false, advice: '', dominantFactor: 'active agents',
    responsiveness: { status: 'ok', averageMs: 8, maxMs: 41 },
    components: {
      memory: { heapUsedBytes: 310e6, heapLimitBytes: 4096e6, heapUsagePct: 7.6, headroomPct: 92, rssBytes: 640e6, score: 6 },
      eventLoop: { averageMs: 8, maxMs: 41, score: 4, status: 'ok', topOffenders: [] },
      ioGovernor: { queuedCount: 0, deferredCount: 0, oldestDeferredMs: 0, score: 0 },
      activeAgents: (S.queue.items || []).filter((r) => r.section === 'running').length,
      hostPressure: { level: 'green', score: 12, dominantFactor: 'cpu' },
    },
    sampledAt: iso(0),
    history: Array.from({ length: 24 }, (_, i) => ({ sampledAt: iso((24 - i) * 0.5), score: 12 + ((i * 7) % 13), level: 'ok' })),
    backgroundWork: { state: 'idle', pendingCount: 0, pendingByProject: {} },
  });

  // ── panels that only need a clean, empty, healthy answer ───────────────
  fx['GET /tasks'] = [];
  fx['GET /coordinators'] = [];
  fx['GET /watchdogs'] = [];
  fx['GET /api/plugins'] = [];
  fx['GET /api/plugins/panels'] = [];
  fx['GET /api/plugins/warnings'] = { warnings: [] };
  fx['GET /queue/orbit'] = { items: [] };
  fx['GET /api/destructive-op/pending'] = { pending: [] };
  fx['GET /api/mechanical-stall-heals'] = { heals: [] };
  fx['GET /api/git/startup-salvage-notices'] = { notices: [] };
  fx['GET /api/security/notifications'] = { notifications: [] };
  fx['GET /api/runtime-reviews'] = { ok: true, reviews: [] };
  fx['GET /api/sweep-convergence/alerts'] = { ok: true, alerts: [] };
  fx['GET /api/file-locks'] = () => ({ locks: [], total: 0 });
  fx['GET /api/audits/unseen-count'] = { count: 0 };
  fx['GET /agent/operator-errors'] = { ok: true, items: [] };
  fx['GET /api/dismissed-patterns'] = { dismissedPatterns: [] };
  fx['GET /api/sandbox/sessions'] = { sessions: [] };
  fx['GET /api/memtrace/logs'] = { lines: [] };
  fx['GET /config/layout'] = {};
  fx['GET /config/pd-tab-configs'] = {};
  fx['GET /config/sub-tab-colors'] = { subTabColors: {} };
  fx['GET /api/queue/pause'] = {
    paused: false, running: 1, held: 0, reason: null, restored: false, systemPaused: false, userPaused: false,
    blockedProjects: [], systemPauseRecovery: null, updatedAt: iso(300), updatedBy: 'operator', projectPauses: [],
  };
  fx['GET /api/git/sidebar-statuses'] = () => ({ statuses: Object.fromEntries(projects.map((p) => [p.slug,
    { isRepo: true, branch: p.branch, dirty: p.slug === 'acme-web', sidebarDirty: false, ahead: 0, behind: 0, pending: false }])) });
  fx['GET /api/repos'] = [];
  fx['GET http://127.0.0.1:3030/api/repos'] = [];
})();
