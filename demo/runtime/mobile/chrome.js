// Orbit demo mode (mobile) — PWA-specific demo affordances. Owner: mobile workstream.
//
// demo-chrome.js (shared with the desktop demo, loaded before this file) already provides the pill, the
// "Simulated in the demo" toast, iframe documents (the run diary), the unanswered-GET log and the timeline
// start policy (?autoplay=0 freezes, embedded pages wait for postMessage 'orbit-demo:visible'). It skips its
// desktop-only parts when the page is not the dashboard. This file adds what only the phone needs:
//
//   - the pill moved next to the settings button (the desktop position sits on the tab bar)
//   - mobile scenes: __demo.scenes is REPLACED (the desktop scenes drive dashboard globals that do not exist
//     here), and ?scene=<name> runs one once the app is up. ?scene=none skips.
//   - the CLI tab keeps pointing at the run that is live; Sign out is switched off; the Captures tab opens on
//     the Orbit captures instead of the (empty-looking) phone-gallery picker
//   - demo.mobile.ui: small helpers that drive the PWA's DOM (a bottom tab bar, a settings sheet, cards)
(() => {
  const demo = window.__demo;
  const S = demo.state;
  const U = S.util;
  const M = demo.mobile;
  const params = U.params;
  const { sleep } = U;

  // ── the CLI tab always attaches to the live run ──────────────────────────
  if (demo.cli && !demo.cli.__mobileWrapped) {
    demo.cli.__mobileWrapped = true;
    const start = demo.cli.startSession;
    const end = demo.cli.endSession;
    demo.cli.startSession = (opts = {}) => {
      const r = start(opts);
      try {
        if (r && r.sessionId) {
          M.clocks.set(r.sessionId, Date.now());
          M.setLastCliSession({ sessionId: r.sessionId, promptNumber: opts.promptNumber, project: opts.project, description: opts.description });
        }
      } catch { /* cosmetic */ }
      return r;
    };
    demo.cli.endSession = (sessionId, o) => {
      try { M.setLastCliSession(null); } catch { /* cosmetic */ }
      return end(sessionId, o);
    };
  }

  // ── small toast of our own for the two things we switch off ──────────────
  function toast(msg) {
    const el = document.createElement('div');
    el.setAttribute('role', 'status');
    el.textContent = msg;
    el.style.cssText = 'position:fixed;left:50%;bottom:calc(86px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:2147483000;padding:8px 14px;border-radius:999px;background:#2b2118;color:#fff7ea;font:600 12px system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.25);pointer-events:none;white-space:nowrap';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2200);
  }
  // Signing out would drop the visitor on the connect screen with nothing to connect to.
  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest && e.target.closest('button');
    if (btn && /^Sign out$/i.test((btn.textContent || '').trim())) {
      e.stopPropagation(); e.preventDefault();
      toast('Sign out is switched off in the demo');
    }
  }, true);

  // ── the pill, next to the settings button ────────────────────────────────
  const pillStyle = document.createElement('style');
  pillStyle.textContent = `#orbit-demo-pill{left:auto !important;bottom:auto !important;right:58px !important;top:calc(env(safe-area-inset-top,0px) + 11px) !important;
    font-size:10px !important;padding:3px 9px 3px 8px !important;pointer-events:none !important}`;
  document.head.appendChild(pillStyle);

  // ── UI helpers ───────────────────────────────────────────────────────────
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const wait = async (fn, timeout = 6000, step = 80) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { try { const v = fn(); if (v) return v; } catch { /* keep waiting */ } await sleep(step); }
    return null;
  };
  const byText = (sel, re, root = document) => $$(sel, root).find((el) => re.test((el.textContent || '').trim()));
  const ui = (M.ui = {
    wait, $, $$, byText,
    tabButton: (label) => $$('nav[aria-label="Primary"] button').find((b) => (b.textContent || '').trim() === label),
    async tab(label) {
      const b = await wait(() => ui.tabButton(label));
      if (b) { b.click(); await sleep(650); }
      return !!b;
    },
    async closeSettings() {
      const sheet = $('.fixed.inset-0.z-50');
      if (sheet) { sheet.click(); await sleep(300); }
    },
    async openSettings() {
      await ui.closeSettings();
      const b = $('button[aria-label="Open settings"]');
      if (b) { b.click(); await sleep(500); }
      return !!b;
    },
    async reset() {
      await ui.closeSettings();
      await ui.tab('Pipeline');
      await sleep(200);
    },
  });
  M.tab = ui.tab;

  // The first time the Captures tab opens, show the Orbit captures rather than the phone-gallery picker
  // (the picker is the app's real default but looks empty). One tap away either way.
  let capturesShown = false;
  new MutationObserver(() => {
    if (capturesShown || !document.body) return;
    const show = byText('main button', /^Orbit Captures$/);
    if (show && byText('main button', /^Screenshots$/)) { capturesShown = true; show.click(); }
  }).observe(document.documentElement, { subtree: true, childList: true });

  // ── scenes (mobile only) ─────────────────────────────────────────────────
  demo.scenes = {};
  const scenes = demo.scenes;
  scenes['mobile-pipeline'] = { title: 'Pipeline: approvals, the running agent and History', async run() { await ui.reset(); } };
  scenes.landing = scenes['mobile-pipeline'];
  scenes['mobile-approve-flow'] = { title: 'Approve a prompt and watch it run and ship', async run() {
    await ui.reset();
    const b = await wait(() => byText('main button', /^Approve$/));
    if (b) b.click();
  } };
  scenes['mobile-running'] = { title: 'The running agent, live output', async run() {
    await ui.reset();
    // A running card opens the live output sheet when tapped (Pipeline.tsx RunningDetail).
    const card = await wait(() => $('[data-ob-queue-row-id].cursor-pointer'));
    if (card) { card.click(); await sleep(1200); }
  } };
  scenes['mobile-projects'] = { title: 'Projects', async run() { await ui.reset(); await ui.tab('Projects'); } };
  scenes['mobile-project-detail'] = { title: 'Acme Web: project detail', async run() {
    await ui.reset(); await ui.tab('Projects');
    const row = await wait(() => $('[data-project-slug="acme-web"]'));
    if (row) { row.click(); await sleep(700); }
  } };
  scenes['mobile-captures'] = { title: 'Captures', async run() { await ui.reset(); await ui.tab('Captures'); await sleep(500); } };
  scenes['mobile-cli'] = { title: 'CLI: attached to the live agent', async run() { await ui.reset(); await ui.tab('CLI'); } };
  scenes['mobile-apollo'] = { title: 'Apollo: a conversation about today', async run() {
    await ui.reset();
    await ui.tab('Apollo');
    // History drawer -> the newest thread (a plain empty chat is the app's real default).
    const menu = await wait(() => $('button[aria-label="Open conversations"]'));
    if (!menu) return;
    menu.click();
    const prior = await wait(() => byText('button', /Prior threads/));
    if (prior && !byText('button', /What shipped today/)) { prior.click(); await sleep(250); }
    const thread = await wait(() => byText('button', /What shipped today/));
    if (thread) { thread.click(); await sleep(900); }
  } };
  scenes['mobile-apollo-sessions'] = { title: 'Apollo: Agent Sessions', async run() {
    await ui.reset();
    await ui.tab('Apollo');
    const menu = await wait(() => $('button[aria-label="Open conversations"]'));
    if (!menu) return;
    menu.click();
    const sessions = await wait(() => byText('button', /^Sessions$/));
    if (sessions) { sessions.click(); await sleep(600); }
  } };
  scenes['mobile-settings'] = { title: 'Settings', async run() { await ui.reset(); await ui.openSettings(); } };

  // Settings > Notifications: "Enable notifications", then the status reads Enabled and a prompt test is sent. The PWA only
  // offers Web Push on an https: page (Settings getStaticPushAvailability: http: is "insecure"), so on a plain-http capture
  // this stops at "Notifications require a secure HTTPS connection"; on the https deployment it ends on Enabled.
  scenes['mobile-settings-notify'] = { title: 'Settings: notifications enabled on this phone, and a prompt test sent', async run() {
    await ui.reset();
    await ui.openSettings();
    const label = await wait(() => byText('div,span', /^Notifications$/), 6000);
    if (label && label.scrollIntoView) label.scrollIntoView({ block: 'start', behavior: 'smooth' });
    await sleep(900);
    const enable = byText('button', /^Enable notifications$/);
    if (enable) {
      enable.click();
      await wait(() => byText('button', /^Send prompt test$/), 8000);
      await sleep(1100);
    }
    const test = byText('button', /^Send prompt test$/);
    if (test) { test.click(); await sleep(1200); }
  } };

  // Captures: a screenshot taken on the phone is picked in the Screenshots tab, uploaded, and shows up in Orbit Captures as
  // "just now" with the MOBILE source badge (POST /api/captures/upload saves with source "mobile"). The picture is drawn in
  // the page (the demo's own generated screenshot art); no file is read from the device and nothing leaves the page.
  async function phoneScreenshotFile() {
    const uri = M.captureArt ? M.captureArt('cart', '#0EA5E9', 'Acme Web - Cart') : null;
    const img = new Image();
    await new Promise((res) => { img.onload = res; img.onerror = res; img.src = uri; });
    const c = document.createElement('canvas');
    c.width = 720; c.height = 1280;
    const g = c.getContext('2d');
    g.fillStyle = '#f7f4ee'; g.fillRect(0, 0, c.width, c.height);
    try { g.drawImage(img, 0, 0, c.width, c.height); } catch { /* blank screenshot */ }
    const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
    return new File([blob], 'Screenshot_20261006-124210.png', { type: 'image/png', lastModified: Date.now() });
  }
  scenes['mobile-captures-send'] = { title: 'Captures: a phone screenshot picked, uploaded, and in Orbit Captures as "just now" from mobile', async run() {
    await ui.reset();
    await ui.tab('Captures');
    await wait(() => byText('main button', /^Screenshots$/), 6000);
    await sleep(900);
    const shots = byText('main button', /^Screenshots$/);
    if (shots) { shots.click(); await sleep(1100); }
    const input = await wait(() => $$('input[type="file"]').find((i) => i.multiple && /image/.test(i.accept || '')), 4000);
    if (!input) return;
    const file = await phoneScreenshotFile();
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    const upload = await wait(() => $$('main button').find((b) => /^Upload/.test((b.textContent || '').trim()) && !b.disabled), 5000);
    await sleep(1600);
    if (upload) upload.click();
    await wait(() => $$('main button').some((b) => /^Orbit Captures$/.test((b.textContent || '').trim())) && (S.mobileCaptures || []).some((c) => c.source === 'mobile' && Date.now() - Date.parse(c.capturedAt) < 60000), 8000);
    await sleep(1600);
    const orbit = byText('main button', /^Orbit Captures$/);
    if (orbit) orbit.click();
    await sleep(1600);
  } };

  // CLI: Attach to the running agent from the phone, the agent stops to ask a yes/no question, "y" is typed on the phone and
  // the agent carries on. The agent's terminal stream is cli-replay.js's (the same bytes the desktop sees); for this scene the
  // phone's socket goes through a small relay that can hold that stream, show the question, and take the answer.
  const ASK = (() => {
    const R = '\x1b[0m', B = '\x1b[1m', CORAL = '\x1b[38;2;217;119;87m', NL = '\r\n';
    // narration is wrapped to the phone terminal's width, as cli-replay.js wraps its own ("●" then a two-space hang)
    const say = (text, cols) => {
      const w = Math.max(20, (cols || 40) - 3);
      const lines = [];
      let line = '';
      for (const word of text.split(/\s+/)) {
        if (line && (line + ' ' + word).length > w) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
      }
      if (line) lines.push(line);
      return lines.map((t, i) => `${i === 0 ? `${B}●${R} ` : '  '}${t}`).join(NL) + NL + NL;
    };
    return {
      say,
      // asked right where the scripted run (cli/transcripts.js, acme-web) has just failed its contrast test; the script's own
      // next steps (lighten the token to #4a5166, re-run the tests) are what a "y" lets through
      question: (cols) => NL + say('One test fails: the off-state switch track only reaches 2.4:1 against the sheet in dark mode, and 3:1 is needed.', cols)
        + say('Lighten --switch-track-off to #4a5166? (y/n)', cols) + `${CORAL}>${R} `,
      prompt: `${CORAL}>${R} `,
      no: (cols) => NL + say('Leaving the color as it is for now. Tell me when you want the contrast fixed.', cols),
    };
  })();
  const relays = (M.cliRelays = M.cliRelays || []);
  const enc = new TextEncoder();
  if (!M.__cliRelayInstalled && typeof window.WebSocket === 'function') {
    M.__cliRelayInstalled = true;
    const Base = window.WebSocket;
    const RELAY_PATH = '/agent/terminal-demo-relay';
    // Only while the question scene runs: the phone's agent socket is opened on the relay's path instead.
    class RelayAwareSocket extends Base {
      constructor(u, ...rest) {
        let url = u;
        try {
          const parsed = new URL(String(u), location.href);
          if (S.mobileCliRelay && parsed.pathname === '/agent/terminal') { parsed.pathname = RELAY_PATH; url = parsed.href; }
        } catch { /* leave the URL alone */ }
        super(url, ...rest);
      }
    }
    for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) RelayAwareSocket[k] = Base[k];
    window.WebSocket = RelayAwareSocket;
    demo.ws.handle((u) => { try { return new URL(u, location.href).pathname === RELAY_PATH; } catch { return false; } }, (socket) => {
      let sid = null;
      try { sid = new URL(socket.url, location.href).searchParams.get('session'); } catch { /* none */ }
      const running = sid && demo.cli && demo.cli.sessions().some((x) => x.sessionId === sid && x.status === 'running');
      if (!running) {
        socket.serverSend({ type: 'error', data: sid ? 'Session has ended.' : 'No such session.' });
        setTimeout(() => socket.close(1008), 30);
        return;
      }
      let offset = 0;
      const generation = `demo-relay-${sid}`;
      const send = (data) => { if (!data) return; offset += enc.encode(data).length; socket.serverSend({ type: 'data', data, offsetEnd: offset, generation, frameKind: 'live' }); };
      const relay = { sid, seq: (M.cliRelaySeq = (M.cliRelaySeq || 0) + 1), held: false, held_: [], asking: false, answer: '', inputs: [], socket, armed: null, tail: '', late: false };
      const FAILED = /Tests\s+1 failed/;
      const plain = (t) => String(t).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');
      relays.push(relay);
      let attached = false;
      let unsub = null;
      const attach = (cols) => {
        if (attached) return;
        attached = true;
        const raw = demo.cli.raw(sid, cols) || '';
        relay.late = FAILED.test(plain(raw));
        send(raw || '\x1b[0m');
        unsub = demo.cli.subscribe(sid, (data) => {
          if (relay.held) { relay.held_.push(data); return; }
          send(data);
          // armed: hold the stream right after the failing test result, then the agent asks
          if (relay.armed) {
            relay.tail = (relay.tail + plain(data)).slice(-600);
            if (FAILED.test(relay.tail)) { const done = relay.armed; relay.armed = null; relay.held = true; done(); }
          }
        });
      };
      const timer = setTimeout(() => attach(0), 700);
      // resolves once the scripted run reaches its failing test (or at once when it is already past it)
      relay.waitForFailure = () => new Promise((resolve) => { if (relay.late) { resolve(false); return; } relay.armed = () => resolve(true); });
      relay.ask = () => { relay.held = true; relay.asking = true; relay.answer = ''; send(ASK.question(relay.cols)); };
      relay.input = async (data) => {
        relay.inputs.push(data);
        if (!relay.asking) { demo.cli.input(sid, data); return; }
        for (const ch of String(data)) {
          if (ch === '\r' || ch === '\n') {
            const said = relay.answer.trim().toLowerCase();
            relay.asking = false;
            send('\r\n');
            if (said !== 'y' && said !== 'yes') { send(ASK.no(relay.cols)); return; }
            await sleep(400);
            // the run went on while the question was up: play what it wrote since then at a readable pace, then go live again
            while (relay.held_.length) {
              const chunk = relay.held_.shift();
              send(chunk);
              await sleep(Math.max(40, Math.min(180, 3600 / (relay.held_.length + 1))));
            }
            relay.held = false;
            return;
          }
          if (ch === '\x7f' || ch === '\b') { if (relay.answer) { relay.answer = relay.answer.slice(0, -1); send('\b \b'); } continue; }
          if (ch >= ' ') { relay.answer += ch; send(ch); }
        }
      };
      socket.onClientMessage((raw) => {
        let m; try { m = JSON.parse(raw); } catch { return; }
        if (m.type === 'resize' && m.data) {
          const cols = Math.floor(Number(m.data.cols));
          if (cols > 10 && cols < 500) relay.cols = cols;
          if (!attached) { clearTimeout(timer); attach(relay.cols || 0); }
        }
        else if (m.type === 'input' && typeof m.data === 'string') void relay.input(m.data);
      });
      socket.addEventListener('close', () => { clearTimeout(timer); if (unsub) unsub(); const i = relays.indexOf(relay); if (i >= 0) relays.splice(i, 1); });
    });
  }
  const cliMarks = (S.mobileCliQuestionMarks = []);
  const cliMark = (label) => cliMarks.push({ label, at: Math.round(performance.now()) });
  scenes['mobile-cli-question'] = { title: 'CLI: attach to the agent, it asks a yes/no question, "y" is typed on the phone', async run() {
    cliMarks.length = 0;
    S.mobileCliRelay = true;
    await ui.reset();
    await ui.tab('CLI');
    cliMark('cli');
    await sleep(1400);
    const attachBtn = await wait(() => byText('button', /^Attach$/), 6000);
    if (!attachBtn) return;
    attachBtn.click();
    cliMark('sheet');
    const entry = await wait(() => $$('button').find((b) => /^#\d+/.test((b.textContent || '').trim()) && b.closest('.fixed')), 6000);
    await sleep(1300);
    if (!entry) return;
    const seq0 = M.cliRelaySeq || 0;
    entry.click();
    const relay = await wait(() => relays.find((r) => r.seq > seq0), 6000);
    if (!relay) return;
    cliMark('attached');
    // the run plays on until its settings test fails, then the agent stops on its question
    const reached = await Promise.race([relay.waitForFailure(), sleep(45000).then(() => false)]);
    cliMark(reached ? 'failed-test' : 'no-failure-in-view');
    await sleep(1200);
    relay.ask();
    cliMark('question');
    await sleep(2600);
    // type the answer the way a phone keyboard does: focus the terminal, then the text goes in through xterm's textarea
    const host = $('.ob-cli-mobile .xterm') || $('.ob-cli-mobile');
    if (host) host.click();
    await sleep(500);
    const ta = $('.ob-cli-mobile .xterm-helper-textarea');
    const before = relay.inputs.length;
    if (ta) {
      ta.focus();
      ta.dispatchEvent(new InputEvent('input', { data: 'y', inputType: 'insertText', bubbles: true }));
    }
    await sleep(250);
    if (relay.inputs.length === before) await relay.input('y');
    cliMark('typed');
    await sleep(900);
    const beforeEnter = relay.inputs.length;
    if (ta) ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    await sleep(250);
    if (relay.inputs.length === beforeEnter) await relay.input('\r');
    cliMark('answered');
    await sleep(5200);
  } };

  // ── run ?scene=<name> once the app is up ─────────────────────────────────
  async function start() {
    if (!(await wait(() => $('nav[aria-label="Primary"]'), 25000, 120))) return;
    await sleep(500);
    const requestedScene = demo.options.scene;
    const sceneName = requestedScene === 'none' || scenes[requestedScene] ? requestedScene : 'mobile-pipeline';
    const scene = sceneName !== 'none' && scenes[sceneName];
    S.sceneApplied = null;
    if (scene) {
      try { await scene.run(); S.sceneApplied = sceneName; } catch (e) { console.warn('[demo] scene failed', sceneName, e); }
    }
    try { window.dispatchEvent(new CustomEvent('orbit-demo:scene', { detail: { scene: S.sceneApplied } })); } catch { /* ignore */ }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
