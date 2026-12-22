// ============================================================
// Orbit — export the Agent Sessions design bundle to STATIC references
// ============================================================
// Sweep's reference lane needs Design HTML it can read from disk. The design
// handoff is a runtime React prototype (`Apollo Agent Chat.html` + ten .jsx files
// compiled in the browser by Babel Standalone), which Sweep's reference-input
// contract disqualifies — so `verdict.json` has said
// `needs-references: No local Design HTML reference files were found` since the
// map was written, and every visual comparison for these surfaces has never run.
//
// This script closes that. It loads the prototype for real, drives the
// "Prototype states" pill to each surface state, and writes a self-contained
// static HTML snapshot per surface: stylesheets inlined, every <script> removed,
// the prototype's own state pill removed, and a `data-surface` / `data-state`
// pair on the root so Sweep's discovery names the candidate the same way the
// surface map does.
//
// WHAT IT IS NOT. These are exports of the DESIGN, not of Orbit. Where the
// prototype shows something Orbit deliberately does not ship — Project Access,
// "Your normal CLI configuration", the permission posture pill, "Allow for this
// chat" — that is recorded in the manifest as an expected exclusion, so a
// comparison reads their absence as conformance rather than as a diff. The
// reverse case is recorded too: Orbit ships honest additions the design bundle
// has no screen for (recording preferences, the channel choice), and their
// presence is expected as well.
//
// RUN IT:
//   node scripts/export-design-references.mjs            (re-spawns under Electron)
//   node scripts/export-design-references.mjs --check    (verify, write nothing)
//
// It needs no network for the prototype's own assets, but the prototype's font
// <link> stays in the export exactly as the design has it.
//
// Output: context/reference-screens/agent-sessions/<surface-id>.html
//         context/reference-screens/agent-sessions/manifest.json

import { spawnSync } from '../src/managed-child-process.js';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const BUNDLE = join(repoRoot, 'context', 'design-references', 'design_handoff_agent_sessions');
const OUT_DIR = join(repoRoot, 'context', 'reference-screens', 'agent-sessions');
const PROTOTYPE = 'Apollo Agent Chat.html';
const VIEWPORT = { width: 1440, height: 900 };

// ── Re-spawn under Electron ───────────────────────────────────────────────────
// This needs a real renderer (Babel compiles the prototype in the browser), and
// Orbit already ships Electron. Adding a headless-browser dependency for one
// export script would change node_modules, which is a thing this repo counts.
if (!process.versions.electron) {
  const electronBin = process.platform === 'win32'
    ? join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
    : join(repoRoot, 'node_modules', '.bin', 'electron');
  const result = spawnSync(electronBin, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    cwd: repoRoot,
    env: { ...process.env },
    stdio: 'inherit',
    windowsHide: process.platform === 'win32',
  });
  process.exit(result.error ? 1 : (result.status ?? 1));
}

const { app, BrowserWindow } = await import('electron');

// ── The surfaces ──────────────────────────────────────────────────────────────
//
// `id` matches the surface id in .sweep/surfaces.cjs after the `agent-sessions.`
// prefix, and therefore matches its `mockupFile`. `screen` is the label on the
// prototype's own Screen pill — the export drives the real control rather than
// reaching into React state, so a state the pill cannot reach is a state this
// script cannot claim to have exported.
const SURFACES = [
  {
    id: 'home-capacity',
    screen: 'At cap',
    label: 'Sessions list · at capacity',
    scopeHint: '.as-window',
  },
  {
    id: 'setup',
    screen: 'New chat',
    label: 'New chat sheet · nothing chosen',
    scopeHint: '[data-proto-modal]',
    note: 'Scoped to the sheet itself. `new-chat-sheet` is the same state framed as the modal over the window.',
  },
  {
    id: 'new-chat-sheet',
    screen: 'New chat',
    label: 'New chat · centred modal over the window',
    scopeHint: '.as-window',
    note: 'Since #7052 the sheet IS a modal over the previous screen; this reference is what that has to look like.',
  },
  {
    id: 'preferences',
    screen: 'Agents',
    label: 'Preferences · Agent sessions',
    scopeHint: '.as-window',
    expectedExtra: ['recording-preferences'],
    note: 'The design bundle has no recording-preferences screen; Orbit ships one (#7000, audit-028). Its presence is an expected extra, not a diff.',
  },
  {
    id: 'history-never-recorded',
    screen: 'History',
    label: 'History · transcripts',
    scopeHint: '.as-window',
  },
  {
    id: 'outcome-matrix',
    screen: 'Refusal',
    label: 'Refusal — one of the four outcome tones',
    scopeHint: '.as-window',
    note: 'The prototype shows one outcome at a time; Orbit’s surface renders the matrix. This reference is the refusal tone.',
  },
  {
    id: 'return-matrix',
    // The pill has a button per grade. "Restored", "Read-only" and "Nothing
    // recorded" all blank the prototype (its own defect, recorded in audit-037);
    // the export tries each in the design's own order and uses the first that
    // actually renders, rather than writing an empty file and calling it a
    // reference.
    screen: ['Restored', 'Read-only', 'Nothing recorded', 'Deleted'],
    label: 'Return · one of the four grades',
    scopeHint: '.as-window',
    note: 'One of four grades; the prototype has a screen per grade and the map has one surface for all four.',
  },
  {
    id: 'pipeline-matrix',
    screen: 'Approve',
    label: 'Pipeline candidate · approval sheet',
    scopeHint: '.as-window',
  },
  {
    id: 'sidebar-apollo-view',
    screen: 'Agent chat',
    label: 'The one sidebar, in the chat view',
    scopeHint: '[data-proto-sidebar]',
  },
  {
    id: 'chat-session',
    screen: 'Agent chat',
    label: 'A live turn — tool cards and an approval card',
    scopeHint: '.as-window',
  },
];

// ── What the prototype shows that Orbit must NOT ─────────────────────────────
//
// Every one of these is a recorded product decision, not an oversight. A
// comparison that flagged their absence would be reporting the spec as a defect.
const EXPECTED_EXCLUSIONS = [
  {
    id: 'project-access',
    shows: 'Project Access, as a selectable access profile',
    orbit: 'Full Access only, with the reason stated',
    because: 'ui-spec-v2 §3.1; recorded-outcomes.js PROJECT_ACCESS: NOT_PROVED',
    marker: 'Project Access',
  },
  {
    id: 'normal-cli-configuration',
    shows: '"Your normal CLI configuration" as a selectable configuration',
    orbit: 'Isolated Session configuration only, with the reason stated',
    because: 'spec v0.4 amendment-001',
    marker: 'Your normal CLI configuration',
  },
  {
    id: 'permission-posture',
    shows: 'A posture chip in the composer (Ask each time / Auto-review / Don’t ask me)',
    orbit: 'No posture control anywhere',
    because: 'audit-022 — Orbit holds no permission policy; permission-posture.js was deleted',
    marker: 'Auto-review',
  },
  {
    id: 'allow-for-this-chat',
    shows: '"Allow for this chat" as a third answer on the approval card',
    orbit: 'Allow / No, and no way to record an answer for later',
    because: 'audit-022 — DECISIONS.ALLOW_FOR_SESSION was deleted',
    marker: 'Allow for this chat',
  },
  {
    id: 'raw-output-toggle',
    shows: 'A "Raw output" toggle in the chat header',
    orbit: 'No toggle on the conversation channel',
    because: 'audit-020 §5 — a structured Session has no byte channel; the toggle would show an empty canvas',
    marker: 'Raw output',
  },
];

// ── A static file server over the bundle ─────────────────────────────────────
// Babel Standalone fetches the .jsx files, and fetch() over file:// is blocked,
// so the prototype has to be served rather than opened.
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.jsx': 'text/babel; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

function startBundleServer() {
  const server = createServer((req, res) => {
    const name = decodeURIComponent(String(req.url || '/').split('?')[0].replace(/^\/+/, '')) || PROTOTYPE;
    if (name.includes('..')) { res.writeHead(400); res.end('no'); return; }
    const file = join(BUNDLE, name);
    if (!existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[extname(name).toLowerCase()] || 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// ── In-page: drive the pill, then serialise ──────────────────────────────────
// One function body, serialised into the page. No backticks anywhere in it.

const DRIVE = String.raw`(async (screenLabel) => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const settle = async (n) => { for (let i = 0; i < (n || 3); i++) await new Promise(r => requestAnimationFrame(r)); };

  // Open the prototype's own state pill and click the labelled button, exactly as
  // a designer would. Reaching into React state instead would let this script
  // claim a state the pill cannot actually produce.
  const openPill = () => {
    const opener = [...document.querySelectorAll('button')]
      .find(b => b.textContent.trim() === 'Prototype states');
    if (opener) { opener.click(); return true; }
    return !!document.querySelector('.pctl');
  };
  if (!openPill()) return { error: 'the Prototype states pill was not found' };
  await settle(4);

  const button = [...document.querySelectorAll('.pctl button')]
    .find(b => b.textContent.trim() === screenLabel);
  if (!button) {
    return { error: 'no Screen button labelled ' + JSON.stringify(screenLabel)
      + '; available: ' + [...document.querySelectorAll('.pctl button')].map(b => b.textContent.trim()).join(' | ') };
  }
  button.click();
  await settle(6);
  await sleep(350);
  await settle(4);
  if (document.fonts && document.fonts.ready) { try { await document.fonts.ready; } catch (e) { /* fonts are cosmetic */ } };
  return { ok: true, active: button.getAttribute('data-on') === '1' };
})`;

const SERIALISE = String.raw`(async (info) => {
  const cssTexts = [];
  // Inline every stylesheet the prototype links locally. The Google Fonts link is
  // left as a link on purpose: it is what the design itself declares, and Sweep's
  // mockup renderer waits on document.fonts.ready.
  for (const link of [...document.querySelectorAll('link[rel="stylesheet"]')]) {
    const href = link.getAttribute('href') || '';
    if (/^https?:/i.test(href)) continue;
    try {
      const res = await fetch(href);
      cssTexts.push('/* ' + href + ' */\n' + await res.text());
    } catch (e) {
      return { error: 'could not inline ' + href + ': ' + String(e && e.message || e) };
    }
  }
  for (const style of [...document.querySelectorAll('style')]) cssTexts.push(style.textContent || '');

  // Work on a clone so the live prototype is never mutated between exports.
  const doc = document.documentElement.cloneNode(true);

  // Prototype chrome is not design. The state pill and its row go.
  for (const node of [...doc.querySelectorAll('.pctl, .pctl-close')]) {
    const row = node.closest('div');
    if (row && row.parentElement) row.parentElement.removeChild(row); else node.remove();
  }
  for (const b of [...doc.querySelectorAll('button')]) {
    if (b.textContent.trim() === 'Prototype states') {
      const holder = b.parentElement && b.parentElement.parentElement;
      if (holder) holder.remove(); else b.remove();
    }
  }
  // Every script goes: a reference is static by contract.
  for (const s of [...doc.querySelectorAll('script')]) s.remove();
  for (const l of [...doc.querySelectorAll('link[rel="stylesheet"]')]) {
    if (!/^https?:/i.test(l.getAttribute('href') || '')) l.remove();
  }

  const head = doc.querySelector('head');
  const style = document.createElement('style');
  style.textContent = cssTexts.join('\n\n');
  head.appendChild(style);

  // Sweep's discovery names a candidate from data-surface + data-state, so the
  // exported file declares the same identity the surface map uses.
  const root = doc.querySelector('#root') || doc.querySelector('body');
  root.setAttribute('data-surface', 'agent-sessions');
  root.setAttribute('data-state', info.id);
  root.setAttribute('data-reference-label', info.label);

  const title = doc.querySelector('title');
  if (title) title.textContent = 'Orbit design reference — agent-sessions.' + info.id;

  // What the prototype is actually showing, recorded rather than assumed: the
  // manifest's exclusion list is only worth anything if it says which markers
  // were really on screen in this export.
  const text = (doc.querySelector('body') || doc).textContent || '';
  const present = info.exclusionMarkers.filter(m => text.indexOf(m) >= 0);

  const scoped = info.scopeHint ? !!doc.querySelector(info.scopeHint) : false;
  return {
    ok: true,
    html: '<!doctype html>\n' + doc.outerHTML,
    exclusionsPresent: present,
    scopeResolved: scoped,
    bodyChars: text.length,
  };
})`;

// ── Main ─────────────────────────────────────────────────────────────────────

const CHECK_ONLY = process.argv.includes('--check');

async function main() {
  const missing = [PROTOTYPE, 'tokens.css', 'apollo.css'].filter((f) => !existsSync(join(BUNDLE, f)));
  if (missing.length) {
    console.error(`[export-design-references] missing from the bundle: ${missing.join(', ')}`);
    app.exit(1);
    return;
  }

  const { server, port } = await startBundleServer();
  const url = `http://127.0.0.1:${port}/${encodeURIComponent(PROTOTYPE)}`;
  console.log(`[export-design-references] serving the design bundle at ${url}`);

  const win = new BrowserWindow({
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: false },
  });

  const records = [];
  let failed = 0;

  // Every surface gets a FRESH load. The prototype is a React app driven through
  // its own controls, and a state that throws unmounts the tree — without a reload
  // the first bad state would silently take every state after it down with it, and
  // this script would report "the pill was not found" for screens that are fine.
  const bootPrototype = async () => {
    await win.loadURL(url);
    await win.webContents.executeJavaScript(String.raw`(async () => {
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const root = document.getElementById('root');
        if (root && root.children.length) return true;
        await new Promise(r => setTimeout(r, 200));
      }
      throw new Error('the prototype never rendered into #root within 60s');
    })()`, true);
  };

  try {
    await bootPrototype();
    console.log('[export-design-references] prototype rendered');

    if (!CHECK_ONLY) mkdirSync(OUT_DIR, { recursive: true });

    for (const surface of SURFACES) {
      const candidates = Array.isArray(surface.screen) ? surface.screen : [surface.screen];
      const info = {
        id: surface.id,
        label: surface.label,
        scopeHint: surface.scopeHint || null,
        exclusionMarkers: EXPECTED_EXCLUSIONS.map((e) => e.marker),
      };
      let out = null;
      let usedScreen = null;
      const attempts = [];

      for (const screen of candidates) {
        await bootPrototype();
        const driven = await win.webContents.executeJavaScript(`(${DRIVE})(${JSON.stringify(screen)})`, true);
        if (driven?.error) { attempts.push({ screen, reason: driven.error }); continue; }
        const serialised = await win.webContents.executeJavaScript(`(${SERIALISE})(${JSON.stringify(info)})`, true);
        if (serialised?.error) { attempts.push({ screen, reason: serialised.error }); continue; }
        // A snapshot that serialised almost nothing is a failure that would
        // otherwise ship as a passing empty reference.
        if (!serialised.html || serialised.html.length < 4000 || serialised.bodyChars < 200) {
          attempts.push({
            screen,
            reason: `the prototype rendered nothing for this state (html=${serialised.html ? serialised.html.length : 0} chars, text=${serialised.bodyChars})`,
          });
          continue;
        }
        if (serialised.html.includes('<script')) {
          attempts.push({ screen, reason: 'a script survived serialisation; a reference must be static' });
          continue;
        }
        out = serialised;
        usedScreen = screen;
        break;
      }

      if (!out) {
        const reason = attempts.map((a) => `${a.screen}: ${a.reason}`).join(' | ') || 'no candidate screen produced a render';
        console.error(`[export-design-references] ${surface.id}: ${reason}`);
        records.push({ id: surface.id, status: 'failed', reason, attempts });
        failed += 1;
        continue;
      }

      const file = join(OUT_DIR, `${surface.id}.html`);
      if (!CHECK_ONLY) writeFileSync(file, out.html, 'utf8');
      records.push({
        id: surface.id,
        sweepSurfaceId: `agent-sessions.${surface.id}`,
        status: 'exported',
        label: surface.label,
        prototypeScreen: usedScreen,
        // Recorded so a reader can see the design's own first choice was tried.
        prototypeScreenAttempts: attempts.length ? attempts : undefined,
        file: `context/reference-screens/agent-sessions/${surface.id}.html`,
        bytes: Buffer.byteLength(out.html, 'utf8'),
        textChars: out.bodyChars,
        scopeHint: surface.scopeHint || null,
        scopeResolved: out.scopeResolved,
        // The spec-forbidden elements THIS export actually contains. Sweep must
        // treat their absence in Orbit as expected.
        expectedExclusionsPresent: EXPECTED_EXCLUSIONS
          .filter((e) => out.exclusionsPresent.includes(e.marker))
          .map((e) => e.id),
        expectedExtraInOrbit: surface.expectedExtra || [],
        note: surface.note || null,
      });
      console.log(`[export-design-references] ${surface.id}: ${Buffer.byteLength(out.html, 'utf8')} bytes`
        + (usedScreen !== candidates[0] ? `  [fell back to "${usedScreen}"]` : '')
        + (out.exclusionsPresent.length ? `  (shows: ${out.exclusionsPresent.join(', ')})` : ''));
    }
  } catch (error) {
    console.error(`[export-design-references] FATAL: ${error?.message || error}`);
    failed += 1;
  }

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    generator: 'scripts/export-design-references.mjs',
    source: {
      bundle: 'context/design-references/design_handoff_agent_sessions',
      prototype: PROTOTYPE,
      note: 'The bundle is a runtime React prototype. These files are static snapshots of it, driven through its own "Prototype states" pill.',
    },
    viewport: VIEWPORT,
    electron: process.versions.electron,
    // Read this before reading a diff. Every entry is a recorded decision that
    // makes the design and the shipped surface differ ON PURPOSE.
    expectedExclusions: EXPECTED_EXCLUSIONS,
    expectedExtras: [
      {
        id: 'recording-preferences',
        orbit: 'Preferences shows a global recording default and a per-project list',
        design: 'The bundle has no recording screen at all',
        because: 'ui-spec v2 §3.3b, shipped in #7000, recorded in audit-028',
      },
      {
        id: 'channel-choice',
        orbit: 'The New chat sheet offers Conversation vs Terminal',
        design: 'The bundle predates the structured/PTY split',
        because: 'audit-018',
      },
      {
        id: 'stop-recording',
        orbit: 'A Stop recording action in the session header',
        design: 'Not in the bundle',
        because: 'ui-spec v2 §3.3b item 1',
      },
    ],
    surfaces: records,
    summary: {
      total: SURFACES.length,
      exported: records.filter((r) => r.status === 'exported').length,
      failed: records.filter((r) => r.status === 'failed').length,
    },
  };

  if (!CHECK_ONLY) {
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(join(OUT_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }

  console.log(`[export-design-references] exported ${manifest.summary.exported}/${manifest.summary.total}`
    + (manifest.summary.failed ? `, ${manifest.summary.failed} failed` : ''));
  if (!CHECK_ONLY) {
    console.log(`[export-design-references] manifest: ${join(OUT_DIR, 'manifest.json')}`);
    const written = readdirSync(OUT_DIR).filter((f) => f.endsWith('.html'));
    console.log(`[export-design-references] ${written.length} reference file(s) in ${OUT_DIR}`);
  }

  try { win.destroy(); } catch { /* already gone */ }
  try { server.close(); } catch { /* already gone */ }
  app.exit(failed ? 1 : 0);
}

app.whenReady().then(main).catch((error) => {
  console.error(`[export-design-references] FATAL: ${error?.stack || error}`);
  app.exit(1);
});
