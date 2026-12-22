/* Reach for Orbit — sidebar panel.
 *
 * Plain JS, no framework. The panel runs in an iframe served by Orbit on the
 * same origin, talks to its own plugin tools through
 * POST /api/plugins/orbit-reach/call-tool and saves credentials in Orbit's
 * Vault through /vault/orbit-reach.<KEY>.
 *
 * Nothing here can send email on its own. Activate, Resume and Enroll call the
 * plugin tools with confirmed:true, and the plugin then raises Orbit's own
 * approval popup; the tool call returns once the person approved or denied, or
 * with a pending_approval answer while the popup is still waiting.
 */
(function () {
  'use strict';

  const PLUGIN = 'orbit-reach';
  const VERSION = 'v1.4.0';
  const AGENT_POLL_MS = 5_000;
  const DEFAULT_BASE = 'https://www.studioanchor.app';
  const DEFAULT_TAG = 'app-new-user';
  const DEFAULT_SOURCE = 'app-signup';
  const POLL_MS = 60_000;
  const SIGNUP_POLL_MS = 5_000;
  const DRAFT_POLL_MS = 15_000;
  const RETRY_MS = 30_000;
  const TRY_TIMEOUT_MS = 10_000;
  const TRIES = 3;
  const PAGE = 10;

  // ── tiny DOM helpers ─────────────────────────────────────────────────────
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style') {
          if (typeof v === 'string') el.style.cssText = v;
          else for (const [sk, sv] of Object.entries(v)) if (sv !== null && sv !== undefined) el.style[sk] = sv;
        } else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'value') el.value = v;
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    add(el, kids);
    return el;
  }
  function add(el, kids) {
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false || kid === true) continue;
      el.appendChild(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const frag = (...kids) => add(document.createDocumentFragment(), kids);
  function ic(name, size, opts) {
    const o = opts || {};
    return h('span', {
      class: 'msr' + (o.fill ? ' fill' : '') + (o.spin ? ' r-spin' : ''),
      'aria-hidden': 'true',
      style: Object.assign({ fontSize: (size || 16) + 'px', color: o.color || null }, o.style || {}),
    }, name);
  }
  const pill = (status, text) => h('span', { class: 'r-pill ' + status }, text || status);
  const tagChip = (t) => h('span', { class: 'r-tagchip' }, ic('sell', 12), t);
  const label = (text, right) => h('div', { class: 'r-row', style: { justifyContent: 'space-between' } }, h('div', { class: 'r-label' }, text), right || null);
  function subject(text) {
    return String(text || '(no subject)').split(/(\{\{\s*\w+\s*\}\})/g).filter(Boolean)
      .map((p) => (/^\{\{/.test(p) ? h('span', { class: 'r-var' }, p.replace(/\s+/g, '')) : p));
  }

  // ── formatting ───────────────────────────────────────────────────────────
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toLocaleString('en-US') : '—');
  // "1 contact", "1,114 contacts" — every count shown next to a noun goes through here.
  const plural = (v, one, many) => n(v) + ' ' + (v === 1 ? one : (many || one + 's'));
  function rel(ts) {
    if (!ts) return '';
    const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
    if (s < 60) return 'a moment ago';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }
  const ago = (ms) => (ms < 60_000 ? Math.max(1, Math.round(ms / 1000)) + 's ago' : Math.round(ms / 60_000) + ' min ago');
  const day = (ts) => (ts ? new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '—');
  const clock = (d) => (d || new Date()).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const UNIT = { min: ['minute', 1 / 1440], hour: ['hour', 1 / 24], day: ['day', 1], week: ['week', 7] };
  function waitText(value, unit) {
    const u = UNIT[unit] || [unit || 'day', 1];
    const v = Number(value) || 0;
    return v + ' ' + u[0] + (v === 1 ? '' : 's');
  }
  const waitDays = (value, unit) => (Number(value) || 0) * ((UNIT[unit] || [0, 1])[1]);
  function pct(a, b) { return b > 0 ? ((a / b) * 100).toFixed(1) + '%' : '—'; }

  // ── state ────────────────────────────────────────────────────────────────
  const S = {
    conn: 'unknown', // unknown | empty | connecting | confirm | error | connected
    status: null,
    sequences: [],
    signup: null,
    senders: [],
    tags: null,
    seqStats: {}, // sequenceId -> stats (range all), for badges
    loaded: false,
    refreshing: false,
    lastGood: 0,
    failing: null, // { message, tool, tries, timeout, since }
    nextRetryAt: 0,
    tab: null,
    seqFilter: 'all',
    menu: null, // 'new' | 'more' | 'pick-results' | 'pick-people' | 'copy'
    form: { apiKey: '', workspaceId: '', signingSecret: '' },
    connect: { stage: 0, error: null, cancelled: false },
    pending: null, // #8118 — { summary, senders, apiKeyHint, prev } while the person confirms the key's workspace
    switching: false, // #8118 — Connect tab shows the form to replace the connected workspace's credentials
    replace: null, // credential key being replaced
    replaceValue: '',
    confirmDisconnect: false,
    actions: {}, // sequenceId -> { pending, error }
    results: { seqId: null, range: '30d', detail: null, stats: null, loading: false, error: null },
    people: { seqId: null, filter: 'all', q: '', rows: [], total: 0, loading: false, error: null, detail: null, stats: null, stats30: null },
    setup: { step: 0, starter: 'welcome', copied: null },
    forceSetup: false,
    help: { open: false, section: 'how', q: '', snippet: null },
    sheet: null, // { kind:'activate'|'resume'|'enroll', seq, detail, phase:'review'|'waiting'|'error', ... }
    toast: null,
    copied: null,
    projects: null, // [{ slug, name, hasBrief }] from reach_projects
    agent: {}, // prompt key -> { open, project, phase:'pick'|'queuing'|'queued'|'error', id, number, status, error }
    brief: { open: false, project: null, phase: 'pick', existing: null, error: null, saved: null }, // Save as REACH.md
  };

  // ── persistence (per viewer, per workspace; never required) ──────────────
  function store(key, value) {
    try {
      if (value === undefined) return JSON.parse(localStorage.getItem('orbit-reach.' + key) || 'null');
      localStorage.setItem('orbit-reach.' + key, JSON.stringify(value));
    } catch { /* storage unavailable: the panel still works */ }
    return null;
  }
  const workspaceKey = () => (S.status && (S.status.workspaceId || (S.status.summary && S.status.summary.id))) || 'default';
  function loadSetup() {
    const saved = store('setup.' + workspaceKey());
    // #8118 — a workspace with nothing saved starts fresh instead of inheriting the last workspace's progress.
    S.setup = Object.assign({ step: 0, starter: 'welcome', copied: null }, saved && typeof saved === 'object' ? saved : {});
  }
  function saveSetup() { store('setup.' + workspaceKey(), { step: S.setup.step, starter: S.setup.starter, testSent: !!S.setup.testSent }); }

  // ── Orbit plumbing ───────────────────────────────────────────────────────
  class ToolError extends Error {
    constructor(message, extra) { super(message); Object.assign(this, extra || {}); }
  }
  async function callTool(tool, args, opts) {
    const timeoutMs = opts && opts.timeoutMs !== undefined ? opts.timeoutMs : TRY_TIMEOUT_MS;
    const ctrl = timeoutMs ? new AbortController() : null;
    const timer = timeoutMs ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetch('/api/plugins/' + PLUGIN + '/call-tool', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool, args: args || {} }),
        signal: ctrl ? ctrl.signal : undefined,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new ToolError(body.error || 'HTTP ' + res.status, { tool, status: res.status });
      const result = body.result;
      if (result && typeof result === 'object' && result.error) throw new ToolError(result.error, { tool, result });
      return result;
    } catch (err) {
      if (err && err.name === 'AbortError') throw new ToolError('timed out after ' + timeoutMs / 1000 + ' s', { tool, timeout: true });
      if (err instanceof ToolError) throw err;
      throw new ToolError(err && err.message ? err.message : String(err), { tool });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  // Plan gates and tool refusals answer the same way every time.
  const noRetry = (err) => /rejected the API key|not connected|is required|not found/i.test(err.message) ||
    !!(err.result && (err.result.code === 'PLAN_GATE_SEQUENCES' || err.result.code === 'ORBIT_TOOL_NOT_ALLOWED'));
  async function callWithRetry(tool, args) {
    let last = null;
    for (let i = 1; i <= TRIES; i++) {
      try { return await callTool(tool, args); } catch (err) {
        last = err; last.tries = i;
        if (noRetry(err)) break;
        if (i < TRIES) await new Promise((r) => setTimeout(r, 600 * i));
      }
    }
    throw last;
  }
  async function vaultSet(key, value) {
    const res = await fetch('/vault/' + encodeURIComponent(PLUGIN + '.' + key), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: value, label: 'Reach — ' + key }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || 'Orbit could not save ' + key + ' in the Vault');
    }
  }
  async function vaultDelete(key) {
    await fetch('/vault/' + encodeURIComponent(PLUGIN + '.' + key), { method: 'DELETE' }).catch(() => {});
  }
  function openExternal(url) {
    if (window.parent && window.parent !== window) window.parent.postMessage({ type: 'plugin:openExternal', url }, '*');
    else window.open(url, '_blank', 'noopener');
  }
  // #8050 — the editor is a second page in this plugin, opened through Orbit's
  // plugin:openWindow bridge (Orbit validates the page and builds the URL).
  function openEditor(params) {
    const clean = {};
    for (const [k, v] of Object.entries(params || {})) if (v !== null && v !== undefined && v !== '') clean[k] = String(v);
    S.menu = null;
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'plugin:openWindow', page: 'editor.html', params: clean, width: 1280, height: 800, requestId: 'ed-' + Date.now() }, '*');
    } else {
      const qs = new URLSearchParams(clean).toString();
      window.open('editor.html' + (qs ? '?' + qs : ''), 'reach-editor-' + qs.replace(/[^A-Za-z0-9]/g, '_'), 'width=1280,height=800');
    }
    render();
  }
  const base = () => (S.status && S.status.baseUrl) || DEFAULT_BASE;
  const reachUrl = (path) => base() + path;
  async function copy(text, key) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch {
      try {
        const ta = h('textarea', { style: 'position:fixed;left:-9999px;top:0' });
        ta.value = text; document.body.appendChild(ta); ta.select();
        ok = document.execCommand('copy'); ta.remove();
      } catch { ok = false; }
    }
    S.copied = ok ? key : null;
    render();
    if (ok) setTimeout(() => { if (S.copied === key) { S.copied = null; render(); } }, 2200);
  }

  // ── derived data ─────────────────────────────────────────────────────────
  const connected = () => S.conn === 'connected';
  const summary = () => (S.status && S.status.summary) || {};
  const workspaceName = () => summary().name || 'Reach workspace';
  const workspaceId = () => (S.status && S.status.workspaceId) || summary().id || '';
  const defaultSender = () => S.senders.find((s) => s.isDefault) || S.senders[0] || null;
  const senderText = () => { const s = defaultSender(); return s ? (s.name ? s.name + ' <' + s.address + '>' : s.address) : 'your default Reach sender'; };
  const activeSeqs = () => S.sequences.filter((s) => s.status === 'active');
  const triggerTag = () => { const s = S.sequences.find((q) => q.triggerType === 'tag_added' && q.triggerTagName); return s ? s.triggerTagName : DEFAULT_TAG; };
  const signupSource = () => (S.status && S.status.signupSource) || (S.signup && S.signup.source) || DEFAULT_SOURCE;
  const failedTotal = () => Object.values(S.seqStats).reduce((a, st) => a + ((st && st.enrollmentCounts && st.enrollmentCounts.failed) || 0), 0);
  // #8118 — while a switch is being checked/confirmed the old workspace is still the connected one.
  const switchBusy = () => (S.conn === 'connecting' || S.conn === 'confirm') && S.connect.prev === 'connected';
  const setupVisible = () => S.forceSetup || (S.conn !== 'connected' && !switchBusy()) || (S.loaded && activeSeqs().length === 0);
  function setupStep() {
    if (!connected() && !switchBusy()) return 0;
    let step = Math.max(1, S.setup.step || 0);
    if (S.sequences.length) step = Math.max(step, 3);
    return Math.min(step, 3);
  }
  const stale = () => !!S.failing;

  // ── prompts given to agents (copied by the person, never queued from here) ─
  function signupPrompt() {
    return 'Wire this app\'s signup flow to Reach. Call the reach_wire_signup tool with tag "' + triggerTag() +
      '" and source "' + signupSource() + '", then follow its rules: after a new account is saved, send the person\'s email and first name to Reach workspace ' +
      (workspaceId() || '<Workspace ID>') + ', signed with REACH_WEBHOOK_SECRET from the deploy environment (never in source). Read REACH_ORG_ID and REACH_INGEST_URL from the environment too. ' +
      'Never make signup wait on Reach, and do not send any email from the app.';
  }
  const STARTERS = [
    { id: 'welcome', t: 'Welcome series', d: 'Say hello, show the one thing to do first, check in if they\'re stuck.', m: '3 emails · 4 days', rec: true },
    { id: 'trial', t: 'Trial ending', d: 'Remind people before a free trial runs out.', m: '2 emails · starts on a trial tag' },
    { id: 'back', t: 'Come back', d: 'Nudge people who signed up but went quiet.', m: '2 emails · 14 days' },
    { id: 'blank', t: 'Blank', d: 'Start empty and write it yourself.', m: '' },
  ];
  function starterPrompt(id) {
    const tag = triggerTag();
    const tail = ' Read the app\'s README and onboarding screens first so the emails talk about the real product. Use {{first_name}} in the greeting. Save it with reach_draft_sequence and leave it as a draft; do not activate it.';
    if (id === 'trial') return 'Draft a Reach sequence named "Trial ending" for this app. Trigger: tag_added on the tag the app adds a few days before a free trial ends (ask me which tag if you can\'t find it). Two emails: a reminder that the trial ends soon with what they\'d lose, then a last-day note with how to upgrade.' + tail;
    if (id === 'back') return 'Draft a Reach sequence named "Come back" for this app. Trigger: tag_added on the tag the app adds when someone has signed up but gone quiet (ask me which tag if you can\'t find it). Two emails over 14 days: a friendly nudge with one reason to come back, then a short check-in asking what got in the way.' + tail;
    if (id === 'blank') return 'Draft a Reach sequence named "New sequence" for this app. Trigger: tag_added on "' + tag + '". Give it a single short welcome email I can rewrite.' + tail;
    return 'Draft a Reach sequence named "Welcome series" for this app. Trigger: tag_added on "' + tag + '". Three emails over four days: a welcome right away that shows the one thing to do first, a tip one day later, and a check-in three days after that for people who seem stuck.' + tail;
  }
  const blankDraftPrompt = () => starterPrompt('welcome').replace('"Welcome series"', '"New user onboarding"');

  // ── loading ──────────────────────────────────────────────────────────────
  let retryTimer = null;
  // #8118 — bumped whenever the connected workspace changes, so answers that
  // were in flight for the previous workspace are dropped instead of shown.
  let wsGen = 0;
  const connectBusy = () => S.conn === 'connecting' || S.conn === 'confirm';
  async function refresh() {
    if (S.refreshing || connectBusy()) return;
    let gen = wsGen;
    S.refreshing = true;
    render();
    try {
      const status = await callWithRetry('reach_status');
      if (gen !== wsGen) return;
      // #8118 — the key was changed somewhere else (another panel window, Orbit's
      // settings): drop everything that belonged to the previous workspace.
      const was = S.status && S.status.summary && S.status.summary.id;
      const now = status && status.summary && status.summary.id;
      if (was && now && was !== now) {
        resetWorkspaceState();
        gen = wsGen; S.refreshing = true;
      }
      S.status = status;
      if (!status || !status.connected) {
        if (S.conn !== 'error') S.conn = 'empty';
        S.sequences = []; S.signup = null; S.seqStats = {}; S.loaded = true; S.failing = null; S.lastGood = Date.now();
        loadSetup();
        if (S.tab !== 'connect') S.tab = 'start';
        return;
      }
      S.conn = 'connected';
      loadSetup();
      const [seqs, signup, senders] = await Promise.all([
        callWithRetry('reach_list_sequences'),
        callWithRetry('reach_signup_activity').catch(() => null),
        callWithRetry('reach_list_senders').catch(() => null),
      ]);
      if (gen !== wsGen) return;
      S.sequences = (seqs && seqs.sequences) || [];
      if (signup) S.signup = signup;
      if (senders && senders.senders) S.senders = senders.senders;
      S.loaded = true;
      S.failing = null;
      S.lastGood = Date.now();
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (!S.tab) S.tab = setupVisible() ? 'start' : 'sequences';
      if (S.tab === 'start' && !setupVisible()) S.tab = 'sequences';
      loadBadgeStats();
      if (S.tab === 'results') loadResults();
      if (S.tab === 'people') loadPeople(true);
    } catch (err) {
      if (gen !== wsGen) return;
      // A saved key exists (reach_status only reaches Reach when one does), so
      // keep whatever we had, mark it stale and retry every 30 s.
      if (S.conn !== 'connected') S.conn = S.status && S.status.connected === false ? 'empty' : 'connected';
      S.failing = { message: err.message, tool: err.tool || 'reach_status', tries: err.tries || 1, timeout: !!err.timeout, since: S.lastGood || 0 };
      scheduleRetry();
      if (!S.tab) S.tab = 'sequences';
    } finally {
      if (gen === wsGen) {
        S.refreshing = false;
        if (!S.tab) S.tab = setupVisible() ? 'start' : 'sequences';
        render();
      }
    }
  }
  function scheduleRetry() {
    if (retryTimer) clearTimeout(retryTimer);
    S.nextRetryAt = Date.now() + RETRY_MS;
    retryTimer = setTimeout(() => { retryTimer = null; refresh(); }, RETRY_MS);
  }
  async function loadBadgeStats() {
    const live = S.sequences.filter((s) => s.status !== 'draft').slice(0, 6);
    const gen = wsGen;
    const next = {};
    await Promise.all(live.map(async (s) => {
      try { next[s.id] = await callTool('reach_sequence_stats', { sequenceId: s.id }); } catch { next[s.id] = S.seqStats[s.id] || null; }
    }));
    if (gen !== wsGen) return;
    S.seqStats = next;
    render();
  }
  const pickable = () => {
    const live = S.sequences.filter((s) => s.status !== 'draft');
    return live.length ? live : S.sequences;
  };
  function defaultPick(current) {
    const list = pickable();
    if (current && list.some((s) => s.id === current)) return current;
    return list.length ? list[0].id : null;
  }
  async function loadResults() {
    const R = S.results;
    R.seqId = defaultPick(R.seqId);
    if (!R.seqId) { render(); return; }
    const id = R.seqId; const range = R.range;
    R.loading = true; R.error = null; render();
    try {
      const [detail, stats] = await Promise.all([
        callWithRetry('reach_get_sequence', { sequenceId: id }),
        callWithRetry('reach_sequence_stats', { sequenceId: id, range }),
      ]);
      if (R.seqId !== id || R.range !== range) return;
      R.detail = detail && detail.sequence; R.stats = stats;
    } catch (err) {
      if (R.seqId === id) R.error = err.message;
    } finally {
      if (R.seqId === id) { R.loading = false; render(); }
    }
  }
  async function loadPeople(reset) {
    const P = S.people;
    P.seqId = defaultPick(P.seqId);
    if (!P.seqId) { render(); return; }
    const id = P.seqId;
    if (reset) { P.rows = []; P.total = 0; }
    P.loading = true; P.error = null; render();
    try {
      const args = { sequenceId: id, limit: PAGE, offset: P.rows.length };
      if (P.filter !== 'all') args.status = P.filter;
      const jobs = [callWithRetry('reach_list_enrollments', args)];
      if (reset || !P.detail || P.detail.id !== id) {
        jobs.push(callWithRetry('reach_get_sequence', { sequenceId: id }).then((d) => { P.detail = d && d.sequence; }));
        jobs.push(callWithRetry('reach_sequence_stats', { sequenceId: id }).then((st) => { P.stats = st; }));
        jobs.push(callWithRetry('reach_sequence_stats', { sequenceId: id, range: '30d' }).then((st) => { P.stats30 = st; }).catch(() => { P.stats30 = null; }));
      }
      const [page] = await Promise.all(jobs);
      if (P.seqId !== id) return;
      P.rows = P.rows.concat((page && page.enrollments) || []);
      P.total = (page && page.total) || 0;
    } catch (err) {
      if (P.seqId === id) P.error = err.message;
    } finally {
      if (P.seqId === id) { P.loading = false; render(); }
    }
  }

  // ── polling ──────────────────────────────────────────────────────────────
  let lastFast = 0;
  setInterval(async () => {
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();
    if (!S.failing && !S.refreshing && !connectBusy() && S.lastGood && now - S.lastGood >= POLL_MS) { refresh(); return; }
    if (!connected() || S.failing || S.tab !== 'start') { render(true); return; }
    const step = setupStep();
    if (step === 1 && !(S.signup && S.signup.lastContactAt) && now - lastFast >= SIGNUP_POLL_MS) {
      lastFast = now;
      try { S.signup = await callTool('reach_signup_activity'); render(); } catch { /* the 60 s refresh reports failures */ }
    } else if (step === 2 && now - lastFast >= DRAFT_POLL_MS) {
      lastFast = now;
      try { const r = await callTool('reach_list_sequences'); S.sequences = (r && r.sequences) || S.sequences; render(); } catch { /* ignore */ }
    } else render(true);
  }, 1000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.lastGood && Date.now() - S.lastGood >= POLL_MS) refresh(); });

  // ── actions ──────────────────────────────────────────────────────────────
  function goTab(tab) {
    S.tab = tab; S.menu = null;
    store('tab', tab);
    if (tab === 'results') loadResults();
    if (tab === 'people') loadPeople(true);
    if (tab === 'start') lastFast = 0;
    render();
    const body = document.getElementById('body'); if (body) body.scrollTop = 0;
  }
  async function pause(seq) {
    S.actions[seq.id] = { pending: 'pause' }; render();
    try {
      await callTool('reach_pause_sequence', { sequenceId: seq.id }, { timeoutMs: 20_000 });
      seq.status = 'paused';
      delete S.actions[seq.id];
      S.toast = { icon: 'pause', title: seq.name + ' is paused', meta: 'paused ' + clock() + ' · nobody gets its emails until you resume' };
      armToast();
      refresh();
    } catch (err) {
      S.actions[seq.id] = { error: { verb: 'Pause', message: err.message } };
    }
    render();
  }
  async function openSheet(kind, seq) {
    S.menu = null;
    S.sheet = { kind, seq, phase: 'loading', detail: null, error: null, query: '', results: [], contact: null };
    render();
    try {
      const [detail, tags] = await Promise.all([
        callWithRetry('reach_get_sequence', { sequenceId: seq.id }),
        S.tags ? Promise.resolve(S.tags) : callWithRetry('reach_list_tags').catch(() => null),
      ]);
      if (!S.sheet || S.sheet.seq !== seq) return;
      if (tags) S.tags = tags;
      S.sheet.detail = detail && detail.sequence;
      S.sheet.phase = 'review';
    } catch (err) {
      if (!S.sheet || S.sheet.seq !== seq) return;
      S.sheet.phase = 'review';
      S.sheet.loadError = err.message;
    }
    render();
  }
  async function submitSheet() {
    const sh = S.sheet; if (!sh) return;
    const tool = 'reach_panel_commit';
    const args = { action: sh.kind, sequenceId: sh.seq.id };
    if (sh.kind === 'enroll') { if (!sh.contact) return; args.contactId = sh.contact.id; }
    sh.phase = 'waiting'; sh.error = null; render();
    try {
      // No timeout: Orbit's approval popup waits for the person.
      const committed = await callTool(tool, args, { timeoutMs: 0 });
      if (committed && committed.status === 'pending_approval') {
        // The popup is still up and nobody decided. Nothing was sent.
        sh.phase = 'review';
        sh.error = { tone: 'info', title: 'Still waiting for approval in Orbit.', text: 'Nothing was sent. Decide in the Orbit approval popup, then try again.' };
        render();
        return;
      }
      const at = clock();
      S.sheet = null;
      if (sh.kind === 'activate') {
        S.toast = { icon: 'check_circle', title: sh.seq.name + ' is active', meta: 'approved ' + at + (sh.seq.triggerType === 'tag_added' ? ' · first sends when someone is tagged' : ' · first sends when you enroll someone'), undo: sh.seq };
      } else if (sh.kind === 'resume') {
        S.toast = { icon: 'check_circle', title: sh.seq.name + ' is running again', meta: 'approved ' + at + ' · held people continue where they paused', undo: sh.seq };
      } else {
        S.toast = { icon: 'check_circle', title: (sh.contact.email || 'Contact') + ' is enrolled', meta: 'approved ' + at + ' · in ' + sh.seq.name };
      }
      armToast();
      refresh();
    } catch (err) {
      const r = err.result || {};
      sh.phase = 'review';
      if (r.rejected && /rejected/i.test(err.message)) sh.error = { tone: 'info', title: 'You denied it in Orbit.', text: 'Nothing was sent and nothing changed in Reach.' };
      else if (r.rejected) sh.error = { tone: 'warn', title: 'Not approved.', text: err.message };
      else sh.error = { tone: 'err', title: (sh.kind === 'enroll' ? 'Enroll' : sh.kind === 'resume' ? 'Resume' : 'Activate') + ' didn\'t go through.', text: err.message };
    }
    render();
  }
  let toastTimer = null;
  function armToast() { if (toastTimer) clearTimeout(toastTimer); toastTimer = setTimeout(() => { S.toast = null; render(); }, 9000); }
  let searchTimer = null;
  function enrollSearch(q) {
    const sh = S.sheet; if (!sh) return;
    sh.query = q; sh.contact = null;
    if (searchTimer) clearTimeout(searchTimer);
    if (q.trim().length < 2) { sh.results = []; sh.searching = false; render(); return; }
    sh.searching = true; render();
    searchTimer = setTimeout(async () => {
      try {
        const r = await callTool('reach_find_contacts', { query: q.trim(), limit: 8 });
        if (S.sheet === sh && sh.query === q) sh.results = (r && r.contacts) || [];
      } catch (err) { if (S.sheet === sh) sh.results = []; sh.searchError = err.message; }
      if (S.sheet === sh) { sh.searching = false; render(); }
    }, 300);
  }
  async function copySequence(seq) {
    S.menu = null;
    S.actions[seq.id] = { pending: 'copy' }; render();
    try {
      const d = (await callWithRetry('reach_get_sequence', { sequenceId: seq.id })).sequence;
      const steps = (d.steps || []).map((s) => {
        if (s.kind === 'wait') return { kind: 'wait', waitValue: s.waitValue, waitUnit: s.waitUnit };
        if (s.kind === 'branch') {
          const b = { kind: 'branch', branchCondition: s.branchCondition, yesStep: s.yesStep, noStep: s.noStep };
          if (s.branchTagName) b.branchTagName = s.branchTagName;
          if (s.waitValue) { b.waitValue = s.waitValue; b.waitUnit = s.waitUnit; }
          return b;
        }
        const e = { kind: 'email', subject: s.subject, bodyHtml: s.bodyHtml };
        if (s.bodyText) e.bodyText = s.bodyText;
        if (s.fromName) e.fromName = s.fromName;
        return e;
      });
      const args = { name: d.name + ' (copy)', triggerType: d.triggerType, steps };
      if (d.triggerType === 'tag_added' && d.triggerTagName) args.triggerTag = d.triggerTagName;
      await callTool('reach_draft_sequence', args, { timeoutMs: 20_000 });
      delete S.actions[seq.id];
      S.toast = { icon: 'content_copy', title: 'Copied as "' + args.name + '"', meta: 'new draft · it never sends until you activate it' };
      armToast();
      refresh();
    } catch (err) {
      S.actions[seq.id] = { error: { verb: 'Copy', message: err.message } };
    }
    render();
  }

  // connect
  // #8118 — the pasted key is saved as PENDING_API_KEY (the plugin can only
  // reach Reach with a key that is in the Vault), checked with reach_check_key,
  // and shown as a confirm-workspace card. API_KEY, WORKSPACE_ID and
  // SIGNING_SECRET are written only after "Use this workspace"; "Use a
  // different key", Cancel or any failure deletes PENDING_API_KEY again. The
  // connected workspace (when switching) is untouched until the confirm.
  const PENDING = 'PENDING_API_KEY';
  async function connect() {
    const f = S.form;
    const apiKey = f.apiKey.trim(); const ws = f.workspaceId.trim();
    if (!apiKey || !ws || connectBusy()) return;
    const prev = S.conn === 'connected' ? 'connected' : 'empty';
    S.conn = 'connecting'; S.connect = { stage: 0, error: null, cancelled: false, prev };
    S.pending = null;
    render();
    const token = S.connect;
    const fail = async (title, text, detail, field) => {
      await vaultDelete(PENDING);
      if (token.cancelled) return;
      S.conn = prev === 'connected' ? 'connected' : 'error';
      S.connect = { stage: 0, error: { title, text, detail, field }, cancelled: false, prev };
      render();
    };
    try {
      await vaultSet(PENDING, apiKey);
      if (token.cancelled) return vaultDelete(PENDING);
      let check;
      try { check = await callTool('reach_check_key', {}, { timeoutMs: 25_000 }); } catch (err) {
        const rejected = /rejected the API key/i.test(err.message);
        return fail(rejected ? 'Reach rejected this API key' : 'Orbit couldn\'t reach Reach',
          rejected ? 'It may have been revoked or copied with a missing character. Nothing was saved.' : 'Nothing was saved. Check your connection and try again.',
          (rejected ? '401 unauthorized · ' : '') + hintOf(apiKey) + (rejected ? '' : ' · ' + err.message), rejected ? 'apiKey' : null);
      }
      if (token.cancelled) return vaultDelete(PENDING);
      const sum = (check && check.summary) || {};
      S.connect.stage = 1; render();
      if (sum.id && sum.id !== ws) {
        return fail('That Workspace ID belongs to a different workspace', 'The API key is for ' + (sum.name || 'another workspace') + '. Copy the Workspace ID from the same workspace\'s Settings → API → "Connect your app\'s signups". Nothing was saved.', 'key workspace ' + sum.id + ' · pasted ' + ws, 'workspaceId');
      }
      S.pending = { summary: sum, senders: (check && check.senders) || [], apiKeyHint: (check && check.apiKeyHint) || hintOf(apiKey), baseUrl: check && check.baseUrl, prev, saving: false, error: null };
      S.conn = 'confirm'; S.connect = { stage: 0, error: null, cancelled: false, prev };
      render();
    } catch (err) {
      fail('Orbit couldn\'t check this key', err.message + '. Nothing was saved.', null, null);
    }
  }
  // Clears everything the panel knows about the connected workspace.
  function resetWorkspaceState() {
    wsGen++;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    S.status = null; S.sequences = []; S.signup = null; S.senders = []; S.tags = null; S.seqStats = {};
    S.loaded = false; S.refreshing = false; S.failing = null; S.lastGood = 0; S.nextRetryAt = 0;
    S.seqFilter = 'all'; S.menu = null; S.actions = {}; S.sheet = null; S.copied = null; S.forceSetup = false;
    S.replace = null; S.replaceValue = ''; S.replaceError = null; S.confirmDisconnect = false;
    S.results = { seqId: null, range: '30d', detail: null, stats: null, loading: false, error: null };
    S.people = { seqId: null, filter: 'all', q: '', rows: [], total: 0, loading: false, error: null, detail: null, stats: null, stats30: null };
    S.setup = { step: 0, starter: 'welcome', copied: null };
    S.tab = null;
  }
  async function confirmWorkspace() {
    const p = S.pending; if (!p || p.saving) return;
    const f = S.form;
    const apiKey = f.apiKey.trim(); const ws = f.workspaceId.trim(); const secret = f.signingSecret.trim();
    const switched = p.prev === 'connected';
    p.saving = true; p.error = null; render();
    try {
      await vaultSet('API_KEY', apiKey);
      await vaultSet('WORKSPACE_ID', ws);
      // A signing secret belongs to one workspace; never keep the old one after a switch.
      if (secret) await vaultSet('SIGNING_SECRET', secret); else await vaultDelete('SIGNING_SECRET');
      await vaultDelete(PENDING);
    } catch (err) {
      p.saving = false; p.error = err.message; render();
      return;
    }
    const name = (p.summary && p.summary.name) || 'Reach';
    resetWorkspaceState();
    S.pending = null; S.switching = false;
    S.form = { apiKey: '', workspaceId: '', signingSecret: '' };
    S.conn = 'connected'; S.connect = { stage: 0, error: null, cancelled: false };
    S.toast = { icon: 'check_circle', title: (switched ? 'Switched to ' : 'Connected to ') + name, meta: 'agents get the reach_* tools for this workspace from their next tool list' };
    armToast();
    await refresh();
    S.tab = setupVisible() ? 'start' : 'sequences';
    store('tab', S.tab);
    render();
  }
  function useDifferentKey() {
    const p = S.pending;
    vaultDelete(PENDING);
    // The workspace ID and signing secret came from the same workspace as the key, so they go too.
    S.form = { apiKey: '', workspaceId: '', signingSecret: '' };
    S.pending = null;
    S.conn = p && p.prev === 'connected' ? 'connected' : 'empty';
    S.connect = { stage: 0, error: null, cancelled: false };
    render();
    const el = document.getElementById('f-apiKey'); if (el) el.focus();
  }
  function cancelConnect() {
    const prev = S.connect.prev;
    S.connect.cancelled = true;
    vaultDelete(PENDING);
    S.pending = null;
    S.conn = prev === 'connected' ? 'connected' : 'empty'; S.connect = { stage: 0, error: null, cancelled: false };
    render();
  }
  // Header menu, the step-1 "change" link and the Connect tab: show the connect form in replace mode.
  function startSwitch() {
    S.menu = null; S.switching = true; S.confirmDisconnect = false;
    S.form = { apiKey: '', workspaceId: '', signingSecret: '' };
    S.connect = { stage: 0, error: null, cancelled: false };
    goTab('connect');
  }
  function stopSwitch() {
    S.switching = false; S.form = { apiKey: '', workspaceId: '', signingSecret: '' };
    S.connect = { stage: 0, error: null, cancelled: false };
    render();
  }
  function hintOf(v) { if (!v) return ''; const i = v.indexOf('_'); return (i > 0 && i <= 4 ? v.slice(0, i + 1) : '') + '…' + v.slice(-4); }
  async function saveReplacement() {
    const key = S.replace; const value = S.replaceValue.trim();
    if (!key || !value) return;
    try {
      await vaultSet(key, value);
      S.replace = null; S.replaceValue = '';
      S.toast = { icon: 'key', title: 'Saved in the Vault', meta: key.replace('_', ' ').toLowerCase() + ' replaced' };
      armToast();
      refresh();
    } catch (err) { S.replaceError = err.message; render(); }
  }
  async function disconnect() {
    await Promise.all(['API_KEY', 'WORKSPACE_ID', 'SIGNING_SECRET', PENDING].map(vaultDelete));
    resetWorkspaceState();
    S.switching = false; S.pending = null;
    S.conn = 'empty'; S.tab = 'connect';
    store('tab', 'connect');
    render();
    refresh();
  }

  // ════════════════════════════════════════════════════════════════════════
  // RENDER
  // ════════════════════════════════════════════════════════════════════════
  const $ = (id) => document.getElementById(id);
  function render(tickOnly) {
    renderFoot();
    if (tickOnly) return;
    const active = document.activeElement;
    const key = active && active.dataset ? active.dataset.key : null;
    const sel = key && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
    const bodyEl = $('body'); const scroll = bodyEl.scrollTop;
    const docEl = document.querySelector('.r-doc'); const docScroll = docEl ? docEl.scrollTop : 0;
    renderHead();
    bodyEl.replaceChildren(renderBody());
    $('overlay').replaceChildren(renderOverlay());
    bodyEl.scrollTop = scroll;
    const docAfter = document.querySelector('.r-doc'); if (docAfter && S.help.open) docAfter.scrollTop = docScroll;
    if (key) {
      const el = document.querySelector('[data-key="' + key + '"]');
      if (el) { el.focus(); if (sel) { try { el.setSelectionRange(sel[0], sel[1]); } catch { /* not a text field */ } } }
    }
  }

  // ── header ───────────────────────────────────────────────────────────────
  function renderHead() {
    const sum = summary();
    const step = setupStep();
    const tabs = [];
    if (setupVisible()) tabs.push({ id: 'start', label: 'Get started', badge: step + '/4', brand: true });
    tabs.push({ id: 'sequences', label: 'Sequences', badge: connected() && S.loaded ? S.sequences.length : null });
    tabs.push({ id: 'results', label: 'Results' });
    const failed = failedTotal();
    tabs.push({ id: 'people', label: 'People', badge: connected() && failed ? failed : null, red: true });
    tabs.push({ id: 'connect', label: 'Connect' });
    const off = (id) => !connected() && id !== 'connect' && id !== 'start';
    $('head').replaceChildren(
      h('div', { class: 'r-head-row' },
        h('img', { class: 'r-logo', src: 'reach-icon.png', alt: 'Reach' }),
        h('div', { class: 'r-row', style: { gap: '6px', alignItems: 'baseline' } }, h('span', { class: 'r-wordmark' }, 'Reach'), h('span', { class: 'r-tag' }, 'plugin')),
        (connected() || switchBusy()) && S.status && S.status.summary ? h('div', { style: { position: 'relative', marginLeft: '6px', minWidth: '0' }, 'data-menu-root': '' },
          h('button', { disabled: switchBusy(), class: 'r-ws r-ws-btn' + (S.menu === 'ws' || S.menu === 'ws-disconnect' ? ' on' : ''), title: workspaceName() + (workspaceId() ? ' · ' + workspaceId() : '') + ' — switch or disconnect', 'aria-haspopup': 'menu', 'aria-expanded': S.menu === 'ws' || S.menu === 'ws-disconnect' ? 'true' : 'false',
            onclick: () => { S.menu = S.menu === 'ws' || S.menu === 'ws-disconnect' ? null : 'ws'; render(); } },
          ic('workspaces', 12, { color: 'var(--text-muted)' }), h('span', { class: 'r-ws-name' }, workspaceName()),
          typeof sum.contactCount === 'number' ? h('span', { class: 'r-hide-n', style: { color: 'var(--text-dim)' } }, '· ' + plural(sum.contactCount, 'contact')) : null,
          ic('expand_more', 14, { color: 'var(--text-muted)' })),
          S.menu === 'ws' || S.menu === 'ws-disconnect' ? workspaceMenu() : null) : null,
        h('span', { class: 'r-sp' }),
        h('button', { class: 'r-iconbtn r-helpbtn', title: 'Help & guide (?)', 'aria-label': 'Help & guide', onclick: () => openHelp() }, ic('help', 17)),
        h('button', { class: 'r-iconbtn', title: 'Refresh', 'aria-label': 'Refresh', disabled: !connected() || S.refreshing, onclick: () => refresh() }, ic('refresh', 15, { spin: S.refreshing })),
        h('button', { class: 'r-iconbtn', title: 'Open the sequence editor', 'aria-label': 'Open the sequence editor', disabled: !connected(), onclick: () => { const d = S.sequences.find((q) => q.status === 'draft') || S.sequences[0]; openEditor(d ? { seq: d.id } : { mode: 'new', tag: triggerTag() }); } }, ic('open_in_new', 14)),
        h('div', { style: { position: 'relative' }, 'data-menu-root': '' },
          h('button', { class: 'r-iconbtn', title: 'More', 'aria-label': 'More', onclick: () => { S.menu = S.menu === 'more' ? null : 'more'; render(); } }, ic('more_horiz', 16)),
          S.menu === 'more' ? moreMenu() : null),
      ),
      h('div', { class: 'r-tabs', role: 'tablist' }, tabs.map((t) => h('button', {
        class: 'r-tab' + (S.tab === t.id ? ' on' : '') + (off(t.id) ? ' off' : ''),
        role: 'tab', 'aria-selected': S.tab === t.id ? 'true' : 'false', disabled: off(t.id),
        onclick: () => goTab(t.id),
      }, t.brand ? ic('flag', 14, { color: 'var(--brand)' }) : null, t.label,
      t.badge !== null && t.badge !== undefined ? h('span', { class: 'r-badge' + (t.red ? ' red' : '') }, String(t.badge)) : null))),
    );
  }
  // #8118 — header workspace menu: switch, or disconnect with the same confirm the Connect tab uses.
  function workspaceMenu() {
    const sum = summary();
    const head = h('div', { class: 'r-col', style: 'gap:1px;padding:7px 10px 8px;border-bottom:1px solid var(--border);margin-bottom:3px' },
      h('span', { style: 'font-size:12.5px;font-weight:600;color:var(--text-hi);overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, workspaceName()),
      h('span', { class: 'r-meta', style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, [workspaceId(), typeof sum.contactCount === 'number' ? plural(sum.contactCount, 'contact') : null].filter(Boolean).join(' · ')));
    if (S.menu === 'ws-disconnect') {
      return h('div', { class: 'r-menu', role: 'menu', style: { left: '0', top: '28px', width: '280px' } }, head,
        h('div', { class: 'r-col', style: 'gap:10px;padding:6px 10px 8px' },
          h('span', { class: 'r-help' }, 'Remove the key, workspace ID and secret from the Vault?'),
          h('div', { class: 'r-row', style: { gap: '8px', justifyContent: 'flex-end' } },
            h('button', { class: 'r-btn ghost sm', onclick: () => { S.menu = 'ws'; render(); } }, 'Cancel'),
            h('button', { class: 'r-btn danger sm', onclick: () => { S.menu = null; disconnect(); } }, 'Disconnect'))));
    }
    return h('div', { class: 'r-menu', role: 'menu', style: { left: '0', top: '28px', width: '280px' } }, head,
      h('button', { class: 'r-menu-i hi', role: 'menuitem', onclick: () => startSwitch() }, ic('swap_horiz', 17),
        h('div', null, h('b', null, 'Switch workspace…'), h('span', { class: 'd' }, 'Connect a different Reach workspace. You see which one before anything changes.'))),
      h('button', { class: 'r-menu-i r-menu-danger', role: 'menuitem', onclick: () => { S.menu = 'ws-disconnect'; render(); } }, ic('link_off', 17),
        h('div', null, h('b', null, 'Disconnect'), h('span', { class: 'd' }, 'Remove the key, workspace ID and secret from the Vault.'))));
  }
  function moreMenu() {
    const item = (icon, title, desc, fn) => h('button', { class: 'r-menu-i', onclick: () => { S.menu = null; fn(); } }, ic(icon, 17), h('div', null, h('b', null, title), desc ? h('span', { class: 'd' }, desc) : null));
    return h('div', { class: 'r-menu', style: { right: '0', top: '30px', width: '260px' } },
      item('open_in_new', 'Open Reach', 'Your workspace in the browser.', () => openExternal(reachUrl('/sequences'))),
      item('key', 'Reach API settings', 'Settings → API: "Connect Orbit" and "Connect your app\'s signups".', () => openExternal(reachUrl('/settings?tab=api'))),
      item('help', 'Help & guide', 'How Reach works, and a brief for your agents.', () => openHelp()),
      item('restart_alt', 'Replay Get started', 'Show the setup steps again.', () => { S.forceSetup = true; goTab('start'); }),
    );
  }

  // ── footer ───────────────────────────────────────────────────────────────
  function renderFoot() {
    let tone = 'dim'; let text = 'not connected · add an Orbit key in Connect';
    if (S.conn === 'connecting') { tone = 'yellow'; text = 'connecting · checking key with Reach…'; }
    else if (S.conn === 'confirm') { tone = 'yellow'; text = 'confirm the workspace to finish connecting · nothing saved yet'; }
    else if (S.conn === 'error') { tone = 'red'; text = 'not connected · last attempt failed at ' + clock(); }
    else if (S.conn === 'unknown') { tone = 'yellow'; text = 'loading…'; }
    else if (connected() && S.failing) {
      tone = 'red';
      const wait = Math.max(0, Math.round((S.nextRetryAt - Date.now()) / 1000));
      text = 'Reach not responding · ' + (S.lastGood ? 'last good refresh ' + ago(Date.now() - S.lastGood) : 'no data yet') + ' · retrying in ' + wait + ' s';
    } else if (connected()) {
      tone = 'green';
      text = 'connected · ' + workspaceName() + (workspaceId() ? ' (' + workspaceId() + ')' : '') + ' · ' + (S.refreshing ? 'refreshing…' : 'refreshed ' + (S.lastGood ? ago(Date.now() - S.lastGood) : '—'));
    }
    const color = { green: 'var(--green)', red: 'var(--red)', yellow: 'var(--yellow)', dim: 'var(--text-dim)' }[tone];
    $('foot').replaceChildren(
      h('span', { class: 'r-dot' + (tone === 'dim' ? '' : ' glow'), style: { color } }),
      h('span', { class: 'r-foot-t' }, text),
      h('span', { class: 'r-sp' }),
      h('span', null, VERSION),
    );
  }

  // ── body ─────────────────────────────────────────────────────────────────
  function renderBody() {
    if (S.conn === 'unknown' && !S.loaded) return frag(h('div', { class: 'r-skel', style: { height: '64px' } }), h('div', { class: 'r-skel', style: { height: '180px' } }));
    switch (S.tab) {
      case 'start': return startTab();
      case 'results': return resultsTab();
      case 'people': return peopleTab();
      case 'connect': return connectTab();
      default: return sequencesTab();
    }
  }

  function failingCallout() {
    const f = S.failing;
    const mins = f.since ? ago(Date.now() - f.since) : null;
    return h('div', { class: 'r-callout err' },
      ic('cloud_off', 17),
      h('div', { style: { flex: '1' } },
        h('div', { class: 't' }, 'Reach isn\'t responding'),
        h('div', null, mins ? 'Showing what Orbit had ' + mins + '. Actions are off until Reach answers.' : 'Orbit has nothing to show yet. Actions are off until Reach answers.'),
        h('div', { class: 'mono', style: { fontSize: '11px', color: 'var(--red)', marginTop: '4px' } },
          f.tool + ' · ' + (f.timeout ? 'timed out after ' + TRY_TIMEOUT_MS / 1000 + ' s' : f.message) + ' · ' + f.tries + (f.tries === 1 ? ' try' : ' tries'))),
      h('button', { class: 'r-btn secondary sm', onclick: () => refresh() }, ic('refresh', 14, { spin: S.refreshing }), 'Retry now'));
  }

  function agentPrompt(text, key, title) {
    const a = S.agent[key];
    return h('div', { class: 'r-col', style: { gap: '8px' } },
      h('div', { class: 'r-prompt' }, text),
      h('div', { class: 'r-row', style: { gap: '6px', flexWrap: 'wrap' } },
        h('button', { class: 'r-btn secondary sm', onclick: () => copy(text, key) },
          S.copied === key ? frag(ic('check', 14, { color: 'var(--green)' }), 'Copied') : frag(ic('content_copy', 13), 'Copy prompt')),
        h('button', { class: 'r-btn brand sm', disabled: !!(a && (a.phase === 'queuing' || a.phase === 'queued')), onclick: () => openAgentPicker(key) }, ic('smart_toy', 14), 'Send to an agent'),
        h('span', { class: 'r-meta', style: { color: 'var(--text-dim)' } }, 'goes to Orbit\'s queue · runs only after you approve it')),
      agentStatus(key, text, title || 'Reach'));
  }

  // ── Send to an agent (#8050): queue a prompt that waits for approval ─────
  async function loadProjects(force) {
    if (S.projects && !force) return S.projects;
    try {
      const r = await callTool('reach_projects', {}, { timeoutMs: 8000 });
      S.projects = (r && r.projects) || [];
    } catch { S.projects = []; }
    return S.projects;
  }
  async function openAgentPicker(key) {
    const prev = S.agent[key];
    S.agent[key] = { open: true, phase: 'pick', project: (prev && prev.project) || store('agent.project') || null };
    render();
    await loadProjects();
    const a = S.agent[key];
    if (a && a.project && !S.projects.some((p) => p.slug === a.project)) a.project = null;
    if (a && !a.project && S.projects.length === 1) a.project = S.projects[0].slug;
    render();
  }
  async function queueAgentPrompt(key, text, title) {
    const a = S.agent[key]; if (!a || !a.project) return;
    a.phase = 'queuing'; a.error = null; render();
    try {
      const r = await callTool('reach_queue_agent_prompt', { project: a.project, title, body: text }, { timeoutMs: 60_000 });
      Object.assign(a, { phase: 'queued', id: r.id, number: r.promptNumber, status: r.status, since: Date.now() });
      store('agent.project', a.project);
      armAgentPoll();
    } catch (err) {
      a.phase = 'error'; a.error = err.message;
    }
    render();
  }
  const AGENT_WAITING = { pending_review: 'Orbit is reviewing the prompt, then it waits for your approval in the Queue.', pending_approval: 'Waiting for your approval in Orbit\'s Queue.', pending_confirmation: 'Orbit needs one answer from you in the Queue before it can run.', waiting: 'Waiting on another prompt to finish first.', pending: 'Approved — starting soon.', launching: 'Starting the agent…', running: 'An agent is writing…' };
  const AGENT_DONE = /^(completed|shipped|partial)$/;
  const AGENT_BAD = /^(failed|cancelled|rejected)$/;
  let agentTimer = null;
  function armAgentPoll() {
    if (agentTimer) return;
    agentTimer = setInterval(async () => {
      const live = Object.values(S.agent).filter((a) => a && a.phase === 'queued' && a.id && !AGENT_DONE.test(a.status || '') && !AGENT_BAD.test(a.status || ''));
      if (!live.length) { clearInterval(agentTimer); agentTimer = null; return; }
      for (const a of live) {
        try {
          const r = await callTool('reach_queued_prompt_status', { id: a.id }, { timeoutMs: 8000 });
          if (r && r.found) { const was = a.status; a.status = r.status; a.number = r.promptNumber || a.number; if (was !== a.status && AGENT_DONE.test(a.status)) refresh(); }
        } catch { /* keep the last known status */ }
      }
      render();
    }, AGENT_POLL_MS);
  }
  function agentStatus(key, text, title) {
    const a = S.agent[key];
    if (!a || !a.open) return null;
    if (a.phase === 'queued' || a.phase === 'queuing') {
      const done = AGENT_DONE.test(a.status || '');
      const bad = AGENT_BAD.test(a.status || '');
      const msg = a.phase === 'queuing' ? 'Adding it to Orbit\'s queue…' : done ? 'The agent finished. Anything it drafted shows up in Sequences.' : bad ? 'The queued prompt was ' + a.status + '. Nothing changed in Reach.' : (AGENT_WAITING[a.status] || 'In Orbit\'s queue.');
      return h('div', { class: 'r-card pad r-row', style: { gap: '10px' } },
        done ? ic('check_circle', 18, { fill: true, color: 'var(--green)' }) : bad ? ic('error', 18, { color: 'var(--red)' }) : ic('progress_activity', 18, { spin: true, color: 'var(--brand)' }),
        h('div', { class: 'r-col', style: { gap: '1px', flex: '1' } },
          h('span', { style: 'font-size:13px;font-weight:600;color:var(--text-hi)' }, msg),
          a.id ? h('span', { class: 'r-meta' }, 'queue item ' + (a.number ? '#' + a.number + ' · ' : '') + 'row ' + a.id + ' · ' + a.project + ' · ' + (a.status || 'queued')) : null),
        done || bad ? h('button', { class: 'r-textbtn', onclick: () => { delete S.agent[key]; render(); } }, 'dismiss') : null);
    }
    const projects = S.projects;
    return h('div', { class: 'r-card pad r-col', style: { gap: '10px' } },
      h('div', { class: 'r-row', style: { gap: '8px' } }, ic('smart_toy', 16, { color: 'var(--brand)' }), h('b', { style: 'font-size:12.5px;font-weight:600;color:var(--text-hi)' }, 'Send to an agent in which project?')),
      projects === null ? h('div', { class: 'r-row r-help', style: { gap: '6px' } }, ic('progress_activity', 14, { spin: true }), 'Loading your Orbit projects…')
        : projects.length ? h('select', { class: 'r-pick-sel', 'aria-label': 'Project', onchange: (e) => { a.project = e.target.value; render(); } },
          h('option', { value: '' }, 'Choose a project'),
          projects.map((p) => { const o = h('option', { value: p.slug }, p.name + (p.name !== p.slug ? ' (' + p.slug + ')' : '')); if (p.slug === a.project) o.selected = true; return o; }))
          : h('div', { class: 'r-help' }, 'Orbit has no projects registered. Add your app as a project first.'),
      a.error ? h('div', { class: 'r-help err' }, a.error) : null,
      h('div', { class: 'r-row', style: { gap: '6px', flexWrap: 'wrap' } },
        h('button', { class: 'r-btn brand sm', disabled: !a.project, onclick: () => queueAgentPrompt(key, text, title) }, ic('playlist_add', 14), 'Add to Orbit\'s queue'),
        h('button', { class: 'r-btn ghost sm', onclick: () => { delete S.agent[key]; render(); } }, 'Cancel'),
        h('span', { class: 'r-meta', style: { color: 'var(--text-dim)' } }, 'it waits for your approval · nothing runs on its own')));
  }

  function signupCard() {
    const su = S.signup;
    if (su && su.lastContactAt) {
      return h('div', { class: 'r-card pad r-row', style: { gap: '12px', alignItems: 'flex-start' } },
        h('div', { style: 'width:30px;height:30px;border-radius:8px;background:var(--green-dim);display:grid;place-items:center;color:var(--green);flex-shrink:0' }, ic('how_to_reg', 17)),
        h('div', { class: 'r-col', style: { gap: '3px', flex: '1' } },
          h('div', { style: 'font-size:13px;font-weight:600;color:var(--text-hi)' }, 'Your app\'s signups are arriving — last one ' + rel(su.lastContactAt)),
          h('div', { class: 'r-meta' }, 'source ' + su.source + ' · ' + n(su.countLast24h) + ' in the last 24 h · signed ', ic('check', 11, { color: 'var(--green)', style: { verticalAlign: '-1px' } }))),
        h('button', { class: 'r-textbtn r-hide-n', onclick: () => openHelp('code') }, ic('tune', 12), 'details'));
    }
    return h('div', { class: 'r-card pad r-col', style: { gap: '12px' } },
      h('div', { class: 'r-row', style: { gap: '12px', alignItems: 'flex-start' } },
        h('div', { style: 'width:30px;height:30px;border-radius:8px;background:var(--surface-lo);border:1px dashed var(--border-hi);display:grid;place-items:center;color:var(--text-muted);flex-shrink:0' }, ic('person_add', 17)),
        h('div', { class: 'r-col', style: { gap: '3px', flex: '1' } },
          h('div', { style: 'font-size:13px;font-weight:600;color:var(--text-hi)' }, 'No signups received yet — ask an agent to wire your signup flow'),
          h('div', { class: 'r-sub' }, 'Sequences that start on ', tagChip(triggerTag()), ' stay quiet until your app sends new users to Reach.'))),
      h('div', { style: { paddingLeft: '42px' }, class: 'r-ob-indent' }, agentPrompt(signupPrompt(), 'signup', 'Wire app signups to Reach')));
  }

  // ── Get started ──────────────────────────────────────────────────────────
  const OB_STEPS = [
    { t: 'Connect your Reach account', d: 'So Orbit can see your sequences and results.' },
    { t: 'Send your app\'s signups to Reach', d: 'An agent adds a few lines to your signup code. You test it once.' },
    { t: 'Make your first sequence', d: 'Pick a starter. An agent writes the emails for your app.' },
    { t: 'Test it, then turn it on', d: 'Send yourself a copy. Activate asks for your approval.' },
  ];
  function startTab() {
    const step = setupStep();
    const bodies = [obConnect, obSignups, obDraft, obLive];
    return frag(
      step === 0 ? obHow() : null,
      label('set up · about 10 minutes', h('span', { class: 'r-meta' }, step + ' of 4 done')),
      h('div', { class: 'r-card', style: { overflow: 'hidden' } }, OB_STEPS.map((s, i) => {
        const st = i < step ? 'done' : i === step ? 'now' : 'todo';
        return h('div', { style: { padding: '14px 16px', borderTop: i ? '1px solid var(--border)' : '0', background: st === 'done' ? 'var(--surface-hi)' : 'var(--surface)' } },
          obStepHead(i + 1, s, st, i === 0 && st === 'done' ? connectedLine() : null),
          st === 'now' ? h('div', { class: 'r-ob-body' }, bodies[i]()) : null);
      })),
      obGlossary(),
    );
  }
  function obHow() {
    const box = (icon, title, detail) => h('div', { class: 'r-row', style: 'gap:10px;align-items:flex-start;padding:10px 12px;border-radius:8px;background:var(--surface-hi);border:1px solid var(--border);height:100%' },
      h('span', { style: 'width:28px;height:28px;border-radius:7px;background:var(--brand-dim);color:var(--brand-ink);display:grid;place-items:center;flex-shrink:0' }, ic(icon, 16)),
      h('div', { class: 'r-col', style: { gap: '4px' } }, h('span', { style: 'font-size:12.5px;font-weight:600;color:var(--text-hi);line-height:1.35' }, title), h('span', { class: 'r-meta', style: { fontSize: '10.5px' } }, detail)));
    const arrow = () => h('span', { class: 'arrow' }, ic('arrow_forward', 18));
    return h('div', { class: 'r-card pad r-col', style: { gap: '12px' } },
      h('div', { class: 'r-col', style: { gap: '3px' } },
        h('div', { class: 'r-h' }, 'Send emails to your app\'s new users, automatically'),
        h('div', { class: 'r-sub' }, 'You write a short series once. Reach sends it to everyone who signs up, spaced out over days. Here\'s the whole idea:')),
      h('div', { class: 'r-ob-how' },
        box('person_add', 'Someone signs up in your app', 'e.g. maya@lumen.dev'), arrow(),
        box('sell', 'Your app tells Reach and adds a tag', tagChip(triggerTag())), arrow(),
        box('schedule_send', 'The sequence for that tag emails them', 'welcome now · tips in 1 day · check-in in 3')),
      h('div', { class: 'r-row r-help', style: { gap: '6px' } }, ic('verified_user', 14, { color: 'var(--text-dim)' }), 'Nothing sends while you set up. You approve the moment it goes live.'));
  }
  // #8118 — Get started step 1, once done, names the connected workspace and offers "change".
  function connectedLine() {
    if (!connected() || !S.status || !S.status.summary) return null;
    const sum = summary();
    return h('span', { class: 'r-row', style: { gap: '8px', flexWrap: 'wrap' } },
      h('span', { class: 'r-meta' }, 'Connected to ' + workspaceName() + (typeof sum.contactCount === 'number' ? ' · ' + plural(sum.contactCount, 'contact') : '')),
      h('button', { class: 'r-textbtn', onclick: () => startSwitch() }, ic('swap_horiz', 12), 'change'));
  }
  function obStepHead(num, s, st, extra) {
    const style = st === 'done' ? 'background:var(--green);border-color:var(--green);color:#fff' : st === 'now' ? 'background:var(--brand);border-color:var(--brand);color:#fff' : '';
    return h('div', { class: 'r-row', style: { gap: '12px', alignItems: 'flex-start' } },
      h('span', { class: 'r-stepno', style }, st === 'done' ? ic('check', 15) : String(num)),
      h('div', { class: 'r-col', style: { gap: '1px', flex: '1', paddingTop: '2px' } },
        h('span', { style: 'font-size:13.5px;font-weight:600;color:' + (st === 'todo' ? 'var(--text-muted)' : 'var(--text-hi)') }, s.t),
        st !== 'done' ? h('span', { class: 'r-sub' }, s.d) : null,
        extra || null),
      st === 'done' ? h('span', { class: 'r-meta', style: { color: 'var(--green)', paddingTop: '3px' } }, 'done') : null,
      st === 'todo' ? ic('lock', 14, { color: 'var(--text-dim)', style: { marginTop: '4px' } }) : null);
  }
  function obConnect() {
    return h('div', { class: 'r-fork' },
      h('div', { class: 'r-card pad r-col', style: 'gap:8px;border-color:var(--brand);box-shadow:0 0 0 3px var(--brand-dim)' },
        h('div', { class: 'r-row', style: { gap: '8px' } }, ic('login', 17, { color: 'var(--brand)' }), h('b', { style: 'font-size:13px;color:var(--text-hi);font-weight:600' }, 'I have a Reach account')),
        h('div', { class: 'r-sub' }, 'Paste three values from Reach\'s settings. We show you where each one is.'),
        h('button', { class: 'r-btn brand sm', style: { alignSelf: 'flex-start' }, onclick: () => goTab('connect') }, 'Connect', ic('arrow_forward', 14))),
      h('div', { class: 'r-card pad r-col', style: { gap: '8px' } },
        h('div', { class: 'r-row', style: { gap: '8px' } }, ic('person_add', 17, { color: 'var(--text-muted)' }), h('b', { style: 'font-size:13px;color:var(--text-hi);font-weight:600' }, 'I don\'t have one yet')),
        h('div', { class: 'r-sub' }, 'Reach is a separate email service. Create a workspace, then come back here. Every workspace starts with a 14-day trial that includes sequences; after that, sequences need Studio or Pro.'),
        h('button', { class: 'r-btn secondary sm', style: { alignSelf: 'flex-start' }, onclick: () => openExternal(reachUrl('/auth/signup')) }, 'Create a Reach account', ic('open_in_new', 13))));
  }
  function obSignups() {
    const su = S.signup; const got = !!(su && su.lastContactAt);
    const sub = (letter, title, dim) => h('div', { class: 'r-row', style: { gap: '8px' } },
      h('span', { class: 'r-stepno', style: 'width:20px;height:20px;font-size:10px' }, letter),
      h('span', { style: 'font-size:12.5px;font-weight:600;color:' + (dim ? 'var(--text-muted)' : 'var(--text-hi)') }, title));
    return h('div', { class: 'r-col', style: { gap: '12px' } },
      h('div', { class: 'r-col', style: { gap: '6px' } }, sub('a', 'Have an agent add it to your app'), h('div', { style: { paddingLeft: '28px' }, class: 'r-ob-indent' }, agentPrompt(signupPrompt(), 'signup', 'Wire app signups to Reach'))),
      h('div', { class: 'r-col', style: { gap: '6px' } }, sub('b', 'Sign up once yourself to check it works'),
        got ? h('div', { class: 'r-callout ok', style: { marginLeft: '28px' } },
          ic('check_circle', 17, { fill: true }),
          h('div', { style: { flex: '1' } },
            h('div', { class: 't' }, 'It works. Reach got ' + (su.lastContactEmail || 'a new signup') + ' ' + rel(su.lastContactAt)),
            h('div', null, 'From source ', h('span', { class: 'mono' }, su.source), '. Every new signup will arrive the same way.')),
          h('button', { class: 'r-btn brand sm', onclick: () => { S.setup.step = 2; saveSetup(); render(); } }, 'Next', ic('arrow_forward', 14)))
          : h('div', { class: 'r-card pad r-col', style: { marginLeft: '28px' } },
            h('div', { class: 'r-row', style: { gap: '10px' } },
              ic('progress_activity', 18, { spin: true, color: 'var(--brand)' }),
              h('div', { class: 'r-col', style: { gap: '1px', flex: '1' } },
                h('span', { style: 'font-size:13px;font-weight:600;color:var(--text-hi)' }, 'Listening for a new signup…'),
                h('span', { class: 'r-sub' }, 'Once the agent\'s change is running, open your app and sign up with an address you can check, like ', h('span', { class: 'mono' }, 'you+test@example.com'), '.'))),
            h('div', { class: 'r-row', style: { gap: '6px', flexWrap: 'wrap' } },
              h('span', { class: 'r-meta', style: { color: 'var(--text-dim)' } }, 'no email is sent to this test address · nothing is live yet'),
              h('span', { class: 'r-sp' }),
              h('button', { class: 'r-textbtn', onclick: () => { S.setup.step = 2; saveSetup(); render(); } }, 'skip for now', ic('arrow_forward', 12))))));
  }
  function obDraft() {
    const chosen = S.setup.starter || 'welcome';
    const starter = STARTERS.find((s) => s.id === chosen) || STARTERS[0];
    return h('div', { class: 'r-col', style: { gap: '12px' } },
      h('div', { class: 'r-starters' }, STARTERS.map((s) => h('button', {
        class: 'r-card r-col r-starter' + (s.id === chosen ? ' on' : ''), style: { padding: '12px 13px', gap: '5px' },
        onclick: () => { S.setup.starter = s.id; saveSetup(); render(); },
      },
      h('div', { class: 'r-row', style: { gap: '6px' } },
        ic(s.id === chosen ? 'radio_button_checked' : 'radio_button_unchecked', 17, { color: s.id === chosen ? 'var(--brand)' : 'var(--text-dim)' }),
        h('b', { style: 'font-size:13px;font-weight:600;color:var(--text-hi)' }, s.t),
        s.rec ? h('span', { class: 'r-meta', style: { marginLeft: 'auto', color: 'var(--brand-ink)' } }, 'start here') : null),
      h('span', { class: 'r-sub', style: { fontSize: '11.5px' } }, s.d),
      s.m ? h('span', { class: 'r-meta', style: { fontSize: '10.5px' } }, s.m) : null))),
      draftingCard(starter),
      S.agent.starter && S.agent.starter.phase !== 'queued' && S.agent.starter.phase !== 'queuing' ? agentStatus('starter', starterPrompt(chosen), 'Draft the "' + starter.t + '" Reach sequence') : null,
      S.agent.starter && /queu/.test(S.agent.starter.phase) && !AGENT_DONE.test(S.agent.starter.status || '') && !AGENT_BAD.test(S.agent.starter.status || '') ? null : h('div', { class: 'r-row', style: { gap: '8px', flexWrap: 'wrap' } },
        h('button', { class: 'r-btn brand', onclick: () => openAgentPicker('starter') }, ic('smart_toy', 15), 'Have an agent write it'),
        h('button', { class: 'r-btn secondary', onclick: () => openEditor({ mode: 'new', name: starter.id === 'blank' ? 'New sequence' : starter.t, tag: triggerTag() }) }, 'I\'ll write it myself', ic('open_in_new', 13)),
        h('button', { class: 'r-textbtn', onclick: () => copy(starterPrompt(chosen), 'starter') }, S.copied === 'starter' ? frag(ic('check', 12), 'copied') : frag(ic('content_copy', 12), 'copy the prompt')),
        h('span', { class: 'r-meta', style: { color: 'var(--text-dim)' } }, 'either way it\'s a draft until you turn it on')));
  }
  function draftingCard(starter) {
    const a = S.agent.starter;
    if (!a || (a.phase !== 'queued' && a.phase !== 'queuing')) return null;
    const running = /^(launching|running)$/.test(a.status || '');
    const done = AGENT_DONE.test(a.status || '');
    const bad = AGENT_BAD.test(a.status || '');
    const title = a.phase === 'queuing' ? 'Adding it to Orbit\'s queue…' : done ? 'The agent finished writing "' + starter.t + '"' : bad ? 'The drafting prompt was ' + a.status : running ? 'An agent is writing "' + starter.t + '"' : (AGENT_WAITING[a.status] || 'In Orbit\'s queue');
    const detail = running ? 'Reading your app\'s README and onboarding screens for what to say. You\'ll review the draft in the editor.' : done ? 'Open Sequences to review it.' : bad ? 'Nothing changed in Reach. Try again, or write it yourself.' : 'Approve it in Orbit\'s Queue and the agent starts writing.';
    return h('div', { class: 'r-card pad r-row', style: { gap: '10px' } },
      done ? ic('check_circle', 18, { fill: true, color: 'var(--green)' }) : bad ? ic('error', 18, { color: 'var(--red)' }) : ic('progress_activity', 18, { spin: true, color: 'var(--brand)' }),
      h('div', { class: 'r-col', style: { gap: '1px', flex: '1' } },
        h('span', { style: 'font-size:13px;font-weight:600;color:var(--text-hi)' }, title),
        h('span', { class: 'r-sub' }, detail)),
      a.id ? h('span', { class: 'r-meta', title: 'Orbit queue row ' + a.id + ' · ' + a.project }, (a.number ? '#' + a.number : 'row ' + a.id) + ' · ' + String(a.status || 'queued').replace(/_/g, ' ')) : null,
      done || bad ? h('button', { class: 'r-textbtn', onclick: () => { delete S.agent.starter; render(); } }, 'dismiss') : null);
  }
  function obLive() {
    const draft = S.sequences.find((s) => s.status === 'draft') || S.sequences[0];
    const rows = [
      ['check_circle', 'Draft is ready', draft ? (plural(draft.emailStepCount, 'email') + ' · ' + draft.name) : 'no draft yet', 'var(--green)', draft ? ['Review in the editor', () => openEditor({ seq: draft.id })] : null],
      S.setup.testSent ? ['check_circle', 'Test sent', 'it arrived as subscribers will see it', 'var(--green)', draft ? ['send another', () => openEditor({ seq: draft.id })] : null]
        : ['radio_button_unchecked', 'Send yourself a test', 'from the editor · only to members of your Reach workspace', 'var(--text-dim)', draft ? ['Open the editor', () => openEditor({ seq: draft.id })] : null],
      ['radio_button_unchecked', 'Turn it on', 'Orbit shows who it will email and asks you to approve', 'var(--text-dim)', null],
    ];
    return h('div', { class: 'r-col', style: { gap: '10px' } },
      h('div', { class: 'r-card', style: { padding: '4px 14px' } }, rows.map(([icon, title, detail, color, action], k) => h('div', { class: 'r-row', style: { gap: '10px', padding: '10px 0', borderTop: k ? '1px solid var(--border)' : '0' } },
        ic(icon, 18, { fill: color === 'var(--green)', color }),
        h('div', { class: 'r-col', style: { gap: '0', flex: '1' } }, h('span', { style: 'font-size:12.5px;font-weight:600;color:var(--text-hi)' }, title), h('span', { class: 'r-meta', style: { fontSize: '10.5px' } }, detail)),
        action ? h('button', { class: 'r-textbtn', onclick: action[1] }, action[0]) : null))),
      h('div', { class: 'r-row', style: { gap: '8px' } },
        h('button', { class: 'r-btn primary', disabled: !draft || draft.status !== 'draft' || stale(), onclick: () => openSheet('activate', draft) }, ic('play_arrow', 15, { fill: true }), 'Activate…'),
        h('span', { class: 'r-help' }, draft && draft.triggerType === 'manual' ? 'It only emails people you enroll by hand.' : 'Only people who sign up after this get it.')));
  }
  function obGlossary() {
    const words = [['Sequence', 'A set of emails sent one after another, with waits in between.'], ['Tag', 'A label on a person in Reach. Your app adds one at signup; a sequence starts when it appears.'], ['Wait', 'A pause between emails, like "wait 2 days".'], ['Branch', 'A yes/no split, like "did they click the last email?", so people get different next emails.'], ['Enroll', 'Add someone to a sequence by hand.']];
    return h('div', { class: 'r-col', style: { gap: '8px' } }, label('words you\'ll see'),
      h('div', { class: 'r-card', style: { padding: '2px 14px' } }, words.map(([k, v]) => h('div', { class: 'r-sumrow', style: 'grid-template-columns:92px minmax(0,1fr);padding:8px 0' }, h('span', { class: 'k' }, k), h('span', { class: 'v', style: 'font-size:12px;color:var(--text)' }, v)))));
  }
  function progressCard() {
    const step = setupStep();
    const next = OB_STEPS[step];
    return h('div', { class: 'r-card pad r-row', style: { gap: '12px', borderColor: 'var(--brand-line)' } },
      h('span', { class: 'r-stepno', style: 'background:var(--brand);border-color:var(--brand);color:#fff' }, String(step + 1)),
      h('div', { class: 'r-col', style: { gap: '1px', flex: '1' } }, h('span', { style: 'font-size:13px;font-weight:600;color:var(--text-hi)' }, 'Setup · ' + step + ' of 4 done'), h('span', { class: 'r-sub' }, 'Next: ' + next.t.charAt(0).toLowerCase() + next.t.slice(1) + '.')),
      h('button', { class: 'r-btn brand sm', onclick: () => goTab('start') }, 'Continue', ic('arrow_forward', 14)));
  }

  // ── Sequences ────────────────────────────────────────────────────────────
  function seqMeta(s) {
    const parts = [plural(s.stepCount, 'step')];
    if (typeof s.emailStepCount === 'number') parts.push(s.emailStepCount + ' email' + (s.emailStepCount === 1 ? '' : 's'));
    if (typeof s.waitStepCount === 'number') parts.push(s.waitStepCount + ' wait' + (s.waitStepCount === 1 ? '' : 's'));
    if (s.branchStepCount) parts.push(s.branchStepCount + ' branch' + (s.branchStepCount === 1 ? '' : 'es'));
    const when = s.updatedAt || s.createdAt;
    const age = when ? Date.now() - new Date(when).getTime() : 0;
    const stamp = age > 86_400_000 ? day(when) : rel(when);
    parts.push((s.status === 'active' ? 'live · updated ' : s.status === 'paused' ? 'paused · updated ' : 'edited ') + stamp);
    return parts.join(' · ');
  }
  function seqCard(s) {
    const st = stale(); const act = S.actions[s.id] || {};
    let action;
    if (s.status === 'draft') action = h('button', { class: 'r-btn primary sm', disabled: st || !!act.pending, onclick: () => openSheet('activate', s) }, ic('play_arrow', 15, { fill: true }), 'Activate…');
    else if (s.status === 'active') action = h('button', { class: 'r-btn secondary sm', disabled: st || !!act.pending, onclick: () => pause(s) }, act.pending === 'pause' ? frag(ic('progress_activity', 14, { spin: true }), 'Pausing') : frag(ic('pause', 15, { fill: true }), 'Pause'));
    else action = h('button', { class: 'r-btn tint sm', disabled: st || !!act.pending, onclick: () => openSheet('resume', s) }, ic('play_arrow', 15, { fill: true }), 'Resume…');
    const active = s.activeEnrollmentCount || 0;
    const done = s.status === 'draft' ? '—' : n(s.completedEnrollmentCount);
    return h('div', { class: 'r-card hover' + (st ? ' stale' : ''), style: act.error ? { borderColor: 'var(--red-line)' } : null },
      h('div', { class: 'r-seq' },
        h('div', { class: 'r-col', style: { gap: '6px' } },
          h('div', { class: 'r-row', style: { gap: '9px', flexWrap: 'wrap' } }, h('span', { style: 'font-size:14px;font-weight:600;color:var(--text-hi);letter-spacing:-.15px' }, s.name), pill(s.status)),
          h('div', { class: 'r-row', style: 'gap:6px;flex-wrap:wrap;font-size:12px;color:var(--text)' },
            s.triggerType === 'tag_added'
              ? frag(ic('bolt', 14, { color: 'var(--amber)' }), 'Starts when someone is tagged ', tagChip(s.triggerTagName || '?'))
              : frag(ic('person_add', 14, { color: 'var(--text-muted)' }), 'Manual — starts only when you enroll people')),
          h('div', { class: 'r-meta' }, seqMeta(s))),
        h('div', { class: 'r-seq-stats' },
          h('div', { class: 'r-stat' }, h('div', { class: 'n', style: active ? null : { color: 'var(--text-dim)' } }, n(active)), h('div', { class: 'l' }, s.status === 'paused' ? 'held' : 'on it now')),
          h('div', { class: 'r-stat' }, h('div', { class: 'n', style: 'font-size:13px;padding-top:4px;color:var(--text-muted)' }, done), h('div', { class: 'l' }, 'finished'))),
        h('div', { class: 'r-row r-seq-actions', style: { gap: '4px', justifyContent: 'flex-end' } },
          action,
          h('button', { class: 'r-iconbtn', title: 'Results', 'aria-label': 'Results', disabled: s.status === 'draft', onclick: () => { S.results.seqId = s.id; goTab('results'); } }, ic('bar_chart', 16)),
          h('button', { class: 'r-iconbtn', title: s.status === 'draft' ? 'Edit in the editor' : 'Open in the editor (read-only while live)', 'aria-label': 'Open in the editor', onclick: () => openEditor({ seq: s.id }) }, ic('edit_note', 17)))),
      act.error ? h('div', { class: 'r-row', style: 'gap:8px;padding:9px 16px;border-top:1px solid var(--red-line);background:var(--red-dim);border-radius:0 0 10px 10px;font-size:12px' },
        ic('error', 15, { color: 'var(--red)' }),
        h('span', { style: 'color:var(--text-hi);flex:1' }, act.error.verb + ' didn\'t go through. ', h('span', { class: 'mono', style: 'color:var(--red);font-size:11px' }, act.error.message)),
        h('button', { class: 'r-textbtn', style: { color: 'var(--amber)' }, onclick: async () => { delete S.actions[s.id]; await refresh(); const fresh = S.sequences.find((q) => q.id === s.id); if (fresh && act.error.verb === 'Pause' && fresh.status === 'active') pause(fresh); } }, ic('refresh', 12), 'refresh & retry')) : null);
  }
  function newSeqButton() {
    const item = (icon, title, desc, fn, extra) => h('button', { class: 'r-menu-i' + (extra || ''), onclick: fn }, ic(icon, icon === 'edit_note' ? 18 : 17), h('div', null, h('b', null, title), h('span', { class: 'd' }, desc)));
    let menu = null;
    if (S.menu === 'new') {
      menu = h('div', { class: 'r-menu', style: { right: '0', top: '36px' } },
        item('edit_note', 'Start a blank draft', 'Opens the editor. Pick who it\'s for, then write the emails.', () => openEditor({ mode: 'new', tag: triggerTag() }), ' hi'),
        item('content_copy', 'Copy an existing sequence', 'Same steps and emails, as a new draft.', () => { S.menu = 'copy'; render(); }, S.sequences.length ? '' : ' dis'),
        item('smart_toy', 'Ask an agent to draft it', 'Queues a prompt for an Orbit agent. It writes the draft from your app\'s code after you approve.', () => { S.menu = null; openAgentPicker('newseq'); }),
        h('div', { class: 'r-row r-meta', style: 'gap:6px;padding:8px 10px 5px;border-top:1px solid var(--border);margin-top:3px' }, ic('lock', 12), 'drafts never send'));
    } else if (S.menu === 'copy') {
      menu = h('div', { class: 'r-menu sel', style: { right: '0', top: '36px' } },
        h('div', { class: 'r-row r-meta', style: 'gap:6px;padding:6px 10px' }, ic('content_copy', 12), 'copy which sequence?'),
        S.sequences.map((s) => h('button', { class: 'r-menu-i', onclick: () => copySequence(s) }, h('span', { style: 'flex:1;font-weight:600;color:var(--text-hi)' }, s.name), pill(s.status))));
    }
    return h('div', { style: { position: 'relative' }, 'data-menu-root': '' },
      h('button', { class: 'r-btn brand', onclick: () => { S.menu = S.menu === 'new' || S.menu === 'copy' ? null : 'new'; render(); } }, ic('add', 16), 'New sequence', ic('expand_more', 15)),
      menu);
  }
  function sequencesTab() {
    const list = S.sequences;
    const st = stale();
    const showProgress = connected() && setupVisible() && !S.forceSetup && setupStep() >= 1 && S.loaded;
    if (!st && S.loaded && list.length === 0) return sequencesEmpty();
    const counts = { all: list.length, active: 0, paused: 0, draft: 0 };
    for (const s of list) counts[s.status] = (counts[s.status] || 0) + 1;
    const shown = S.seqFilter === 'all' ? list : list.filter((s) => s.status === S.seqFilter);
    return frag(
      showProgress ? progressCard() : null,
      st ? failingCallout() : signupCard(),
      h('div', { class: 'r-col', style: { gap: '10px' } },
        h('div', { class: 'r-row', style: { justifyContent: 'space-between', gap: '10px' } },
          h('div', { class: 'r-col', style: { gap: '2px' } }, h('div', { class: 'r-h' }, 'Sequences'), h('div', { class: 'r-sub' }, 'Emails that go out on their own, one after another, after someone signs up.')),
          st ? null : newSeqButton()),
        h('div', { class: 'r-row', style: { gap: '6px', flexWrap: 'wrap' } }, ['all', 'active', 'paused', 'draft'].map((k) => h('button', {
          class: 'r-fpill' + (S.seqFilter === k ? ' on' : ''), onclick: () => { S.seqFilter = k; render(); },
        }, k.charAt(0).toUpperCase() + k.slice(1), h('span', { class: 'n' }, String(counts[k] || 0)))))),
      S.agent.newseq ? agentStatus('newseq', blankDraftPrompt(), 'Draft a Reach onboarding sequence') : null,
      h('div', { class: 'r-col', style: { gap: '8px' } },
        shown.length ? shown.map(seqCard) : h('div', { class: 'r-help', style: { padding: '8px 2px' } }, list.length ? 'No ' + S.seqFilter + ' sequences.' : 'No sequences loaded yet.')),
      st ? null : h('div', { class: 'r-row r-help', style: { gap: '6px' } }, ic('verified_user', 14, { color: 'var(--text-dim)' }), 'Activate, Resume and Enroll always ask for your approval before Reach sends anything.'),
    );
  }
  function sequencesEmpty() {
    return frag(
      signupCard(),
      label('sequences · 0'),
      h('div', { class: 'r-card dashed', style: 'padding:36px 28px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:14px' },
        h('div', { style: 'width:52px;height:52px;border-radius:13px;background:var(--surface);border:1px dashed var(--border-hi);display:grid;place-items:center;color:var(--text-dim)' }, ic('schedule_send', 24)),
        h('div', { class: 'r-col', style: { gap: '4px', alignItems: 'center' } },
          h('div', { style: 'font-size:14px;font-weight:600;color:var(--text-hi)' }, 'No sequences yet'),
          h('div', { class: 'r-sub', style: { maxWidth: '440px' } }, 'A sequence is a series of emails that starts when someone gets a tag. Drafts never send — you activate and approve first.')),
        h('button', { class: 'r-btn brand lg', onclick: () => openEditor({ mode: 'new', tag: triggerTag() }) }, ic('add', 17), 'Start a blank draft', ic('open_in_new', 14)),
        h('div', { class: 'r-row r-meta', style: 'gap:10px;width:100%;max-width:560px' }, h('span', { style: 'flex:1;border-top:1px solid var(--border)' }), 'or have an agent draft it', h('span', { style: 'flex:1;border-top:1px solid var(--border)' })),
        h('div', { style: 'width:100%;max-width:560px;text-align:left' }, agentPrompt(blankDraftPrompt(), 'emptydraft', 'Draft a Reach onboarding sequence'))));
  }

  // ── sequence picker (Results / People) ───────────────────────────────────
  function seqPicker(which) {
    const st = which === 'results' ? S.results : S.people;
    const current = S.sequences.find((s) => s.id === st.seqId);
    const open = S.menu === 'pick-' + which;
    return h('div', { class: 'r-pick', 'data-menu-root': '' },
      h('button', { class: 'r-input', onclick: () => { S.menu = open ? null : 'pick-' + which; render(); } },
        ic('schedule_send', 15, { color: 'var(--text-muted)' }),
        h('span', { class: 'val', style: { fontWeight: '600' } }, current ? current.name : 'Pick a sequence'),
        current ? pill(current.status) : null,
        ic('expand_more', 16, { color: 'var(--text-muted)' })),
      open ? h('div', { class: 'r-menu sel', style: { left: '0', top: '38px' } }, S.sequences.map((s) => h('button', {
        class: 'r-menu-i' + (s.id === st.seqId ? ' hi' : ''),
        onclick: () => { S.menu = null; st.seqId = s.id; if (which === 'results') loadResults(); else loadPeople(true); },
      }, h('span', { style: 'flex:1;font-weight:600;color:var(--text-hi)' }, s.name), pill(s.status)))) : null);
  }

  // ── Results ──────────────────────────────────────────────────────────────
  function resultsTab() {
    const R = S.results;
    if (!S.sequences.length) return frag(stale() ? failingCallout() : null, emptyNote('bar_chart', 'Nothing to measure yet', 'Results appear once a sequence is active and has sent its first emails.'));
    const ranges = [['7d', '7 days'], ['30d', '30 days'], ['all', 'All time']];
    const top = h('div', { class: 'r-row', style: { gap: '8px', flexWrap: 'wrap' } },
      seqPicker('results'), h('span', { class: 'r-sp' }),
      ranges.map(([k, l]) => h('button', { class: 'r-fpill' + (R.range === k ? ' on' : ''), onclick: () => { R.range = k; loadResults(); } }, l)));
    const parts = [stale() ? failingCallout() : null, top];
    if (R.error) parts.push(errorNote('Couldn\'t load results', R.error, () => loadResults()));
    const seq = S.sequences.find((s) => s.id === R.seqId);
    if (seq && seq.status === 'draft') { parts.push(emptyNote('edit_note', 'This sequence is a draft', 'Drafts haven\'t sent anything, so there are no results yet. Activate it from Sequences when it\'s ready.')); return frag(parts); }
    if (!R.stats || !R.detail || R.detail.id !== R.seqId) {
      parts.push(R.loading ? frag(h('div', { class: 'r-skel', style: { height: '70px' } }), h('div', { class: 'r-skel', style: { height: '320px' } })) : null);
      return frag(parts);
    }
    const c = R.stats.enrollmentCounts || {};
    const entered = (c.active || 0) + (c.completed || 0) + (c.exited || 0) + (c.failed || 0);
    parts.push(h('div', { class: 'r-card r-stats4', style: R.loading ? { opacity: '.6' } : null }, [['Active', c.active, 'var(--green)'], ['Completed', c.completed, 'var(--blue)'], ['Exited', c.exited, 'var(--text-muted)'], ['Failed', c.failed, 'var(--red)']].map(([l, v, col]) =>
      h('div', { class: 'r-stat' }, h('div', { class: 'r-row', style: 'gap:6px;font-size:11px;color:var(--text-muted);margin-bottom:5px' }, h('span', { class: 'r-dot', style: { color: col } }), l), h('div', { class: 'n', style: l === 'Failed' ? { color: 'var(--red)' } : null }, n(v || 0))))));
    parts.push(label('step funnel · ' + n(entered) + ' entered', h('div', { class: 'r-row r-hide-n', style: 'gap:12px;font-size:11px;color:var(--text-muted)' },
      [['sent', 'var(--bar-sent)'], ['opened', 'var(--bar-open)'], ['clicked', 'var(--bar-click)']].map(([k, col]) => h('span', { class: 'r-row', style: { gap: '5px' } }, h('i', { class: 'r-sw', style: { background: col } }), k)))));
    parts.push(funnel(R.detail, R.stats, entered, c));
    parts.push(h('div', { class: 'r-help' }, resultsHelp(R.detail)));
    return frag(parts);
  }
  function resultsHelp(detail) {
    const steps = detail.steps || [];
    const waits = steps.filter((s) => s.kind === 'wait').map((s) => s.index + 1);
    const branches = steps.filter((s) => s.kind === 'branch').map((s) => s.index + 1);
    const list = (a) => (a.length <= 1 ? String(a[0]) : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]);
    let tail = '';
    if (waits.length) tail += ' Waits count as step' + (waits.length > 1 ? 's ' : ' ') + list(waits) + (branches.length ? ';' : '.');
    if (branches.length) tail += ' the branch' + (branches.length > 1 ? 'es are steps ' : ' is step ') + list(branches) + '.';
    return 'Opens and clicks are unique people. Percentages are of people sent that email. Bars are against everyone who entered.' + tail + (S.results.range !== 'all' ? ' Counts cover enrollments and sends in the selected window.' : '');
  }
  function funnel(detail, stats, entered, counts) {
    const steps = detail.steps || [];
    const metric = new Map((stats.steps || []).map((m) => [m.stepIndex, m]));
    const out = [];
    out.push(h('div', { class: 'r-row', style: 'gap:8px;padding:0 0 0 2px;font-size:12px;color:var(--text-muted)' },
      detail.triggerType === 'tag_added' ? frag(ic('bolt', 14, { color: 'var(--amber)' }), 'Starts when tagged ', tagChip(detail.triggerTagName || '?')) : frag(ic('person_add', 14), 'Starts when you enroll someone')));
    const done = new Set();
    for (const step of steps) {
      if (done.has(step.index)) continue;
      done.add(step.index);
      if (step.kind === 'wait') out.push(waitRow(waitText(step.waitValue, step.waitUnit)));
      else if (step.kind === 'email') out.push(emailStep(step, metric.get(step.index), entered, false));
      else if (step.kind === 'branch') out.push(branchBlock(step, steps, metric, entered, done));
    }
    out.push(h('div', { class: 'r-row', style: 'gap:8px;padding:14px 0 0 2px;font-size:12px;color:var(--text-muted)' }, ic('flag', 14), 'End of sequence · ' + n(counts.completed || 0) + ' completed'));
    return h('div', { class: 'r-col', style: { gap: '0' } }, out);
  }
  const waitRow = (t) => h('div', { class: 'r-wait' }, h('span', { class: 'r-wait-pill' }, ic('hourglass_top', 12), 'wait ' + t));
  function emailStep(step, m, base, compact) {
    const mm = m || { sent: 0, opened: 0, clicked: 0, unsubscribed: 0 };
    const w = (v) => (base > 0 ? Math.min(100, (v / base) * 100) : 0) + '%';
    const row = (k, cls, v, p) => h('div', { class: 'r-frow' }, h('span', { class: 'k' }, k), h('div', { class: 'r-bar' }, h('i', { class: cls, style: { width: w(v) } })), h('span', { class: 'v' }, n(v)), h('span', { class: 'p' }, p));
    return h('div', { class: 'r-card', style: { padding: compact ? '12px 13px' : '14px 16px' } },
      h('div', { class: 'r-row', style: 'gap:10px;margin-bottom:12px;align-items:flex-start' },
        h('span', { class: 'r-stepno' }, String(step.index + 1)),
        h('div', { class: 'r-col', style: { gap: '1px', flex: '1' } },
          h('span', { class: 'r-meta', style: { fontSize: '10px' } }, 'EMAIL'),
          h('span', { style: 'font-size:13px;font-weight:600;color:var(--text-hi);line-height:1.45' }, subject(step.subject))),
        h('span', { class: 'r-meta', style: 'color:var(--text-dim);white-space:nowrap;padding-top:2px' }, ic('unsubscribe', 12, { style: { verticalAlign: '-2px', marginRight: '3px' } }), n(mm.unsubscribed) + ' unsubscribed')),
      h('div', { class: 'r-col', style: { gap: '6px' } },
        row('Sent', 'sent', mm.sent, ''),
        row('Opened', 'open', mm.opened, pct(mm.opened, mm.sent)),
        row('Clicked', 'click', mm.clicked, pct(mm.clicked, mm.sent))));
  }
  function branchQuestion(step, steps) {
    const prevEmail = steps.filter((s) => s.kind === 'email' && s.index < step.index).pop();
    const ref = prevEmail ? 'email ' + (prevEmail.index + 1) : 'the last email';
    if (step.branchCondition === 'opened') return 'did they open ' + ref + '?';
    if (step.branchCondition === 'clicked') return 'did they click ' + ref + '?';
    return 'do they have the tag ' + (step.branchTagName || '?') + '?';
  }
  function branchBlock(step, steps, metric, entered, done) {
    const yes = steps[step.yesStep]; const no = steps[step.noStep];
    const sentOf = (s) => (s && s.kind === 'email' && metric.get(s.index) ? metric.get(s.index).sent : null);
    const ys = sentOf(yes); const ns = sentOf(no);
    const checked = ys !== null || ns !== null ? (ys || 0) + (ns || 0) : null;
    const verb = step.branchCondition === 'opened' ? 'opened' : step.branchCondition === 'clicked' ? 'clicked' : 'has tag';
    const verbNo = step.branchCondition === 'opened' ? 'didn\'t open' : step.branchCondition === 'clicked' ? 'didn\'t click' : 'no tag';
    const column = (target, yesSide) => {
      if (target) done.add(target.index);
      const body = !target ? h('div', { class: 'r-help', style: { textAlign: 'center' } }, 'ends here')
        : target.kind === 'email' ? emailStep(target, metric.get(target.index), entered, true)
          : h('div', { class: 'r-card', style: 'padding:10px 13px;font-size:12px;color:var(--text)' }, 'Step ' + (target.index + 1) + ' · ' + (target.kind === 'wait' ? 'wait ' + waitText(target.waitValue, target.waitUnit) : target.kind));
      const count = sentOf(target);
      return h('div', { class: 'r-col', style: { gap: '6px' } },
        h('div', { class: 'r-row', style: { gap: '6px', justifyContent: 'center' } },
          h('span', { class: 'r-pill ' + (yesSide ? 'active' : 'exited'), style: { letterSpacing: '.6px' } }, (yesSide ? 'YES · ' + verb : 'NO · ' + verbNo)),
          count !== null ? h('span', { class: 'r-meta' }, n(count)) : null),
        body);
    };
    return h('div', { class: 'r-col', style: { gap: '0' } },
      step.waitValue ? waitRow(waitText(step.waitValue, step.waitUnit)) : null,
      h('div', { class: 'r-card', style: 'padding:11px 16px;display:flex;align-items:center;gap:10px;background:var(--surface-hi)' },
        h('span', { class: 'r-stepno', style: 'background:var(--amber-dim);border-color:var(--amber-line);color:var(--amber)' }, ic('call_split', 14)),
        h('div', { style: 'flex:1;font-size:13px;color:var(--text-hi)' }, h('span', { style: { fontWeight: '600' } }, 'Branch'), ' · ' + branchQuestion(step, steps)),
        checked !== null ? h('span', { class: 'r-meta' }, n(checked) + ' checked') : null),
      h('div', { style: 'position:relative;height:22px', class: 'r-fork-lines' },
        h('span', { style: 'position:absolute;left:25%;right:25%;top:11px;border-top:1.5px solid var(--border-hi)' }),
        h('span', { style: 'position:absolute;left:50%;top:0;height:11px;border-left:1.5px solid var(--border-hi)' }),
        h('span', { style: 'position:absolute;left:25%;top:11px;bottom:0;border-left:1.5px solid var(--border-hi)' }),
        h('span', { style: 'position:absolute;left:75%;top:11px;bottom:0;border-left:1.5px solid var(--border-hi)' })),
      h('div', { class: 'r-fork' }, column(yes, true), column(no, false)));
  }
  function emptyNote(icon, title, text) {
    return h('div', { class: 'r-card dashed', style: 'padding:30px 24px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px' },
      h('div', { style: 'width:44px;height:44px;border-radius:12px;background:var(--surface);border:1px dashed var(--border-hi);display:grid;place-items:center;color:var(--text-dim)' }, ic(icon, 22)),
      h('div', { style: 'font-size:14px;font-weight:600;color:var(--text-hi)' }, title),
      h('div', { class: 'r-sub', style: { maxWidth: '420px' } }, text));
  }
  function errorNote(title, message, retry) {
    return h('div', { class: 'r-callout err' }, ic('error', 17),
      h('div', { style: { flex: '1' } }, h('div', { class: 't' }, title), h('div', { class: 'mono', style: 'font-size:11px;color:var(--red);margin-top:2px' }, message)),
      retry ? h('button', { class: 'r-btn secondary sm', onclick: retry }, ic('refresh', 14), 'Retry') : null);
  }

  // ── People ───────────────────────────────────────────────────────────────
  function stepLabel(detail, row) {
    const steps = (detail && detail.steps) || [];
    const s = steps[row.currentStepIndex];
    const short = (t) => { const c = String(t || 'email').replace(/\{\{\s*\w+\s*\}\}/g, '').replace(/[\s,·:-]+$/, '').trim() || 'email'; return c.length > 34 ? c.slice(0, 33) + '…' : c; };
    const at = (i) => (steps[i] ? (i + 1) + ' · ' + (steps[i].kind === 'email' ? short(steps[i].subject) : steps[i].kind === 'wait' ? 'wait ' + waitText(steps[i].waitValue, steps[i].waitUnit) : 'branch') : String(i + 1));
    if (row.status === 'completed') return 'Finished · ' + at(row.currentStepIndex);
    if (row.status === 'exited') return 'Left at ' + at(row.currentStepIndex);
    if (!s) return 'Step ' + (row.currentStepIndex + 1);
    if (s.kind === 'wait') return (row.currentStepIndex + 1) + ' · Waiting · ' + waitText(s.waitValue, s.waitUnit);
    if (s.kind === 'branch') return (row.currentStepIndex + 1) + ' · Branch · ' + branchQuestion(s, steps);
    return at(row.currentStepIndex);
  }
  function peopleTab() {
    const P = S.people;
    if (!S.sequences.length) return frag(stale() ? failingCallout() : null, emptyNote('group', 'Nobody to show yet', 'People appear here once a sequence is active and someone enters it.'));
    const seq = S.sequences.find((s) => s.id === P.seqId);
    const canEnroll = seq && seq.status === 'active' && seq.triggerType === 'manual' && !stale();
    const parts = [stale() ? failingCallout() : null];
    parts.push(h('div', { class: 'r-row', style: { gap: '8px', flexWrap: 'wrap' } },
      seqPicker('people'),
      h('label', { class: 'r-input', style: { flex: '1 1 160px' } }, ic('search', 15, { color: 'var(--text-dim)' }),
        h('input', { class: 'r-in', 'data-key': 'people-q', placeholder: 'Search name or email', value: P.q, oninput: (e) => { P.q = e.target.value; render(); } })),
      h('button', {
        class: 'r-btn tint', disabled: !canEnroll, onclick: () => openSheet('enroll', seq),
        title: canEnroll ? 'Add someone by hand. Orbit asks you to approve first.' : 'Only an active, manual sequence takes hand enrollment. Tag-started sequences enroll people when they get the tag.',
      }, ic('person_add', 15), 'Enroll…')));
    const c = (P.stats && P.stats.enrollmentCounts) || {};
    const failed30 = P.stats30 && P.stats30.enrollmentCounts ? P.stats30.enrollmentCounts.failed : 0;
    if (failed30 > 0) {
      parts.push(h('div', { class: 'r-callout err' }, ic('mark_email_unread', 17),
        h('div', { style: { flex: '1' } }, h('span', { class: 't' }, n(failed30) + ' deliver' + (failed30 === 1 ? 'y' : 'ies') + ' failed in the last 30 days.'), ' Usually a mistyped address or a full mailbox. Reach stops sending to that person; nobody is retried without you.'),
        h('button', { class: 'r-textbtn', style: 'color:var(--red);white-space:nowrap', onclick: () => { P.filter = 'failed'; loadPeople(true); } }, 'show failed')));
    }
    const all = (c.active || 0) + (c.completed || 0) + (c.exited || 0) + (c.failed || 0);
    parts.push(h('div', { class: 'r-row', style: { gap: '6px', flexWrap: 'wrap' } }, [['all', 'All', all], ['active', 'Active', c.active], ['completed', 'Completed', c.completed], ['exited', 'Exited', c.exited], ['failed', 'Failed', c.failed]].map(([k, l, v]) =>
      h('button', { class: 'r-fpill' + (k === 'failed' ? ' red' : '') + (P.filter === k ? ' on' : ''), onclick: () => { P.filter = k; loadPeople(true); } }, l, h('span', { class: 'n' }, n(v || 0))))));
    if (P.error) parts.push(errorNote('Couldn\'t load people', P.error, () => loadPeople(true)));
    const q = P.q.trim().toLowerCase();
    const rows = q ? P.rows.filter((r) => [r.firstName, r.lastName, r.email].filter(Boolean).join(' ').toLowerCase().includes(q)) : P.rows;
    const table = h('div', { class: 'r-card r-table' },
      h('div', { class: 'r-tr th' }, h('span', null, 'Contact'), h('span', null, 'Status'), h('span', null, 'Current step'), h('span', null, 'Enrolled'), h('span', null, 'Last delivery error')),
      rows.map((r) => {
        const name = [r.firstName, r.lastName].filter(Boolean).join(' ') || r.email || r.contactId;
        return h('div', { class: 'r-tr' + (r.status === 'failed' ? ' fail' : '') },
          h('div', { class: 'c-who r-col', style: { gap: '0' } }, h('span', { style: 'font-weight:600;color:var(--text-hi)' }, name), h('span', { class: 'r-meta', style: 'overflow:hidden;text-overflow:ellipsis' }, r.email || '')),
          h('div', { class: 'c-st' }, pill(r.status)),
          h('div', { class: 'c-step', style: { color: 'var(--text)' } }, stepLabel(P.detail, r)),
          h('div', { class: 'c-date r-meta' }, day(r.enrolledAt)),
          h('div', { class: 'c-err' }, r.lastErrorMessage ? h('span', { class: 'err' }, ic('error', 12, { style: { verticalAlign: '-2px', marginRight: '4px' } }), r.lastErrorMessage + (r.status === 'failed' ? ' · stopped' : '')) : null));
      }),
      !rows.length ? h('div', { class: 'r-tr', style: 'display:block;color:var(--text-muted)' }, P.loading ? 'Loading…' : q ? 'Nobody loaded matches "' + P.q + '". Load more to search further.' : 'Nobody here yet.') : null);
    parts.push(table);
    parts.push(h('div', { class: 'r-row', style: { justifyContent: 'space-between' } },
      h('span', { class: 'r-meta' }, 'showing ' + n(rows.length) + ' of ' + n(P.total) + (q ? ' · search covers loaded rows' : '')),
      P.rows.length < P.total ? h('button', { class: 'r-textbtn', disabled: P.loading, onclick: () => loadPeople(false) }, P.loading ? 'loading…' : 'load more', ic('expand_more', 12)) : null));
    return frag(parts);
  }

  // ── Connect ──────────────────────────────────────────────────────────────
  function field({ key, labelText, opt, icon, ph, help, errHelp, state, type }) {
    const busy = connectBusy();
    return h('div', { class: 'r-field' },
      h('label', { class: 'r-flabel', for: 'f-' + key }, labelText, opt ? h('span', { class: 'opt' }, 'optional') : null),
      h('div', { class: 'r-input mono' + (busy ? ' dis' : '') + (state === 'err' ? ' err' : '') },
        ic(icon, 14, { color: 'var(--text-muted)' }),
        h('input', {
          id: 'f-' + key, class: 'r-in', 'data-key': 'f-' + key, type: type || 'text', autocomplete: 'off', spellcheck: 'false',
          placeholder: ph, value: S.form[key], disabled: busy,
          oninput: (e) => { S.form[key] = e.target.value; if (S.connect.error && S.connect.error.field === key) { S.connect.error.field = null; } render(); },
          onkeydown: (e) => { if (e.key === 'Enter') connect(); },
        }),
        busy && S.form[key] ? ic('lock', 13, { color: 'var(--text-dim)' }) : null),
      h('div', { class: 'r-help' + (state === 'err' && errHelp ? ' err' : '') }, state === 'err' && errHelp ? errHelp : help));
  }
  const path = (t) => h('span', { class: 'r-path' }, t);
  function whatOrbitDoes() {
    return h('div', { class: 'r-card pad r-col', style: { gap: '12px', background: 'var(--surface-hi)' } },
      h('div', { class: 'r-label' }, 'what orbit does with these'),
      [['visibility', 'Reads', 'sequences, results and people, every 60 s while this panel is open.'],
        ['verified_user', 'Changes only after you approve', 'activate, resume and enroll go through Orbit\'s approval popup.'],
        ['key', 'Stores them in the Vault', 'never in project files. Agents never see the key or the signing secret.']].map(([i, t, d]) =>
        h('div', { class: 'r-row', style: { gap: '10px', alignItems: 'flex-start' } }, ic(i, 16, { color: 'var(--amber)', style: { marginTop: '1px' } }),
          h('div', { style: 'font-size:12px;line-height:1.5;color:var(--text)' }, h('b', { style: 'color:var(--text-hi);font-weight:600' }, t), ' — ' + d))));
  }
  function connectTab() {
    if (S.conn === 'confirm' && S.pending) return confirmCard();
    const switching = S.switching && (connected() || S.connect.prev === 'connected');
    if (!switching && connected() && S.status && S.status.connected) return connectedView();
    if (!switching && connected() && S.failing) return frag(failingCallout(), connectedViewCredentialsOnly());
    const busy = S.conn === 'connecting';
    const err = S.connect.error;
    const ready = S.form.apiKey.trim() && S.form.workspaceId.trim();
    const stage = S.connect.stage;
    const steps = [['API key accepted', 0], ['Checking workspace ' + (S.form.workspaceId.trim() || ''), 1]];
    return frag(
      switching ? h('div', { class: 'r-row', style: { justifyContent: 'space-between', gap: '10px', alignItems: 'flex-start' } },
        h('div', { class: 'r-col', style: { gap: '4px' } }, h('div', { class: 'r-h' }, 'Switch workspace'), h('div', { class: 'r-sub' }, 'Three values from the workspace you want. You see which workspace it is before anything changes.')),
        h('button', { class: 'r-btn ghost sm', disabled: busy, onclick: stopSwitch }, 'Keep ' + workspaceName()))
        : h('div', { class: 'r-col', style: { gap: '4px' } }, h('div', { class: 'r-h' }, 'Connect your Reach workspace'), h('div', { class: 'r-sub' }, 'Three values from Reach. Takes about a minute.')),
      switching ? h('div', { class: 'r-callout info' }, ic('swap_horiz', 17),
        h('div', { style: { flex: '1' } }, h('div', { class: 't' }, 'Connected to ' + workspaceName() + ' now — paste a key for the workspace you want'),
          h('div', null, workspaceName() + ' stays connected until you confirm the new one. Its signing secret is removed when you switch.'))) : null,
      err ? h('div', { class: 'r-callout err' }, ic('key_off', 17),
        h('div', { style: { flex: '1' } }, h('div', { class: 't' }, err.title), h('div', null, err.text), err.detail ? h('div', { class: 'mono', style: 'font-size:11px;color:var(--red);margin-top:4px' }, err.detail) : null)) : null,
      h('div', { class: 'r-two' },
        h('div', { class: 'r-col', style: { gap: '18px' } },
          field({ key: 'apiKey', labelText: 'Orbit key', icon: 'key', ph: 'dk_…', type: 'password', state: err && err.field === 'apiKey' ? 'err' : null,
            help: frag('In Reach, open ', path('Settings → API → Connect Orbit'), ' and choose ', h('b', null, 'Create Orbit key'), '. It starts with ', h('span', { class: 'mono' }, 'dk_'), '. Owners and admins can create one on any Reach plan.'),
            errHelp: frag('Make a new Orbit key in ', path('Settings → API → Connect Orbit'), ' and paste it here.') }),
          field({ key: 'workspaceId', labelText: 'Workspace ID', icon: 'workspaces', ph: 'Workspace ID', state: err && err.field === 'workspaceId' ? 'err' : null,
            help: frag('In ', path('Settings → API'), ', on the "Connect your app\'s signups" card.'),
            errHelp: frag('Copy it from ', path('Settings → API → Connect your app\'s signups'), ' in the same workspace as the key.') }),
          field({ key: 'signingSecret', labelText: 'Signing secret', opt: true, icon: 'encrypted', ph: 'Signing secret', type: 'password',
            help: frag('On the same "Connect your app\'s signups" card. Only needed if your app sends signups to Reach — your app signs each signup with it. Orbit keeps it in the Vault and never hands it to agents.') }),
          busy ? h('div', { class: 'r-card pad r-col', style: { gap: '9px' } }, steps.map(([t, i]) => {
            const doneStep = stage > i; const now = stage === i;
            return h('div', { class: 'r-row', style: 'gap:9px;font-size:12.5px;color:' + (doneStep || now ? 'var(--text-hi)' : 'var(--text-muted)') },
              ic(doneStep ? 'check_circle' : now ? 'progress_activity' : 'radio_button_unchecked', 16, { fill: doneStep, spin: now, color: doneStep ? 'var(--green)' : now ? 'var(--amber)' : 'var(--text-dim)' }),
              i === 0 && now ? 'Checking API key' : t);
          })) : null,
          h('div', { class: 'r-row', style: { gap: '8px' } },
            busy ? h('button', { class: 'r-btn primary', disabled: true, style: { opacity: '.8' } }, ic('progress_activity', 15, { spin: true }), 'Checking…')
              : h('button', { class: 'r-btn primary', disabled: !ready, onclick: connect }, ic('link', 15), err ? 'Try again' : 'Connect'),
            busy ? h('button', { class: 'r-btn ghost', onclick: cancelConnect }, 'Cancel') : null,
            !busy && !ready ? h('span', { class: 'r-meta', style: { color: 'var(--text-dim)' } }, 'paste an API key and workspace ID to continue') : null)),
        whatOrbitDoes()));
  }
  function credentialsCard() {
    const st = S.status || {};
    const rows = [
      ['key', 'API key', 'API_KEY', st.apiKeyHint || 'saved'],
      ['workspaces', 'Workspace ID', 'WORKSPACE_ID', st.workspaceId || 'not saved'],
      ['encrypted', 'Signing secret', 'SIGNING_SECRET', st.signingSecretHint || 'not saved'],
    ];
    return h('div', { class: 'r-card' }, rows.map(([icon, l, key, v], k) => {
      const editing = S.replace === key;
      return h('div', { class: 'r-col', style: { gap: '6px', padding: '9px 12px', borderTop: k ? '1px solid var(--border)' : '0' } },
        h('div', { class: 'r-row', style: { gap: '9px' } },
          ic(icon, 14, { color: 'var(--text-muted)' }),
          h('span', { style: 'font-size:12px;color:var(--text);flex:1' }, l),
          h('span', { class: 'mono', style: 'font-size:11px;color:' + (/not saved/.test(v) ? 'var(--text-dim)' : 'var(--text-hi)') }, v),
          key === 'API_KEY'
            ? h('button', { class: 'r-textbtn', title: 'A new key can belong to another workspace, so you confirm which one first', onclick: () => startSwitch() }, 'replace')
            : h('button', { class: 'r-textbtn', onclick: () => { S.replace = editing ? null : key; S.replaceValue = ''; S.replaceError = null; render(); } }, editing ? 'cancel' : /not saved/.test(v) ? 'add' : 'replace')),
        editing ? h('div', { class: 'r-row', style: { gap: '6px' } },
          h('div', { class: 'r-input mono', style: { flex: '1', minHeight: '30px' } },
            h('input', { class: 'r-in', 'data-key': 'replace-' + key, type: key === 'WORKSPACE_ID' ? 'text' : 'password', autocomplete: 'off', placeholder: key === 'API_KEY' ? 'dk_…' : l, value: S.replaceValue, oninput: (e) => { S.replaceValue = e.target.value; }, onkeydown: (e) => { if (e.key === 'Enter') saveReplacement(); } })),
          h('button', { class: 'r-btn primary sm', onclick: saveReplacement }, 'Save')) : null,
        editing && S.replaceError ? h('div', { class: 'r-help err' }, S.replaceError) : null);
    }));
  }
  function connectedViewCredentialsOnly() {
    return h('div', { class: 'r-col', style: { gap: '10px' } }, label('credentials · in vault'), credentialsCard(), disconnectRow());
  }
  function disconnectRow() {
    return h('div', { class: 'r-row', style: { justifyContent: 'flex-end', gap: '8px' } },
      S.confirmDisconnect ? frag(h('span', { class: 'r-help' }, 'Remove the key, workspace ID and secret from the Vault?'),
        h('button', { class: 'r-btn ghost sm', onclick: () => { S.confirmDisconnect = false; render(); } }, 'Cancel'),
        h('button', { class: 'r-btn danger sm', onclick: disconnect }, 'Disconnect'))
        : frag(
          h('button', { class: 'r-btn secondary sm', onclick: () => startSwitch() }, ic('swap_horiz', 14), 'Switch workspace…'),
          h('button', { class: 'r-btn danger sm', onclick: () => { S.confirmDisconnect = true; render(); } }, 'Disconnect')));
  }
  // #8118 — confirm-workspace card, shown after the key checks out and before anything is saved.
  function confirmCard() {
    const p = S.pending; const sum = p.summary || {};
    const count = typeof sum.contactCount === 'number' ? sum.contactCount : null;
    const sender = (p.senders || []).find((x) => x.isDefault) || (p.senders || [])[0] || null;
    const senderLine = sender ? (sender.name ? sender.name + ' <' + sender.address + '>' : sender.address) : null;
    const switching = p.prev === 'connected';
    const reachLink = (p.baseUrl || base()) + '/sequences';
    const row = (k, v) => h('div', { class: 'r-sumrow' }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v));
    return frag(
      h('div', { class: 'r-col', style: { gap: '4px' } },
        h('div', { class: 'r-h' }, 'Is this the right workspace?'),
        h('div', { class: 'r-sub' }, 'Reach accepted the key. Nothing is saved until you choose.')),
      h('div', { class: 'r-card pad r-col', style: { gap: '14px', borderColor: 'var(--brand-line)' } },
        h('div', { class: 'r-row', style: { gap: '10px' } },
          h('span', { style: 'width:30px;height:30px;border-radius:8px;background:var(--brand-dim);color:var(--brand-ink);display:grid;place-items:center;flex-shrink:0' }, ic('workspaces', 17)),
          h('div', { class: 'r-col', style: { gap: '0', minWidth: '0' } },
            h('span', { style: 'font-size:14px;font-weight:600;color:var(--text-hi);overflow:hidden;text-overflow:ellipsis' }, sum.name || 'Unnamed workspace'),
            h('span', { class: 'r-meta' }, 'key ' + (p.apiKeyHint || ''))),
          switching ? h('span', { class: 'r-meta', style: { marginLeft: 'auto', whiteSpace: 'nowrap' } }, 'replaces ' + workspaceName()) : null),
        h('div', { style: { padding: '0 2px' } },
          row('Workspace ID', h('span', { class: 'mono', style: { fontSize: '12px', wordBreak: 'break-all' } }, sum.id || S.form.workspaceId.trim() || '—')),
          row('Contacts', count === null ? '—' : n(count)),
          senderLine ? row('Sends as', senderLine) : null),
        count > 0
          ? h('div', { class: 'r-callout warn' }, ic('group', 17),
            h('div', { class: 'r-col', style: { gap: '6px', flex: '1' } },
              h('div', null, h('span', { class: 't' }, 'This workspace already has ' + plural(count, 'contact') + '.'), ' Signups from your app will be added to them, and sequences you turn on send from this workspace.'),
              h('div', null, 'Want a separate list? Create a new workspace in Reach, make an API key there, and use that key instead. ',
                h('button', { class: 'r-linkbtn', onclick: () => openExternal(reachLink) }, 'Open Reach'), ic('open_in_new', 12, { color: 'var(--amber)', style: { verticalAlign: '-2px', marginLeft: '3px' } }))))
          : count === 0 ? h('div', { class: 'r-callout ok' }, ic('check_circle', 17, { fill: true }),
            h('div', { style: { flex: '1' } }, h('span', { class: 't' }, 'This workspace has no contacts yet.'), ' Signups from your app will be its first, and sequences you turn on send from this workspace.'))
            : h('div', { class: 'r-callout info' }, ic('info', 17),
              h('div', { style: { flex: '1' } }, 'Reach didn\'t say how many contacts this workspace has. Signups from your app will be added to it, and sequences you turn on send from this workspace.')),
        p.error ? h('div', { class: 'r-help err' }, 'Orbit couldn\'t save these: ' + p.error) : null,
        h('div', { class: 'r-row', style: { gap: '8px', flexWrap: 'wrap' } },
          h('button', { class: 'r-btn brand', disabled: p.saving, onclick: confirmWorkspace }, p.saving ? frag(ic('progress_activity', 15, { spin: true }), 'Saving…') : frag(ic('check', 15), 'Use this workspace')),
          h('button', { class: 'r-btn secondary', disabled: p.saving, onclick: useDifferentKey }, 'Use a different key'),
          h('span', { class: 'r-meta', style: { color: 'var(--text-dim)' } }, switching ? workspaceName() + ' stays connected until you choose' : 'nothing sends from here'))));
  }
  function connectedView() {
    const sum = summary();
    const campaigns = sum.recentCampaigns || [];
    return frag(
      h('div', { class: 'r-callout ok', style: { alignItems: 'center' } },
        h('span', { class: 'r-dot glow', style: 'color:var(--green);width:8px;height:8px;margin:0 2px' }),
        h('div', { style: { flex: '1' } }, h('div', { class: 't' }, 'Connected to ' + workspaceName()),
          h('div', { class: 'mono', style: 'font-size:11px;color:var(--text-muted)' }, [workspaceId(), plural(sum.contactCount, 'contact'), 'sends as ' + senderText()].filter(Boolean).join(' · '))),
        h('button', { class: 'r-textbtn', style: { color: 'var(--green)' }, onclick: () => refresh() }, ic('sync', 12, { spin: S.refreshing }), 'recheck')),
      signupCard(),
      h('div', { class: 'r-two' },
        h('div', { class: 'r-col', style: { gap: '10px' } },
          label('recent campaigns · ' + campaigns.length),
          h('div', { class: 'r-card' }, campaigns.length ? campaigns.map((c, i) => h('div', { class: 'r-row', style: 'gap:10px;padding:10px 14px;font-size:12.5px;border-top:' + (i ? '1px solid var(--border)' : '0') },
            ic('campaign', 15, { color: 'var(--text-muted)' }),
            h('span', { style: 'flex:1;color:var(--text-hi);font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, c.name || c.subject || 'Untitled'),
            h('span', { class: 'r-meta' }, c.sentAt ? day(c.sentAt) : c.status),
            h('span', { class: 'r-meta r-hide-n' }, c.recipientCount ? n(c.recipientCount) + ' sent' : ''),
            h('span', { class: 'r-meta', style: 'width:50px;text-align:right' }, c.recipientCount ? pct(c.uniqueOpenCount || 0, c.recipientCount) : '—')))
            : h('div', { class: 'r-help', style: { padding: '12px 14px' } }, 'No campaigns yet. One-off campaigns are written and sent in Reach.'))),
        h('div', { class: 'r-col', style: { gap: '10px' } }, label('credentials · in vault'), credentialsCard(), disconnectRow())));
  }

  // ════════════════════════════════════════════════════════════════════════
  // OVERLAYS — help, confirm sheets, toast
  // ════════════════════════════════════════════════════════════════════════
  function renderOverlay() {
    return frag(
      S.help.open ? helpModal() : null,
      S.sheet ? sheet() : null,
      S.toast ? toast() : null);
  }
  function toast() {
    const t = S.toast;
    return h('div', { class: 'r-toast', role: 'status' }, h('div', { class: 'r-card' },
      ic(t.icon || 'check_circle', 18, { fill: true, color: t.icon === 'check_circle' ? 'var(--green)' : 'var(--brand)' }),
      h('div', { style: 'flex:1;font-size:12.5px;color:var(--text-hi)' }, t.title, h('div', { class: 'r-meta' }, t.meta)),
      t.undo ? h('button', { class: 'r-textbtn', style: { color: 'var(--amber)' }, onclick: () => { const s = S.sequences.find((q) => q.id === t.undo.id) || t.undo; S.toast = null; pause(s); } }, 'undo · pause') : null));
  }

  // ── confirm sheets ───────────────────────────────────────────────────────
  function sheetSummary(sh) {
    const d = sh.detail; const s = sh.seq;
    const rows = [];
    rows.push(['Sequence', frag(s.name, ' ', h('span', { class: 'r-meta' }, '· ' + s.id + ' · ' + plural(s.stepCount, 'step')))]);
    if (d) {
      const steps = d.steps || [];
      const emails = steps.filter((x) => x.kind === 'email');
      const days = steps.reduce((a, x) => a + (x.kind === 'wait' || (x.kind === 'branch' && x.waitValue) ? waitDays(x.waitValue, x.waitUnit) : 0), 0);
      const span = days >= 1 ? 'over about ' + Math.ceil(days) + ' day' + (Math.ceil(days) === 1 ? '' : 's') : days > 0 ? 'within a day' : 'all at once';
      const branch = steps.find((x) => x.kind === 'branch');
      if (sh.kind !== 'enroll') rows.push(['Emails', emails.length + ' email' + (emails.length === 1 ? '' : 's') + ' ' + span + '.' + (branch ? ' People take one of two paths at step ' + (branch.index + 1) + ', so not everyone gets every email.' : '')]);
      const firstEmail = emails[0];
      const before = firstEmail ? steps.slice(0, firstEmail.index).reduce((a, x) => a + (x.kind === 'wait' ? waitDays(x.waitValue, x.waitUnit) : 0), 0) : 0;
      const firstWait = firstEmail ? steps.slice(0, firstEmail.index).filter((x) => x.kind === 'wait') : [];
      const delay = firstWait.length ? 'About ' + firstWait.map((x) => waitText(x.waitValue, x.waitUnit)).join(' + ') : 'Right away';
      if (sh.kind === 'activate') {
        if (s.triggerType === 'tag_added') {
          const tag = s.triggerTagName;
          const tagRow = S.tags && S.tags.tags ? S.tags.tags.find((t) => t.name === tag) : null;
          rows.push(['Who it emails', frag('Everyone newly tagged ', tagChip(tag || '?'), ' from now on.',
            h('div', { style: 'color:var(--text-muted);font-size:12px;margin-top:3px' }, tagRow ? 'People who already have the tag (' + n(tagRow.contactCount) + ') are not included.' : 'People who already have the tag are not included.'))]);
          if (firstEmail) rows.push(['First email', delay + (before ? ' after someone is tagged' : ' when someone is tagged') + (S.signup && S.signup.countLast24h ? ' — about ' + plural(S.signup.countLast24h, 'signup') + ' a day lately.' : '.')]);
        } else {
          rows.push(['Who it emails', 'Only people you enroll by hand. Each enrollment asks for your approval too.']);
          if (firstEmail) rows.push(['First email', delay + ' after you enroll someone.']);
        }
      }
      if (sh.kind === 'resume') {
        rows.push(['Held people', plural(s.activeEnrollmentCount || 0, 'person', 'people') + ((s.activeEnrollmentCount || 0) === 1 ? ' continues' : ' continue') + ' from where they paused.']);
        rows.push(['Due right away', 'Emails that came due during the pause go out soon after you resume.']);
        if (s.triggerType === 'tag_added') rows.push(['Then', frag('Everyone newly tagged ', tagChip(s.triggerTagName || '?'), ' enters as before.')]);
      }
      if (sh.kind === 'enroll' && sh.contact) {
        rows.push(['Person', frag(h('b', null, [sh.contact.firstName, sh.contact.lastName].filter(Boolean).join(' ') || sh.contact.email), ' ', h('span', { class: 'r-meta' }, sh.contact.email || ''))]);
        if (firstEmail) rows.push(['Starts at', 'Step 1 · ' + (firstEmail.subject || 'first email') + ' — ' + (firstWait.length ? 'after ' + firstWait.map((x) => waitText(x.waitValue, x.waitUnit)).join(' + ') : 'sends within a few minutes') + '.']);
      }
      const fromStep = firstEmail && firstEmail.fromEmail ? (firstEmail.fromName ? firstEmail.fromName + ' <' + firstEmail.fromEmail + '>' : firstEmail.fromEmail) : senderText();
      rows.push(['Sent as', h('span', { class: 'mono', style: { fontSize: '12px' } }, fromStep)]);
    }
    return rows;
  }
  function sheet() {
    const sh = S.sheet; const s = sh.seq;
    const kick = { activate: 'before you activate', resume: 'before you resume', enroll: 'before you enroll' }[sh.kind];
    const title = { activate: 'Activate "' + s.name + '"?', resume: 'Resume "' + s.name + '"?', enroll: 'Enroll someone in "' + s.name + '"' }[sh.kind];
    const overlap = sh.kind === 'activate' && s.triggerType === 'tag_added' ? S.sequences.filter((q) => q.id !== s.id && q.status === 'active' && q.triggerTagName === s.triggerTagName) : [];
    const waiting = sh.phase === 'waiting';
    const enrollReady = sh.kind !== 'enroll' || !!sh.contact;
    const close = () => { if (!waiting) { S.sheet = null; render(); } };
    return frag(
      h('div', { class: 'r-scrim', onclick: close }),
      h('div', { class: 'r-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, style: 'left:50%;top:150px;transform:translateX(-50%);width:min(540px, calc(100% - 24px));max-height:calc(100% - 170px);display:flex;flex-direction:column' },
        h('div', { style: { padding: '18px 20px 6px' } },
          h('div', { class: 'r-row', style: { gap: '8px', marginBottom: '6px' } }, ic(sh.kind === 'enroll' ? 'person_add' : 'play_circle', 18, { color: 'var(--amber)' }), h('span', { class: 'r-label', style: { letterSpacing: '1px' } }, kick)),
          h('div', { class: 'r-h', style: { fontSize: '17px' } }, title)),
        h('div', { style: 'padding:4px 20px 6px;overflow:auto;min-height:0' },
          sh.kind === 'enroll' ? enrollPicker(sh) : null,
          sh.phase === 'loading' ? h('div', { class: 'r-row r-help', style: { gap: '8px', padding: '12px 0' } }, ic('progress_activity', 16, { spin: true }), 'Reading the sequence from Reach…')
            : sheetSummary(sh).map(([k, v]) => h('div', { class: 'r-sumrow' }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v))),
          sh.loadError ? h('div', { class: 'r-help err', style: { padding: '6px 0' } }, 'Couldn\'t read every detail from Reach (' + sh.loadError + '). Orbit\'s popup still shows exactly what will happen.') : null),
        overlap.length || sh.error ? h('div', { style: 'padding:6px 20px 14px;display:flex;flex-direction:column;gap:8px' },
          overlap.length ? h('div', { class: 'r-callout warn' }, ic('warning', 16), h('div', null, h('span', { class: 't' }, 'Overlaps with "' + overlap.map((o) => o.name).join('", "') + '".'), ' ' + (overlap.length > 1 ? 'They\'re' : 'It\'s') + ' active on the same tag, so new signups would get both. Pause ' + (overlap.length > 1 ? 'them' : 'it') + ' first if this one replaces ' + (overlap.length > 1 ? 'them' : 'it') + '.')) : null,
          sh.error ? h('div', { class: 'r-callout ' + sh.error.tone }, ic(sh.error.tone === 'err' ? 'error' : sh.error.tone === 'warn' ? 'warning' : 'info', 16), h('div', null, h('span', { class: 't' }, sh.error.title), ' ' + sh.error.text)) : null) : null,
        h('div', { class: 'r-row', style: 'gap:8px;padding:12px 20px;border-top:1px solid var(--border);background:var(--surface-hi);border-radius:0 0 14px 14px;flex-wrap:wrap' },
          waiting
            ? h('span', { class: 'r-row r-help', style: 'flex:1;gap:8px;font-size:12px;color:var(--text-hi)' }, ic('progress_activity', 16, { spin: true, color: 'var(--amber)' }), 'Approve in Orbit\'s popup…')
            : h('span', { class: 'r-help', style: 'flex:1;font-size:11.5px;min-width:180px' }, 'Next, Orbit asks you to approve. Nothing sends until you do.'),
          h('button', { class: 'r-btn ghost', disabled: waiting, onclick: close }, 'Cancel'),
          h('button', { class: 'r-btn primary', disabled: waiting || sh.phase === 'loading' || !enrollReady, onclick: submitSheet }, waiting ? 'Waiting for approval' : 'Continue to approval', waiting ? null : ic('arrow_forward', 15)))));
  }
  function enrollPicker(sh) {
    return h('div', { class: 'r-col', style: { gap: '8px', padding: '6px 0 10px' } },
      h('label', { class: 'r-input' }, ic('search', 15, { color: 'var(--text-dim)' }),
        h('input', { class: 'r-in', 'data-key': 'enroll-q', placeholder: 'Find a contact by name or email', value: sh.query, disabled: sh.phase === 'waiting', oninput: (e) => enrollSearch(e.target.value) }),
        sh.searching ? ic('progress_activity', 14, { spin: true, color: 'var(--text-dim)' }) : null),
      sh.results.length && !sh.contact ? h('div', { class: 'r-card', style: { padding: '4px' } }, sh.results.map((c) => h('button', { class: 'r-menu-i', onclick: () => { sh.contact = c; render(); } },
        ic('person', 16), h('div', null, h('b', null, [c.firstName, c.lastName].filter(Boolean).join(' ') || c.email), h('span', { class: 'd' }, c.email || ''))))) : null,
      sh.query.trim().length >= 2 && !sh.searching && !sh.results.length && !sh.contact ? h('div', { class: 'r-help' }, 'No contacts match. People must already be in Reach to enroll them.') : null);
  }

  // ── help & guide ─────────────────────────────────────────────────────────
  const HELP_NAV = [
    ['For you', [['school', 'How Reach works', 'how'], ['rocket_launch', 'First-time setup', 'setup'], ['account_tree', 'Sequences, waits & branches', 'seq'], ['bar_chart', 'Reading your results', 'res'], ['verified_user', 'What needs your approval', 'safe'], ['build', 'Troubleshooting', 'fix']]],
    ['For your AI agent', [['smart_toy', 'Agent brief', 'agent'], ['code', 'Signup code examples', 'code']]],
  ];
  const HELP_FLAT = HELP_NAV.flatMap(([, items]) => items);
  function openHelp(section) {
    S.menu = null;
    S.help.open = true;
    if (section) S.help.section = section;
    if (S.help.section === 'code') loadSnippet();
    render();
  }
  async function loadSnippet() {
    if (!connected() || S.help.snippet) return;
    try {
      const r = await callTool('reach_wire_signup', { tag: triggerTag(), source: signupSource(), language: 'node' });
      S.help.snippet = r && r.code ? r.code : null;
      render();
    } catch { /* the static example stays */ }
  }
  function agentBrief() {
    const tag = triggerTag();
    const sender = defaultSender();
    return [
      ['c', '# Reach plugin — agent brief (' + (connected() ? workspaceName() : 'your workspace') + ')'],
      ['', 'Workspace ID: ' + (workspaceId() || '<Workspace ID>') + (sender ? ' · sender: ' + sender.address : '')],
      ['', 'App env vars: REACH_ORG_ID, REACH_WEBHOOK_SECRET, REACH_INGEST_URL'],
      ['', 'Orbit tools: reach_* (listed once Reach is connected in Orbit)'],
      ['', ''],
      ['c', '## What you MAY do'],
      ['', '- Wire the app\'s signup flow with reach_wire_signup, tag ' + tag],
      ['', '- Create or edit sequences in DRAFT status only'],
      ['', '  (reach_draft_sequence, reach_update_draft_sequence)'],
      ['', '- Read sequences, step results, enrollments, signup activity'],
      ['', ''],
      ['c', '## What you must NOT do'],
      ['', '- Activate, resume, or enroll on your own — these send real email.'],
      ['', '  Ask the user; Orbit shows them an approval popup.'],
      ['', '- Send email from the app itself'],
      ['', '- Put REACH_WEBHOOK_SECRET or any key in source files, logs or prompts'],
      ['', ''],
      ['c', '## Contact on signup'],
      ['k', 'POST ' + base() + '/api/contacts/ingest   (= REACH_INGEST_URL)'],
      ['', '  { orgId: REACH_ORG_ID, email, firstName, tags: ["' + tag + '"], source: "' + signupSource() + '" }'],
      ['', '  header X-DanceOS-Signature: hex HMAC-SHA256 of the exact body, keyed with REACH_WEBHOOK_SECRET'],
      ['', '  Call after the user row is committed. Don\'t block signup on failure.'],
      ['', ''],
      ['c', '## Sequence draft shape'],
      ['', 'steps: email {subject, bodyHtml} | wait {waitValue, waitUnit: min|hour|day|week}'],
      ['', '       | branch {branchCondition: opened|clicked|tag_added, yesStep, noStep}'],
      ['', 'Personalize with {{first_name}}. Keep subjects under 60 chars. One call to action per email.'],
    ];
  }
  const briefText = () => agentBrief().map(([, l]) => l).join('\n');

  // ── Save the brief into a project (#8050) ────────────────────────────────
  // Orbit writes it to <project>/context/reach.md through a host capability
  // limited to that one file. Orbit embeds context/*.md in the project's
  // generated CLAUDE.md / AGENTS.md, so agents in that project get the brief
  // without anyone pasting it ("auto-attach"). Large projects share a context
  // budget, so there the agent gets a pointer to open the file instead.
  const briefFileText = () => briefText() + '\n\n_Saved from the Reach panel in Orbit. Secrets are never written here; the app reads them from its deploy environment._\n';
  async function openBriefSave() {
    S.brief = { open: true, project: store('brief.project') || null, phase: 'pick', existing: null, error: null, saved: null };
    render();
    await loadProjects(true);
    if (S.brief.project && !S.projects.some((p) => p.slug === S.brief.project)) S.brief.project = null;
    if (!S.brief.project && S.projects.length === 1) S.brief.project = S.projects[0].slug;
    render();
  }
  async function saveBrief(overwrite) {
    const b = S.brief; if (!b.project) return;
    b.error = null;
    try {
      if (!overwrite) {
        b.phase = 'checking'; render();
        const cur = await callTool('reach_read_brief', { project: b.project });
        if (cur && cur.exists) {
          if ((cur.content || '').trim() === briefFileText().trim()) { b.phase = 'saved'; b.saved = { path: cur.path, project: b.project, same: true }; markBrief(b.project); render(); return; }
          b.phase = 'confirm'; b.existing = cur; render(); return;
        }
      }
      b.phase = 'saving'; render();
      const r = await callTool('reach_save_brief', { project: b.project, content: briefFileText(), overwrite: overwrite === true });
      b.phase = 'saved'; b.saved = { path: r.path, project: b.project, overwritten: !!r.overwritten };
      store('brief.project', b.project);
      markBrief(b.project);
    } catch (err) { b.phase = 'pick'; b.error = err.message; }
    render();
  }
  function markBrief(slug) { const p = (S.projects || []).find((x) => x.slug === slug); if (p) p.hasBrief = true; }
  function briefAttachPill() {
    const withBrief = (S.projects || []).filter((p) => p.hasBrief);
    if (!withBrief.length) return null;
    return h('span', { class: 'r-pill active', title: 'Orbit adds context/reach.md to these projects\' agent rules (CLAUDE.md / AGENTS.md): ' + withBrief.map((p) => p.slug).join(', ') }, 'auto-attach on · ' + (withBrief.length === 1 ? withBrief[0].name : withBrief.length + ' projects'));
  }
  function lineDiff(oldText, newText) {
    const a = String(oldText || '').split(/\r?\n/); const b = String(newText || '').split(/\r?\n/);
    const inA = new Set(a); const inB = new Set(b);
    const out = [];
    for (const l of a) if (!inB.has(l)) out.push(['del', l]);
    for (const l of b) if (!inA.has(l)) out.push(['add', l]);
    return out;
  }
  function briefSaveCard() {
    const b = S.brief;
    if (!b || !b.open) return null;
    const close = h('button', { class: 'r-btn ghost sm', onclick: () => { S.brief = { open: false }; render(); } }, b.phase === 'saved' ? 'Done' : 'Cancel');
    if (b.phase === 'saved') {
      return h('div', { class: 'r-callout ok' }, ic('check_circle', 16, { fill: true }),
        h('div', { style: { flex: '1' } }, h('span', { class: 't' }, b.saved.same ? 'Already up to date.' : (b.saved.overwritten ? 'Updated ' : 'Saved ') + b.saved.path + ' in ' + b.saved.project + '.'),
          ' Orbit adds it to that project\'s agent rules the next time it writes them, so agents there get the brief without you pasting it. Commit the file with your project if you want it in git.'),
        close);
    }
    if (b.phase === 'confirm') {
      const diff = lineDiff(b.existing.content, briefFileText());
      return h('div', { class: 'r-card pad r-col', style: { gap: '10px' } },
        h('div', { class: 'r-row', style: { gap: '8px' } }, ic('difference', 16, { color: 'var(--yellow-ink)' }), h('b', { style: 'font-size:12.5px;font-weight:600;color:var(--text-hi)' }, b.existing.path + ' already exists in ' + b.project)),
        diff.length ? h('pre', { style: 'max-height:200px;overflow:auto;margin:0' }, diff.slice(0, 60).map(([k, l]) => h('div', { style: 'color:' + (k === 'del' ? '#E8A0A0' : '#A8D8B0') }, (k === 'del' ? '- ' : '+ ') + (l || ' ')))) : h('div', { class: 'r-help' }, 'Only whitespace differs.'),
        h('div', { class: 'r-row', style: { gap: '6px' } },
          h('button', { class: 'r-btn primary sm', onclick: () => saveBrief(true) }, 'Replace the file'),
          close));
    }
    const busy = b.phase === 'checking' || b.phase === 'saving';
    return h('div', { class: 'r-card pad r-col', style: { gap: '10px' } },
      h('div', { class: 'r-row', style: { gap: '8px' } }, ic('save', 16, { color: 'var(--brand)' }), h('b', { style: 'font-size:12.5px;font-weight:600;color:var(--text-hi)' }, 'Save the brief as context/reach.md in which project?')),
      S.projects === null ? h('div', { class: 'r-row r-help', style: { gap: '6px' } }, ic('progress_activity', 14, { spin: true }), 'Loading your Orbit projects…')
        : S.projects.length ? h('select', { class: 'r-pick-sel', 'aria-label': 'Project', disabled: busy, onchange: (e) => { b.project = e.target.value; render(); } },
          h('option', { value: '' }, 'Choose a project'),
          S.projects.map((p) => { const o = h('option', { value: p.slug }, p.name + (p.hasBrief ? ' · has reach.md' : '')); if (p.slug === b.project) o.selected = true; return o; }))
          : h('div', { class: 'r-help' }, 'Orbit has no projects registered.'),
      b.error ? h('div', { class: 'r-help err' }, b.error) : null,
      h('div', { class: 'r-row', style: { gap: '6px', flexWrap: 'wrap' } },
        h('button', { class: 'r-btn brand sm', disabled: !b.project || busy, onclick: () => saveBrief(false) }, busy ? frag(ic('progress_activity', 14, { spin: true }), 'Saving…') : 'Save'),
        close,
        h('span', { class: 'r-meta', style: { color: 'var(--text-dim)' } }, 'writes only context/reach.md · asks before replacing it')));
  }
  const EXAMPLE_PROMPTS = [
    'Wire our signup flow to Reach using the Reach agent brief.',
    'Draft a 3-email welcome sequence for new users. Read our README and onboarding screens first.',
    'Look at the Reach results for our onboarding sequence and suggest a better subject for the email with the lowest open rate.',
  ];
  function doc(section) {
    const p = (...k) => h('p', null, ...k);
    const h3 = (t) => h('h3', null, t);
    const kicker = (t) => h('div', { class: 'r-meta' }, t);
    const code = (t) => h('code', null, t);
    const table = (rows) => h('div', { class: 'r-card', style: { padding: '2px 14px' } }, rows.map(([k, v]) => h('div', { class: 'r-sumrow', style: { gridTemplateColumns: '110px minmax(0,1fr)' } }, h('span', { class: 'k' }, k), h('span', { class: 'v', style: { fontSize: '12.5px' } }, v))));
    const next = (id) => {
      const i = HELP_FLAT.findIndex((x) => x[2] === id); const nx = HELP_FLAT[i + 1];
      return nx ? h('div', { class: 'r-row', style: 'gap:8px;padding-top:6px;border-top:1px solid var(--border);margin-top:4px' },
        h('span', { class: 'r-meta', style: { flex: '1' } }, 'next: ' + nx[1]),
        h('button', { class: 'r-btn secondary sm', onclick: () => { S.help.section = nx[2]; if (nx[2] === 'code') loadSnippet(); render(); const d = document.querySelector('.r-doc'); if (d) d.scrollTop = 0; } }, 'Next', ic('arrow_forward', 14))) : null;
    };
    const tag = tagChip(triggerTag());
    switch (section) {
      case 'setup': return frag(kicker('FOR YOU · 2 MIN READ'), h('h2', null, 'First-time setup'),
        p('Setup is four steps. The Get started tab walks you through them and remembers where you stopped.'),
        h('ol', null,
          h('li', null, h('b', null, 'Connect.'), ' In Reach, open ', path('Settings → API'), '. Under "Connect Orbit", choose Create Orbit key, and copy the Workspace ID and signing secret from "Connect your app\'s signups". Paste them in Connect.'),
          h('li', null, h('b', null, 'Send your signups.'), ' Copy the prompt from Get started into an Orbit prompt. The agent adds a small, signed call to your signup code. Then sign up once yourself; the panel turns green when Reach gets it.'),
          h('li', null, h('b', null, 'Make a sequence.'), ' Pick a starter and have an agent write it, or write it in Reach. It\'s a draft until you turn it on.'),
          h('li', null, h('b', null, 'Turn it on.'), ' Activate shows who it will email, then Orbit asks you to approve.')),
        h('div', { class: 'r-callout info' }, ic('lightbulb', 16), h('div', null, h('span', { class: 't' }, 'Your app needs three settings.'), ' ', code('REACH_ORG_ID'), ', ', code('REACH_WEBHOOK_SECRET'), ' and ', code('REACH_INGEST_URL'), ' go in your deploy environment, never in code.')),
        next('setup'));
      case 'seq': return frag(kicker('FOR YOU · 2 MIN READ'), h('h2', null, 'Sequences, waits & branches'),
        p('A sequence is a list of steps that runs top to bottom for each person, at their own pace.'),
        table([['Email', 'Sends one email. Use {{first_name}} to greet people by name.'], ['Wait', 'Pauses that person, like "wait 2 days", before the next step.'], ['Branch', 'Asks a yes/no question — did they open or click an earlier email, or do they have a tag — and sends them down one of two paths.']]),
        h3('How people get in'),
        p('Most sequences start when someone gets a tag, like ', tag, '. Your app adds the tag at signup. A manual sequence only starts when you enroll someone by hand.'),
        h3('Changing a live sequence'),
        p('Pause it first. Pausing never sends anything; people hold where they are until you resume.'),
        next('seq'));
      case 'res': return frag(kicker('FOR YOU · 2 MIN READ'), h('h2', null, 'Reading your results'),
        p('Results shows one sequence at a time. The four numbers at the top count people: still going, finished, left early, and stopped by a delivery error.'),
        table([['Sent', 'Emails that actually went out at that step.'], ['Opened', 'Unique people who opened it. Some mail apps hide opens, so treat this as a floor.'], ['Clicked', 'Unique people who clicked a link in it.'], ['Bars', 'Measured against everyone who entered, so the funnel narrows step by step.'], ['%', 'Measured against people sent that email.']]),
        p('Pick 7 days or 30 days to see only recent people and sends. All time counts everything.'),
        next('res'));
      case 'safe': return frag(kicker('FOR YOU · 1 MIN READ'), h('h2', null, 'What needs your approval'),
        p('Anything that can start real email asks you first, in Orbit\'s own approval popup. Agents can\'t skip it, and neither can this panel.'),
        table([['Activate', 'Turns a draft on. It emails people who get its tag from now on.'], ['Resume', 'Turns a paused sequence back on. Held people continue.'], ['Enroll', 'Adds one person to a manual sequence by hand.']]),
        h3('What doesn\'t need approval'),
        p('Reading anything, writing and editing drafts, copying a sequence, and pausing. None of those send email.'),
        h('div', { class: 'r-callout warn' }, ic('shield', 16), h('div', null, h('span', { class: 't' }, 'If you deny, nothing happens.'), ' The sequence stays as it was and nobody is emailed.')),
        next('safe'));
      case 'fix': return frag(kicker('FOR YOU · TROUBLESHOOTING'), h('h2', null, 'Troubleshooting'),
        h3('"Reach rejected this API key"'),
        p('The key was revoked or copied with a missing character. Make a new Orbit key in ', path('Settings → API → Connect Orbit'), ' and paste it in Connect. Orbit keys work on every Reach plan.'),
        h3('"Sequences aren\'t included in your plan"'),
        p('The Reach workspace\'s 14-day trial ended without a subscription, so Reach paused its sequences. You can still see results here. To build, start or resume sequences, upgrade the workspace to Studio or Pro in Reach\'s billing settings.'),
        h3('"That Workspace ID belongs to a different workspace"'),
        p('The key and the Workspace ID come from different Reach workspaces. Copy both from the same one.'),
        h3('No signups arriving'),
        p('Check that your deployed app has ', code('REACH_ORG_ID'), ' and ', code('REACH_WEBHOOK_SECRET'), ' set. A 401 from Reach means the signature or workspace is wrong; a 403 means the plan\'s contact limit is reached.'),
        h3('"Reach isn\'t responding"'),
        p('Orbit keeps showing what it had and retries every 30 seconds. Actions are off until Reach answers. Retry now tries straight away.'),
        h3('Agents can\'t see the Reach tools'),
        p('They appear once an Orbit key is saved, from the agent\'s next tool list.'),
        next('fix'));
      case 'agent': if (S.projects === null && !S.projectsLoading && connected()) { S.projectsLoading = true; loadProjects().then(() => { S.projectsLoading = false; render(); }); }
        return frag(kicker('FOR YOUR AI AGENT'), h('h2', null, 'Agent brief'),
        p('Everything an agent needs to work on Reach for this project, filled in with your workspace. Copy it into any prompt, or save it as REACH.md in your project.'),
        h('div', { class: 'r-row', style: { gap: '8px', flexWrap: 'wrap' } },
          h('button', { class: 'r-btn brand sm', onclick: () => copy(briefText(), 'brief') }, S.copied === 'brief' ? frag(ic('check', 14), 'Copied') : frag(ic('content_copy', 13), 'Copy brief')),
          h('button', { class: 'r-btn secondary sm', onclick: () => openBriefSave() }, ic('save', 13), 'Save as REACH.md in project'),
          briefAttachPill(),
          h('span', { class: 'r-meta' }, 'it never contains the signing secret or API key')),
        briefSaveCard(),
        h('pre', null, agentBrief().map(([k, l]) => h('div', { class: k }, l || ' '))),
        h('div', { class: 'r-callout warn' }, ic('shield', 16), h('div', null, h('span', { class: 't' }, 'Even if an agent ignores this,'), ' it can\'t send. The plugin has no way to activate, resume or enroll without your approval in Orbit.')),
        h3('Prompts that work well'),
        h('div', { class: 'r-col', style: { gap: '6px' } }, EXAMPLE_PROMPTS.map((t, i) => h('div', { class: 'r-copyrow' },
          ic('smart_toy', 15, { color: 'var(--brand)' }), h('span', { style: 'flex:1;font-size:12.5px' }, t),
          h('button', { class: 'r-iconbtn sm', title: 'Copy', 'aria-label': 'Copy prompt', onclick: () => copy(t, 'ex' + i) }, ic(S.copied === 'ex' + i ? 'check' : 'content_copy', 13))))),
        next('agent'));
      case 'code': {
        const sn = S.help.snippet;
        return frag(kicker('FOR YOUR AI AGENT'), h('h2', null, 'Signup code examples'),
          p('The reach_wire_signup tool gives an agent a ready reference implementation in Node or Python, filled in with your tag and source. This is the Node version.'),
          h('pre', null, sn && sn.source ? sn.source : '// Connect Reach to see the example filled in with your tag and source.\n// The agent gets it from reach_wire_signup.'),
          h('div', { class: 'r-row', style: { gap: '8px' } },
            sn && sn.source ? h('button', { class: 'r-btn secondary sm', onclick: () => copy(sn.source, 'snippet') }, S.copied === 'snippet' ? frag(ic('check', 14), 'Copied') : frag(ic('content_copy', 13), 'Copy code')) : null,
            h('span', { class: 'r-meta' }, 'reads REACH_ORG_ID, REACH_WEBHOOK_SECRET and REACH_INGEST_URL from the environment')));
      }
      default: return frag(kicker('FOR YOU · 3 MIN READ'), h('h2', null, 'How Reach works'),
        p('Reach is an email service. It keeps a list of the people who use your app and sends them emails. This plugin lets you run it from Orbit, and lets your agents help write and wire it up.'),
        h3('The short version'),
        h('ol', null,
          h('li', null, h('b', null, 'Your app signs someone up.'), ' A few lines of code send their email and first name to Reach.'),
          h('li', null, h('b', null, 'Reach gives them a tag'), ', like ', tag, '. A tag is just a label.'),
          h('li', null, h('b', null, 'A sequence is waiting for that tag.'), ' When the tag appears, the person starts the sequence.'),
          h('li', null, h('b', null, 'The sequence sends its emails on schedule'), ' — welcome now, tips tomorrow, a check-in in three days — and stops at the end.')),
        h('div', { class: 'r-callout info' }, ic('lightbulb', 16), h('div', null, h('span', { class: 't' }, 'Think of a sequence as a playlist of emails.'), ' Each person starts at the top when they sign up and moves through it at their own pace.')),
        h3('What lives where'),
        table([['Reach', 'Your contacts, tags, sequences, and the actual sending.'], ['Your app', 'The signup code that tells Reach about new people.'], ['Orbit', 'This panel, your agents, and the approval step before anything sends.']]),
        h3('Who gets emailed'),
        p('Only people who get the tag ', h('b', null, 'after'), ' a sequence is turned on. Turning on a sequence never emails your existing list. If you want existing people in it, you enroll them by hand — and that asks for approval too.'),
        next('how'));
    }
  }
  const sectionText = (() => {
    const cache = new Map();
    return (id) => {
      if (!cache.has(id)) { const d = h('div'); d.appendChild(doc(id)); cache.set(id, d.textContent.toLowerCase()); }
      return cache.get(id);
    };
  })();
  function helpModal() {
    const q = S.help.q.trim().toLowerCase();
    const matches = (id, title) => !q || title.toLowerCase().includes(q) || sectionText(id).includes(q);
    const current = HELP_FLAT.find((x) => x[2] === S.help.section) || HELP_FLAT[0];
    const pick = (id) => { S.help.section = id; if (id === 'code') loadSnippet(); render(); const d = document.querySelector('.r-doc'); if (d) d.scrollTop = 0; };
    return frag(
      h('div', { class: 'r-scrim', onclick: () => { S.help.open = false; render(); } }),
      h('div', { class: 'r-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Reach guide', style: 'inset:54px 18px 40px;display:flex;flex-direction:column;overflow:hidden;background:var(--bg)' },
        h('div', { class: 'r-row', style: 'gap:10px;padding:12px 16px;border-bottom:1px solid var(--border);background:var(--bg-raised);box-shadow:inset 0 3px 0 var(--brand)' },
          h('img', { class: 'r-logo', src: 'reach-icon.png', alt: '' }),
          h('span', { class: 'r-wordmark' }, 'Reach guide'),
          h('label', { class: 'r-input r-hide-n', style: 'flex:0 1 280px;min-height:30px;margin-left:8px' }, ic('search', 15, { color: 'var(--text-dim)' }),
            h('input', { class: 'r-in', style: { height: '28px' }, 'data-key': 'help-q', placeholder: 'Search help — e.g. "branch", "401"', value: S.help.q, oninput: (e) => { S.help.q = e.target.value; render(); } })),
          h('span', { class: 'r-sp' }),
          h('span', { class: 'r-meta r-hide-n', style: 'display:flex;gap:4px;align-items:center' }, h('span', { class: 'r-kbd' }, '?'), 'open', h('span', { class: 'r-kbd', style: { marginLeft: '6px' } }, 'esc'), 'close'),
          h('button', { class: 'r-iconbtn', 'aria-label': 'Close', onclick: () => { S.help.open = false; render(); } }, ic('close', 17))),
        h('div', { class: 'r-help-sel r-row', style: 'padding:8px 12px;border-bottom:1px solid var(--border);gap:8px;flex-wrap:wrap' },
          ic(current[0], 15, { color: 'var(--brand)' }),
          h('select', { 'aria-label': 'Guide section', onchange: (e) => pick(e.target.value) },
            HELP_NAV.map(([g, items]) => h('optgroup', { label: g }, items.filter(([, l, id]) => matches(id, l) || id === current[2]).map(([, l, id]) => {
              const o = h('option', { value: id }, l); if (id === current[2]) o.selected = true; return o;
            })))),
          h('button', { class: 'r-iconbtn', 'aria-label': 'Search help', onclick: () => { S.help.narrowSearch = !S.help.narrowSearch; render(); } }, ic('search', 16)),
          S.help.narrowSearch || S.help.q ? h('label', { class: 'r-input', style: 'flex:1 1 100%;min-height:30px' }, ic('search', 15, { color: 'var(--text-dim)' }),
            h('input', { class: 'r-in', style: { height: '28px' }, 'data-key': 'help-q-narrow', placeholder: 'Search help', value: S.help.q, oninput: (e) => { S.help.q = e.target.value; render(); } })) : null),
        h('div', { class: 'r-help-grid' },
          h('nav', { class: 'r-help-nav' },
            HELP_NAV.map(([g, items]) => {
              const shown = items.filter(([, l, id]) => matches(id, l));
              return shown.length ? frag(h('div', { class: 'g' }, g), shown.map(([icon, l, id]) => h('a', { href: '#', class: 'i' + (current[2] === id ? ' on' : ''), onclick: (e) => { e.preventDefault(); pick(id); } }, ic(icon, 15), l))) : null;
            }),
            q && !HELP_FLAT.some(([, l, id]) => matches(id, l)) ? h('div', { class: 'r-help', style: { padding: '10px' } }, 'Nothing matches "' + S.help.q + '".') : null,
            h('span', { class: 'r-sp' }),
            h('div', { class: 'r-col', style: 'gap:6px;padding:12px 10px 4px;border-top:1px solid var(--border);margin-top:8px' },
              h('a', { href: '#', class: 'r-row', style: 'gap:6px;font-size:12px', onclick: (e) => { e.preventDefault(); openExternal(reachUrl('/sequences')); } }, ic('open_in_new', 13), 'Open Reach'),
              h('a', { href: '#', class: 'r-row', style: 'gap:6px;font-size:12px', onclick: (e) => { e.preventDefault(); S.help.open = false; S.forceSetup = true; goTab('start'); } }, ic('restart_alt', 13), 'Replay Get started'))),
          h('div', { class: 'r-doc' }, doc(current[2])))));
  }

  // ── global listeners ─────────────────────────────────────────────────────
  document.addEventListener('click', (e) => {
    if (!S.menu) return;
    if (e.target.closest && e.target.closest('[data-menu-root]')) return;
    S.menu = null; render();
  });
  document.addEventListener('keydown', (e) => {
    const typing = e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
    if (e.key === 'Escape') {
      if (S.menu) { S.menu = null; render(); return; }
      if (S.sheet && S.sheet.phase !== 'waiting') { S.sheet = null; render(); return; }
      if (S.help.open) { S.help.open = false; render(); return; }
      if (S.toast) { S.toast = null; render(); }
      return;
    }
    if (e.key === '?' && !typing && !S.sheet) { e.preventDefault(); openHelp(); }
  });

  // ── editor window messages (same origin) ─────────────────────────────────
  try {
    const bus = new BroadcastChannel('orbit-reach');
    bus.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.from !== 'editor') return;
      if (m.type === 'sequence-saved') refresh();
      if (m.type === 'open-results' && m.id) { S.results.seqId = m.id; goTab('results'); }
      if (m.type === 'test-sent') { S.setup.testSent = true; saveSetup(); render(); }
      if (m.type === 'ask-agent-draft') { goTab('sequences'); openAgentPicker('newseq'); }
    };
  } catch { /* no BroadcastChannel: the editor still works, the panel just refreshes on its own timer */ }

  // ── boot ─────────────────────────────────────────────────────────────────
  const savedTab = store('tab');
  if (typeof savedTab === 'string' && ['start', 'sequences', 'results', 'people', 'connect'].includes(savedTab)) S.tab = savedTab;
  render();
  // #8118 — a key left unconfirmed when the panel last closed is never kept.
  vaultDelete(PENDING);
  refresh();
  window.__reachPanel = { state: S, refresh, render }; // inspection hook for Orbit devtools and the preview harness
})();
