// scripts/test-mobile-ship.mjs
// Focused QA harness for Mobile PWA #2970a: shared primitives (_mobileSubHeader,
// _mobileBottomSheet), the Git/Deploy sub-view (real status + functional
// pull/push), and the read-only legacy Builds history cutover.
//
// Standalone from test-mobile-projects.mjs (which exercises the list/detail
// mount path). Uses a robust explicit mount so it does not depend on the
// MutationObserver timing race that can flake on Windows/jsdom.
//
// Run: node scripts/test-mobile-ship.mjs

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
function jsonResp(body, status = 200) { return { ok: status >= 200 && status < 300, status, json: async () => body }; }
function fire(win, el, type = 'click') {
  const ev = new win.Event(type, { bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
}

async function makeEnv(fetchImpl) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    // ?mobile=1 forces the shell's layout gate to 'mobile' (jsdom defaults to a
    // desktop viewport width, which would otherwise unmount the shell).
    url: 'http://localhost/?mobile=1', runScripts: 'dangerously', pretendToBeVisual: true,
  });
  const win = dom.window;
  win.matchMedia = (q) => ({ matches: /max-width/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  win.requestAnimationFrame = (fn) => win.setTimeout(() => fn(Date.now()), 0);
  win.cancelAnimationFrame = (id) => win.clearTimeout(id);
  win.projColor = (slug) => ({ orbit: '#2E5DA8', danceos: '#7C4A8E' }[slug] || '#6B7280');
  win.rpPipelineRelativeTime = () => '2m ago';
  win._rpPipelineData = [];
  const toasts = [];
  win.showToast = (msg, type) => { toasts.push({ msg, type }); };
  win.__toasts = toasts;
  win.fetch = fetchImpl || (async () => jsonResp({}, 500));

  win.eval(readFileSync(join(ROOT, 'src/modules/mobile-shell.js'), 'utf8'));
  win.eval(readFileSync(join(ROOT, 'src/modules/mobile-projects.js'), 'utf8'));

  win.document.body.classList.add('is-web-tunnel');
  // ?mobile=1 in the URL makes the layout gate resolve to 'mobile', so evaluate()
  // mounts and (unlike a bare mount()) stays mounted after the deferred init tick.
  win.MobileShell.evaluate();
  win.MobileShell.switchTab('projects');
  await flush(); await flush();
  return { win, toasts };
}

async function run() {
  console.log('mobile #2970a — Ship/Git/Builds harness\n');

  // ── Shared primitives ────────────────────────────────────────────────
  console.log('Shared primitives:');
  {
    const { win } = await makeEnv(async () => jsonResp({ projects: [{ slug: 'orbit', display_name: 'Orbit' }] }));
    const T = win.MobileProjects.__test;
    T.injectProjects([{ slug: 'orbit', display_name: 'Orbit' }], 'ready');

    const hdr = T.mobileSubHeader('orbit', 'Git · Deploy', 'main · clean', '');
    check('_mobileSubHeader renders project-color band', /background:#2E5DA8/.test(hdr) && /ob-pj-subhdr/.test(hdr));
    check('_mobileSubHeader renders back button + title + subtitle',
      /data-ob-pj-subback/.test(hdr) && /Git · Deploy/.test(hdr) && /main · clean/.test(hdr));

    // Bottom sheet open + close + onClose callback.
    let closed = false;
    const sheet = T.mobileBottomSheet('<span>Hello</span>', '<div data-x="1">Body</div>', () => { closed = true; });
    check('_mobileBottomSheet appends scrim + sheet to shell root',
      !!win.document.querySelector('[data-ob-pj-sheet-scrim]') && /Body/.test(win.document.querySelector('.ob-pj-sheet2-body').innerHTML));
    sheet.close();
    check('_mobileBottomSheet close() removes overlay and fires onClose',
      !win.document.querySelector('[data-ob-pj-sheet-scrim]') && closed === true);

    // × button closes.
    const sheet2 = T.mobileBottomSheet('<b>t</b>', '<p>c</p>', null);
    const x = sheet2.el.querySelector('[data-ob-pj-sheet-close]');
    fire(win, x);
    check('_mobileBottomSheet × button closes the sheet', !win.document.querySelector('[data-ob-pj-sheet-scrim]'));
  }

  // ── Git/Deploy sub-view ──────────────────────────────────────────────
  console.log('\nGit/Deploy sub-view:');
  {
    const { win } = await makeEnv(async () => jsonResp({}, 404));
    const T = win.MobileProjects.__test;
    T.injectProjects([{ slug: 'orbit', display_name: 'Orbit' }], 'ready');
    T.setActive('orbit', 'git');
    // status object now drives the card.
    T.surf.git.slug = 'orbit';
    T.surf.git.status = { isRepo: true, branch: 'master', dirty: true, ahead: 2, behind: 1 };
    T.surf.git.commits = [{ hash: 'abcdef1234', shortHash: 'abcdef1', message: 'wire builds UI', author: 'Sivant', date: '2026-06-01T12:00:00Z' }];
    T.surf.git.deploys = [];
    T.surf.git.state = 'ready';
    const g = T.gitBodyHtml();
    check('git body renders the _mobileSubHeader band', /ob-pj-subhdr/.test(g) && /Git · Deploy/.test(g));
    check('git body shows real branch + ahead/behind from status', /master/.test(g) && />2</.test(g) && />1</.test(g));
    check('git body shows dirty badge when status.dirty', /dirty/.test(g));
    check('git body renders functional Pull/Push (not disabled desktop-only)',
      /data-ob-pj-git-pull/.test(g) && /data-ob-pj-git-push/.test(g) && !/Git operations only available on Desktop/.test(g));
    check('git body renders commit from /git log message field', /wire builds UI/.test(g) && /abcdef1/.test(g));
    check('deploy trigger stays Desktop-only (never faked)', /Deploy management only available on Desktop/.test(g) && /disabled/.test(g));

    // Pull op surfaces an error inline (never swallowed) on POST failure.
    let pulled = false;
    win.fetch = async (url, opts) => {
      if (opts && opts.method === 'POST' && /\/git\/orbit\/pull/.test(url)) { pulled = true; return jsonResp({ error: 'pull failed: conflicts' }, 500); }
      return jsonResp({}, 404);
    };
    win.MobileProjects.__test; // noop
    // Drive _gitOp via the wired button path: call exported handler indirectly.
    T.surf.git.opBusy = false;
    // Simulate the click handler calling _gitOp by invoking through DOM.
    const content = win.document.getElementById('ob-content');
    content.innerHTML = '<div class="ob-pj-detail">' + T.gitBodyHtml() + '</div>';
    const pullBtn = content.querySelector('[data-ob-pj-git-pull]');
    fire(win, pullBtn);
    await flush(); await flush();
    check('git Pull POSTs /git/:slug/pull', pulled === true);
    check('git Pull failure surfaces inline error (not swallowed)',
      /Pull failed/.test(T.gitBodyHtml()));
  }

  // ── Read-only legacy Builds sub-view ─────────────────────────────────
  console.log('\nRead-only Builds history:');
  {
    const { win } = await makeEnv(async () => jsonResp({ builds: [] }));
    const T = win.MobileProjects.__test;
    win.App = { user: { can: (p) => p === 'build' } };
    T.injectProjects([{ slug: 'orbit', display_name: 'Orbit' }], 'ready');
    T.setActive('orbit', 'builds');
    T.injectBuilds('orbit', [{ id: 1, target: 'android-release-aab', exit_code: 0, started_at: '2026-06-01T10:00:00Z', ended_at: '2026-06-01T10:10:00Z', duration_ms: 600000 }], 'ready');
    const b = T.buildsBodyHtml();
    check('builds body renders the _mobileSubHeader band', /ob-pj-subhdr/.test(b) && /Builds/.test(b));
    check('builds body retains historical rows', /build #1/.test(b) && /Completed/.test(b));
    check('builds body points release actions to Dispatch', /Read-only build history/.test(b) && /Release actions moved to Dispatch/.test(b));
    check('builds body exposes no legacy build, ship, or cancel control',
      !/data-ob-pj-build-trigger|data-ob-pj-build-cancel|Build &amp; Ship/.test(b));
    check('legacy ship-build action is not publicly exported',
      typeof win.MobileProjects.openShipBuildModal === 'undefined' && typeof T.openShipBuildModal === 'undefined');
  }

  console.log(`\n${'-'.repeat(48)}`);
  console.log(`PASS ${pass} · FAIL ${fail}`);
  if (fail) { console.log('Failed:'); failures.forEach(f => console.log('  - ' + f)); }
  process.exit(fail ? 1 : 0);
}

run().catch(e => { console.error('Harness crashed:', e); process.exit(2); });
