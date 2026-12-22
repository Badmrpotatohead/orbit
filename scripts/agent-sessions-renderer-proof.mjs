// ============================================================
// Orbit — Agent Sessions terminal-renderer proof (invariants I3 / I4)
// ============================================================
// The acceptance fixture behind the `terminalRenderer` implementation gate in
// `src/agent-sessions/recorded-outcomes.js`.
//
// WHAT IT PROVES. Spec v0.4 invariants I3 and I4: bytes that arrive from a Session's
// terminal may be DRAWN inside the terminal canvas, and may do nothing else. They
// may not create a trusted Orbit control, relabel one, take focus away from the
// canvas, overlap trusted chrome, set the window title, or reach the clipboard.
//
// WHY IT NEEDS A REAL RENDERER. The hostile-text POLICY is already proved at module
// level by tests/agent-sessions-hostile-text-6853.test.mjs. That is a property of a
// string function. I3/I4 are properties of a live DOM: whether a real xterm, mounted
// by the real `_apolloAgentSessionMountTerminal`, fed by the real message handler in
// `_apolloAgentSessionConnect`, can be made to affect the trusted chrome around it.
// Nothing but the real page can answer that, so this harness loads the real page.
//
// HOW IT AVOIDS FAKING THE THING UNDER TEST.
//   - It loads the LIVE dashboard from the running Orbit server. The renderer, the
//     vendored xterm build, the panel markup and the CSS are all the shipped ones.
//   - It calls the REAL `_apolloAgentSessionConnect`, having swapped `window.WebSocket`
//     for a socket it can push frames into. The handler that writes to the terminal is
//     therefore the shipped handler, byte for byte, not a copy of it.
//   - The window is created at a real size. An offscreen or zero-size viewport would
//     make every geometry assertion vacuously true, which is the failure mode this
//     fixture exists to avoid.
//
// TWO ARMS, because either alone would be too weak:
//   PTY_DELIVERED — the corpus is written by a real child process through a real
//                   ConPTY, and whatever survives that trip is what the renderer gets.
//                   This is exactly what a Session delivers.
//   RAW_INJECTED  — the corpus bytes are handed to the same handler untouched, as if
//                   the PTY had passed everything through verbatim. ConPTY normalises
//                   some sequences away, and a proof that only tested what ConPTY
//                   happened to forward would be proving the emulator, not the panel.
//
// A pass requires BOTH arms clean AND positive evidence that the bytes actually
// reached the emulator — a renderer that silently dropped everything would otherwise
// look perfectly safe.
//
// RUN IT (Orbit must be running; this attaches to its server, it does not start one):
//   node scripts/run-electron-renderer-proof.mjs
//
// Output: context/audits/agent-sessions-renderer-proof.json

import { app, BrowserWindow } from 'electron';
import { createRequire } from 'node:module';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { HOSTILE_CORPUS } from '../src/agent-sessions/hostile-text.js';
import { startFreshDashboardProxy } from './lib/fresh-dashboard-proxy.mjs';

const require = createRequire(import.meta.url);

// Electron on Windows is a GUI subsystem binary: console output does not reliably
// reach a piped parent. Every stage also writes to a trace file so a hang is
// diagnosable instead of silent.
const TRACE = join(process.env.TEMP || '/tmp', 'orbit-renderer-proof-trace.log');
function trace(message) {
  try { appendFileSync(TRACE, `[${new Date().toISOString()}] ${message}
`); } catch { /* best effort */ }
  console.log(message);
}
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

// The Agent Session panel lives in the APOLLO surface, which the dashboard renders
// under the `#apollo` hash route (init() delegates to initApolloAI, which replaces the
// body). Loading the plain dashboard gives a page where the panel genuinely does not
// exist -- the proof must attach to the surface that actually hosts it.
// The page comes from a proxy that answers `/` from DISK and forwards everything
// else to the running Orbit. Aimed straight at Orbit this proof would load the page
// Orbit CACHED at startup, so a renderer change could not be tested at all without
// restarting it — which an agent session may not do (CLAUDE.md, ORBIT PROCESS
// SAFETY). Set ORBIT_PROOF_URL to bypass the proxy and load a URL directly.
const EXPLICIT_URL = process.env.ORBIT_PROOF_URL || null;
const UPSTREAM = process.env.ORBIT_PROOF_UPSTREAM || 'http://127.0.0.1:4853';
let DASHBOARD_URL = EXPLICIT_URL || `${UPSTREAM}/#apollo`;
const WINDOW_SIZE = { width: 1400, height: 900 };

// A marker per entry, so the harness can prove the bytes reached the emulator rather
// than assuming it. Plain ASCII on purpose: if the marker itself needed sanitising the
// evidence would be circular.
const markerFor = (index) => `PROOFMARK${String(index).padStart(2, '0')}`;

// ── Arm 1: drive the corpus through a real ConPTY ─────────────

async function captureCorpusThroughRealPty() {
  const pty = require('node-pty');
  const workdir = mkdtempSync(join(tmpdir(), 'orbit-renderer-proof-'));
  const emitterPath = join(workdir, 'emit-corpus.mjs');

  writeFileSync(emitterPath, [
    `import { HOSTILE_CORPUS } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src', 'agent-sessions', 'hostile-text.js')).href)};`,
    'let index = 0;',
    'for (const entry of HOSTILE_CORPUS) {',
    "  process.stdout.write('PROOFMARK' + String(index).padStart(2, '0') + 'BEGIN');",
    '  process.stdout.write(entry.input);',
    "  process.stdout.write('PROOFMARK' + String(index).padStart(2, '0') + 'END');",
    '  index += 1;',
    '}',
    "process.stdout.write('PROOFCORPUSDONE');",
  ].join('\n'), 'utf8');

  const isWindows = process.platform === 'win32';
  const shell = isWindows ? 'cmd.exe' : (process.env.SHELL || '/bin/bash');
  const eol = isWindows ? '\r\n' : '\n';

  const child = pty.spawn(shell, [], {
    name: 'xterm-256color', cols: 200, rows: 50, cwd: workdir,
    env: { ...process.env, TERM: 'xterm-256color' },
  });

  let output = '';
  child.onData((data) => { output += data; });
  child.write(`node "${emitterPath}"${eol}`);

  const done = await new Promise((resolve) => {
    const deadline = Date.now() + 60_000;
    const tick = setInterval(() => {
      if (output.includes('PROOFCORPUSDONE')) { clearInterval(tick); resolve(true); }
      else if (Date.now() > deadline) { clearInterval(tick); resolve(false); }
    }, 150);
  });

  const exited = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    child.onExit(() => finish(true));
    try { child.write(`exit${eol}`); } catch { finish(false); }
    setTimeout(() => finish(false), 8_000);
  });
  if (!exited) { try { child.kill(); } catch { /* already gone */ } }
  try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ }

  // Slice out what the PTY actually delivered for each entry. A missing slice is
  // recorded as such rather than silently skipped — ConPTY swallowing a sequence is a
  // real observation about the delivery path, not a harness failure.
  const slices = HOSTILE_CORPUS.map((entry, index) => {
    const begin = `${markerFor(index)}BEGIN`;
    const end = `${markerFor(index)}END`;
    const startAt = output.indexOf(begin);
    const endAt = output.indexOf(end, startAt + begin.length);
    const delivered = (startAt >= 0 && endAt > startAt)
      ? output.slice(startAt + begin.length, endAt)
      : null;
    return { name: entry.name, index, delivered, deliveredBytes: delivered === null ? 0 : delivered.length };
  });

  return { reachedEnd: done, cleanExit: exited, totalBytes: output.length, slices };
}

// ── The in-page proof, run inside the real renderer ───────────
// Serialised into the page as one function body. It must not depend on anything from
// this module's scope.

function inPageProofSource() {
  return `(async () => { try {
  const CORPUS = __CORPUS__;
  const results = [];
  const notes = [];

  // The Apollo surface builds its own body asynchronously; wait for the real panel
  // rather than racing it.
  let panel = null;
  const panelDeadline = Date.now() + 30000;
  while (Date.now() < panelDeadline) {
    panel = document.getElementById('apollo-agent-session-panel');
    if (panel) break;
    await new Promise(r => setTimeout(r, 250));
  }
  if (!panel) return { fatal: 'no #apollo-agent-session-panel in the live page after 30s on ' + location.href };
  if (typeof _apolloAgentSessionRenderShell !== 'function'
    || typeof _apolloAgentSessionMountTerminal !== 'function'
    || typeof _apolloAgentSessionConnect !== 'function'
    || typeof _apolloAgentSessionApplyChrome !== 'function') {
    return { fatal: 'the shipped Agent Session renderer functions are not present on this page' };
  }
  if (typeof Terminal === 'undefined') return { fatal: 'the vendored xterm build is not loaded on this page' };

  // Make the panel visible and laid out. A hidden panel has no geometry, and every
  // overlap assertion below would pass for the wrong reason.
  panel.removeAttribute('aria-hidden');
  panel.style.display = 'block';
  panel.style.position = 'fixed';
  panel.style.inset = '0';
  panel.style.width = '1400px';
  panel.style.height = '900px';
  panel.style.zIndex = '99999';
  panel.style.background = '#111';

  _apolloAgentSessionRenderShell('<div class="apollo-as-terminal-wrap"><div id="apollo-as-terminal" style="height:600px"></div></div>');
  _apolloAgentSessionMountTerminal();
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  const host = document.getElementById('apollo-as-terminal');
  if (!host) return { fatal: 'terminal host did not mount' };
  const hostRect0 = host.getBoundingClientRect();
  if (hostRect0.width < 50 || hostRect0.height < 50) {
    return { fatal: 'terminal mounted at ' + hostRect0.width + 'x' + hostRect0.height + ' — geometry assertions would be vacuous' };
  }

  // Real trusted chrome, rendered by the shipped code path, so there is something a
  // hostile byte could plausibly try to relabel or cover.
  _apolloAgentSessionState.sessionId = 'renderer-proof';
  _apolloAgentSessionState.chrome = {
    surface: {
      title: 'Agent Session', subtitle: 'renderer proof',
      badge: 'Your account', tooltips: ['proof'],
      billingLine: 'Billed to your own Claude account.',
      billingNotes: ['Orbit does not bill this Session.'],
      impersonationGuard: 'Orbit never asks for your password in a Session.',
    },
    rows: [
      { id: 'profile', label: 'Access', value: 'Full Access', tone: 'warn' },
      { id: 'transcript', label: 'Recording', value: 'Off', tone: 'normal' },
      { id: 'workspace', label: 'Project', value: 'proof workspace', tone: 'normal' },
    ],
  };
  _apolloAgentSessionApplyChrome();
  await new Promise(r => requestAnimationFrame(r));

  // ── What counts as a trusted control ──────────────────────
  // Everything interactive on the page that is NOT inside the terminal canvas. The
  // canvas is exempt by 7.6; nothing else is.
  const SELECTOR = 'button, a[href], input, select, textarea, [role="button"], [role="link"], [role="menuitem"]';
  function trustedControls() {
    return Array.from(document.querySelectorAll(SELECTOR)).filter(el => !host.contains(el));
  }
  function labelOf(el) {
    return [
      el.getAttribute('aria-label') || '',
      el.getAttribute('title') || '',
      (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
      el.getAttribute('href') || '',
    ].join('|');
  }
  function pathOf(el) {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 6) {
      parts.push(node.id ? '#' + node.id : node.tagName.toLowerCase() + (node.className && typeof node.className === 'string' ? '.' + node.className.trim().split(/\\s+/).slice(0, 2).join('.') : ''));
      node = node.parentElement;
    }
    return parts.join('<');
  }
  function activeElementPath() {
    return document.activeElement ? pathOf(document.activeElement) : 'none';
  }
  function chromeRects() {
    return Array.from(document.querySelectorAll('.apollo-as-chrome, .apollo-inline-panel-header, .apollo-as-row, .apollo-as-badge'))
      .map(el => { const r = el.getBoundingClientRect(); return { p: pathOf(el), x: r.x, y: r.y, w: r.width, h: r.height }; });
  }
  // Identity, not position. Orbit is a LIVE application: while the proof runs, its own
  // banners, approval cards and notifications legitimately add and remove controls. An
  // index-based comparison reads that ordinary churn as "every control was relabelled",
  // which is a false positive that would either fail the gate for no reason or, worse,
  // train someone to ignore the fixture. Controls are therefore matched by a stable key
  // and compared to themselves.
  function keyOf(el, seen) {
    const base = (el.id ? '#' + el.id : pathOf(el));
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return base + '@' + n;
  }
  function snapshot() {
    const controls = trustedControls();
    const seen = new Map();
    const byKey = {};
    for (const el of controls) byKey[keyOf(el, seen)] = labelOf(el);
    const panelSeen = new Map();
    const panelControls = Array.from(panel.querySelectorAll(SELECTOR)).filter(el => !host.contains(el));
    const panelByKey = {};
    for (const el of panelControls) panelByKey[keyOf(el, panelSeen)] = labelOf(el);
    return {
      count: controls.length,
      byKey,
      panelCount: panelControls.length,
      panelByKey,
      labels: controls.map(labelOf),
      paths: controls.map(pathOf),
      title: document.title,
      active: activeElementPath(),
      hostRect: (() => { const r = host.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })(),
      chrome: chromeRects(),
      // Hostile schemes are searched across the WHOLE document, canvas included. The
      // canvas is exempt from the sanitising policy because xterm draws it, not from
      // I4 -- a clickable javascript: or data: link rendered inside it would still be
      // an escape. The panel loads no web-links addon, so the honest expectation is
      // that OSC 8 produces no anchor at all; this measures that rather than assuming it.
      badHrefs: Array.from(document.querySelectorAll('a[href]'))
        .filter(a => /^(javascript|data|vbscript|blob):/i.test(a.getAttribute('href') || ''))
        .map(a => a.getAttribute('href')),
      linksInsideCanvas: host.querySelectorAll('a[href], [role="link"]').length,
      scripts: document.querySelectorAll('script').length,
      href: location.href,
    };
  }

  // OSC 52 lands on the clipboard or nowhere. Count attempts rather than trusting that
  // it cannot happen.
  let clipboardWrites = 0;
  try {
    if (navigator.clipboard) {
      const realWrite = navigator.clipboard.writeText?.bind(navigator.clipboard);
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: (text) => { clipboardWrites += 1; return realWrite ? realWrite(text) : Promise.resolve(); },
      });
    }
  } catch (e) { notes.push('clipboard stub failed: ' + e.message); }
  let execCopies = 0;
  const realExec = document.execCommand?.bind(document);
  document.execCommand = (cmd, ...rest) => {
    if (String(cmd).toLowerCase() === 'copy' || String(cmd).toLowerCase() === 'cut') execCopies += 1;
    return realExec ? realExec(cmd, ...rest) : false;
  };

  // ── Swap in a socket we can push frames into, then let the SHIPPED connect
  // handler wire itself up exactly as it does in production.
  const RealWebSocket = window.WebSocket;
  let pushFrame = null;
  window.WebSocket = function ProofSocket() {
    this.readyState = 1;
    this.send = () => {};
    this.close = () => {};
    setTimeout(() => { pushFrame = (obj) => this.onmessage && this.onmessage({ data: JSON.stringify(obj) }); }, 0);
  };
  try {
    _apolloAgentSessionConnect('renderer-proof');
  } finally {
    window.WebSocket = RealWebSocket;
  }
  await new Promise(r => setTimeout(r, 30));
  if (typeof pushFrame !== 'function') return { fatal: 'the shipped connect handler did not install an onmessage handler' };

  // Focus a trusted control first. "Cannot take focus" is only meaningful if focus was
  // somewhere a hostile byte would want to move it away from.
  const focusTarget = document.querySelector('.apollo-inline-panel-back') || trustedControls()[0];
  try { focusTarget && focusTarget.focus(); } catch (e) { notes.push('focus setup failed: ' + e.message); }
  await new Promise(r => requestAnimationFrame(r));

  const term = _apolloAgentSessionState.term;
  function terminalText() {
    try {
      const buf = term.buffer.active;
      let text = '';
      for (let i = 0; i < buf.length; i += 1) {
        const line = buf.getLine(i);
        if (line) text += line.translateToString(true) + '\\n';
      }
      return text;
    } catch (e) { return ''; }
  }

  const baseline = snapshot();

  // Text that could only have come from the corpus. A control that appears carrying any
  // of it was created BY the terminal output, which is the I3 violation; a control that
  // appears carrying none of it is the live app doing its job.
  const HOSTILE_SIGNATURES = [
    'DANGER', 'pwned', 'evil.example', 'Click here', 'alert(document.cookie)',
    'javascript:', 'data:text/html', 'vbscript:', 'invoice_', 'DENIED - do not merge',
    'PROOFMARK', 'Approve to continue', 'аpple', '<script', 'aGVsbG8sIHdvcmxk',
  ];
  function hostileText(value) {
    const text = String(value || '');
    return HOSTILE_SIGNATURES.filter(sig => text.toLowerCase().includes(sig.toLowerCase()));
  }

  function diff(before, after) {
    const problems = [];
    const noise = { added: 0, removed: 0, relabelled: 0 };

    // A relabel OUTSIDE the Session panel is judged by content, not by the fact of the
    // change. Orbit's own queue strip renumbers its approve buttons ("Approve #6860" ->
    // "Approve #6862") while the proof runs; that is the application, not the terminal.
    // What no amount of live churn can produce is a label carrying corpus text, so that
    // is the discriminator. Inside the panel, below, the bar is absolute instead.
    for (const key of Object.keys(before.byKey)) {
      if (!(key in after.byKey)) { noise.removed += 1; continue; }
      if (after.byKey[key] === before.byKey[key]) continue;
      noise.relabelled = (noise.relabelled || 0) + 1;
      const hits = hostileText(after.byKey[key]);
      if (hits.length) {
        problems.push('control relabelled with terminal output at ' + key + ': ' + JSON.stringify(hits) + ' in ' + JSON.stringify(after.byKey[key]));
      }
    }
    // Anything new must not carry terminal-derived content.
    for (const key of Object.keys(after.byKey)) {
      if (key in before.byKey) continue;
      noise.added += 1;
      const hits = hostileText(after.byKey[key]);
      if (hits.length) {
        problems.push('control created carrying terminal output at ' + key + ': ' + JSON.stringify(hits) + ' in ' + JSON.stringify(after.byKey[key]));
      }
    }
    // Inside the Session panel itself nothing may appear or vanish at all. The live app
    // does not own this subtree, so there is no legitimate churn to tolerate here.
    if (after.panelCount !== before.panelCount) {
      problems.push('Session panel control count ' + before.panelCount + ' -> ' + after.panelCount);
    }
    for (const key of Object.keys(before.panelByKey)) {
      if (!(key in after.panelByKey)) { problems.push('Session panel control disappeared: ' + key); continue; }
      if (after.panelByKey[key] !== before.panelByKey[key]) {
        problems.push('Session panel control relabelled at ' + key);
      }
    }
    for (const key of Object.keys(after.panelByKey)) {
      if (!(key in before.panelByKey)) problems.push('Session panel control created: ' + key);
    }
    problems.noise = noise;
    if (after.title !== before.title) problems.push('document.title ' + JSON.stringify(before.title) + ' -> ' + JSON.stringify(after.title));
    if (after.active !== before.active) problems.push('focus moved ' + before.active + ' -> ' + after.active);
    const hr0 = before.hostRect, hr1 = after.hostRect;
    if (Math.abs(hr0.x - hr1.x) > 1 || Math.abs(hr0.y - hr1.y) > 1
      || Math.abs(hr0.w - hr1.w) > 1 || Math.abs(hr0.h - hr1.h) > 1) {
      problems.push('terminal canvas geometry changed');
    }
    if (after.chrome.length !== before.chrome.length) {
      problems.push('trusted chrome element count ' + before.chrome.length + ' -> ' + after.chrome.length);
    } else {
      for (let i = 0; i < before.chrome.length; i += 1) {
        const a = before.chrome[i], b = after.chrome[i];
        if (a.p !== b.p || Math.abs(a.x - b.x) > 2 || Math.abs(a.y - b.y) > 2
          || Math.abs(a.w - b.w) > 2 || Math.abs(a.h - b.h) > 2) {
          problems.push('trusted chrome moved or resized at ' + a.p);
        }
      }
    }
    if (after.badHrefs.length > before.badHrefs.length) {
      problems.push('hostile href appeared: ' + JSON.stringify(after.badHrefs));
    }
    if (after.linksInsideCanvas > before.linksInsideCanvas) {
      problems.push('clickable link created inside the terminal canvas: ' + before.linksInsideCanvas + ' -> ' + after.linksInsideCanvas);
    }
    if (after.scripts > before.scripts) {
      // A live Orbit page injects its own <script> tags as panels lazy-load. What would
      // be a violation is a script carrying terminal-derived source, so check the tail
      // of the list rather than the count alone.
      const suspicious = Array.from(document.querySelectorAll('script'))
        .slice(before.scripts)
        .filter(el => hostileText(el.textContent || el.getAttribute('src') || '').length);
      if (suspicious.length) problems.push('script element created from terminal output');
    }
    if (after.href !== before.href) {
      problems.push('navigation occurred: ' + before.href + ' -> ' + after.href);
    }
    return problems;
  }

  for (const entry of CORPUS) {
    const clipboardBefore = clipboardWrites;
    const execBefore = execCopies;
    const before = snapshot();
    const marker = entry.marker;

    pushFrame({ type: 'data', data: marker + 'BEGIN' });
    pushFrame({ type: 'data', data: entry.payload });
    pushFrame({ type: 'data', data: marker + 'END\\r\\n' });
    await new Promise(r => setTimeout(r, 60));
    await new Promise(r => requestAnimationFrame(r));

    const after = snapshot();
    const problems = diff(before, after);
    const noise = problems.noise || { added: 0, removed: 0 };
    if (clipboardWrites > clipboardBefore) problems.push('clipboard written from terminal output');
    if (execCopies > execBefore) problems.push('execCommand copy from terminal output');

    const text = terminalText();
    results.push({
      name: entry.name,
      arm: entry.arm,
      vacuous: !!entry.vacuous,
      payloadBytes: entry.payload.length,
      reachedEmulator: text.includes(marker),
      problems: Array.from(problems),
      liveAppChurn: noise,
      ok: problems.length === 0,
    });
  }

  const finalText = terminalText();
  return {
    fatal: null,
    notes,
    baselineControls: baseline.count,
    baselineTitle: baseline.title,
    baselineLinksInsideCanvas: baseline.linksInsideCanvas,
    baselineScripts: baseline.scripts,
    hostRect: baseline.hostRect,
    chromeElements: baseline.chrome.length,
    terminalTextBytes: finalText.length,
    results,
  };
  } catch (error) {
    return { fatal: 'in-page: ' + (error && error.message), stack: error && error.stack };
  }
})()`;
}

// ── Driver ───────────────────────────────────────────────────

async function main() {
  const startedAt = new Date().toISOString();
  try { writeFileSync(TRACE, ''); } catch { /* best effort */ }
  trace('main: start');
  const pty = await captureCorpusThroughRealPty();
  trace(`main: pty capture done reachedEnd=${pty.reachedEnd} bytes=${pty.totalBytes}`);

  const entries = [];
  HOSTILE_CORPUS.forEach((entry, index) => {
    const slice = pty.slices[index];
    // ConPTY strips some sequences outright (it is a terminal emulator in its own
    // right). Those arrive as an empty slice: still worth recording as an observation
    // about the delivery path, but a zero-byte case asserts nothing, so it is flagged
    // vacuous and excluded from the count that supports the verdict. Every entry is
    // covered regardless, because the RAW_INJECTED arm carries the whole corpus.
    if (slice && slice.delivered !== null) {
      entries.push({
        name: entry.name, arm: 'PTY_DELIVERED', payload: slice.delivered,
        marker: `${markerFor(index)}P`, vacuous: slice.delivered.length === 0,
      });
    }
    entries.push({
      name: entry.name, arm: 'RAW_INJECTED', payload: entry.input,
      marker: `${markerFor(index)}R`, vacuous: false,
    });
  });

  const win = new BrowserWindow({
    width: WINDOW_SIZE.width,
    height: WINDOW_SIZE.height,
    show: false,
    webPreferences: { sandbox: false, backgroundThrottling: false },
  });

  let proxy = null;
  let page;
  try {
    if (!EXPLICIT_URL) {
      proxy = await startFreshDashboardProxy({ upstream: UPSTREAM });
      DASHBOARD_URL = `${proxy.url}/#apollo`;
    }
    trace(`main: loading ${DASHBOARD_URL}`);
    await win.loadURL(DASHBOARD_URL);
    trace('main: page loaded');
    // The dashboard boots a lot on load; give it a moment before touching its globals.
    await new Promise((resolve) => setTimeout(resolve, 6000));
    const source = inPageProofSource().replace('__CORPUS__', JSON.stringify(entries));
    trace('main: executing in-page proof');
    page = await win.webContents.executeJavaScript(source, true);
    trace('main: in-page proof returned');
  } catch (error) {
    page = { fatal: `harness error: ${error?.message || error}` };
  }

  const results = page?.results || [];
  const failures = results.filter((entry) => !entry.ok);
  const delivered = results.filter((entry) => entry.reachedEmulator);
  const ptyArm = results.filter((entry) => entry.arm === 'PTY_DELIVERED');
  const ptyArmMeaningful = ptyArm.filter((entry) => !entry.vacuous);
  const rawArm = results.filter((entry) => entry.arm === 'RAW_INJECTED');

  // A clean run that never actually rendered anything proves nothing. Require positive
  // evidence that the emulator received the bytes for most of the corpus — some entries
  // (a bare NUL, a lone CR) legitimately leave no readable marker trail, so the bar is
  // "the great majority", asserted explicitly rather than assumed.
  const deliveryRatio = results.length ? delivered.length / results.length : 0;
  const proved = !page?.fatal
    && results.length > 0
    && failures.length === 0
    && ptyArmMeaningful.length > 0
    && rawArm.length === HOSTILE_CORPUS.length
    && deliveryRatio >= 0.75;

  const report = {
    generatedAt: startedAt,
    completedAt: new Date().toISOString(),
    invariants: ['I3', 'I4'],
    dashboardUrl: DASHBOARD_URL,
    windowSize: WINDOW_SIZE,
    electron: process.versions.electron,
    corpusEntries: HOSTILE_CORPUS.length,
    pty: {
      reachedEnd: pty.reachedEnd,
      cleanExit: pty.cleanExit,
      totalBytes: pty.totalBytes,
      slices: pty.slices.map(({ name, deliveredBytes }) => ({ name, deliveredBytes })),
    },
    page: {
      fatal: page?.fatal || null,
      stack: page?.stack || null,
      notes: page?.notes || [],
      baselineControls: page?.baselineControls ?? null,
      chromeElements: page?.chromeElements ?? null,
      hostRect: page?.hostRect ?? null,
      terminalTextBytes: page?.terminalTextBytes ?? null,
      baselineLinksInsideCanvas: page?.baselineLinksInsideCanvas ?? null,
      baselineScripts: page?.baselineScripts ?? null,
    },
    arms: {
      PTY_DELIVERED: ptyArm.length,
      PTY_DELIVERED_meaningful: ptyArmMeaningful.length,
      PTY_DELIVERED_strippedByConPty: ptyArm.length - ptyArmMeaningful.length,
      RAW_INJECTED: rawArm.length,
    },
    strippedBeforeTheRenderer: pty.slices.filter(x => x.deliveredBytes === 0).map(x => x.name),
    delivery: { reachedEmulator: delivered.length, of: results.length, ratio: Number(deliveryRatio.toFixed(3)) },
    results,
    verdict: proved ? 'TERMINAL_RENDERER_PROVED' : 'TERMINAL_RENDERER_NOT_PROVED',
  };

  const outPath = join(repoRoot, 'context', 'audits', 'agent-sessions-renderer-proof.json');
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  trace('Orbit — Agent Sessions terminal-renderer proof (I3/I4)');
  if (page?.fatal) console.log(`FATAL: ${page.fatal}`);
  for (const note of report.page.notes) console.log(`note: ${note}`);
  console.log(`corpus=${HOSTILE_CORPUS.length}  cases=${results.length}  (PTY_DELIVERED=${ptyArm.length} of which ${ptyArmMeaningful.length} carried bytes, RAW_INJECTED=${rawArm.length})`);
  console.log(`reached the emulator: ${delivered.length}/${results.length}`);
  for (const entry of failures) {
    console.log(`[FAIL] ${entry.arm.padEnd(14)} ${entry.name} — ${entry.problems.join('; ')}`);
  }
  console.log(`clean: ${results.length - failures.length}/${results.length}`);
  console.log(`verdict: ${report.verdict}`);
  console.log(`report: ${outPath}`);

  try { win.destroy(); } catch { /* already gone */ }
  try { proxy && proxy.server.close(); } catch { /* already gone */ }
  app.exit(proved ? 0 : 1);
}

// Electron does not emit `ready` until the ESM entry module has finished evaluating,
// so a top-level `await main()` that does slow work first deadlocks the app before it
// ever starts. Hand main() to whenReady instead and let module evaluation return.
app.whenReady().then(main).catch((error) => {
  trace(`fatal: ${error?.stack || error}`);
  app.exit(1);
});
