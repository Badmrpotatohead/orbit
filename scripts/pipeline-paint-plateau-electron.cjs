// Electron side of the Pipeline paint-plateau authority (perf recovery Lane A).
//
// Renders fixture running-state Pipeline DOM (running cards with badge + spin
// glyph, an executing coordinator card, the live dot, a running quick-list dot)
// against the REAL src/dashboard.css in an offscreen window, then measures
// actual paint activity two ways:
//
//   1. Settled paint count — after a settle delay, count `paint` frames over a
//      fixed window. A settled Pipeline whose only "activity" is prompts being
//      in the running state must reach a plateau (≈0 frames).
//   2. Live infinite-animation inventory — document.getAnimations({subtree})
//      filtered to infinite iterations. Running-state affordances must not own
//      any infinite animation.
//
// Sensitivity self-check: the harness then injects the OLD shimmer animation
// (infinite opacity pulse on the running cards' ::before ring) and re-measures.
// The injected shimmer MUST produce continuous paint frames — proving the
// instrument can fail — otherwise the whole run is invalid. This is what keeps
// the authority a runtime measurement rather than a CSS source-shape check.

const { app, BrowserWindow } = require('electron');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const outputPath = process.env.PAINT_PLATEAU_OUTPUT
  || path.join(root, '.orbit', 'tmp', 'pipeline-paint-plateau.json');
const SETTLE_MS = Number(process.env.PAINT_PLATEAU_SETTLE_MS) || 1500;
const WINDOW_MS = Number(process.env.PAINT_PLATEAU_WINDOW_MS) || 5000;
const MAX_SETTLED_PAINTS = Number(process.env.PAINT_PLATEAU_MAX_SETTLED_PAINTS) || 3;
const MIN_SENSITIVITY_PAINTS = Number(process.env.PAINT_PLATEAU_MIN_SENSITIVITY_PAINTS) || 10;

const cssUrl = pathToFileURL(path.join(root, 'src', 'dashboard.css')).href;
const fixtureHtml = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${cssUrl}">
<style>body { background: #111; margin: 0; padding: 20px; }</style>
</head><body>
<div id="fixture-root">
  <div class="rp-pipeline-header"><span class="rp-live-dot"></span><span id="rp-pipeline-live-label">Live</span></div>
  ${[1, 2, 3, 4].map(n => `
  <article class="rp-pipeline-card rp-running" data-render-key="queue:${n}">
    <span class="material-symbols-outlined spin">sync</span>
    <span class="rp-badge rp-badge-running">running</span>
    <div>Prompt #${6600 + n} — fixture running card</div>
  </article>`).join('')}
  <article class="rp-coordinator-card rp-coord-executing">
    <span class="rp-badge rp-badge-executing">executing</span>
    <div>Coordinator fixture</div>
  </article>
  <div class="rp-ql-status-running"><span class="rp-ql-dot"></span> quick-list running</div>
</div>
</body></html>`;

const INVENTORY_SCRIPT = `(() => {
  const anims = document.getAnimations({ subtree: true }) || [];
  return anims
    .map(a => {
      const timing = a.effect && a.effect.getTiming ? a.effect.getTiming() : {};
      const target = a.effect && a.effect.target ? a.effect.target : null;
      return {
        name: a.animationName || (a.id || 'unnamed'),
        iterations: timing.iterations === Infinity ? 'infinite' : timing.iterations,
        playState: a.playState,
        target: target ? String(target.className || target.tagName || '') : '(pseudo)',
      };
    })
    .filter(a => a.iterations === 'infinite' && a.playState === 'running');
})()`;

const SHIMMER_INJECT_SCRIPT = `(() => {
  const style = document.createElement('style');
  style.textContent = [
    '.rp-pipeline-card.rp-running { position: relative; }',
    '.rp-pipeline-card.rp-running::before {',
    "  content: ''; position: absolute; inset: -1px; border-radius: inherit; pointer-events: none;",
    '  border: 1px solid rgba(245,158,11,0.55); opacity: 0;',
    '  animation: rp-shimmer-authority-probe 0.6s ease-in-out infinite;',
    '}',
    '@keyframes rp-shimmer-authority-probe { 0%, 100% { opacity: 0; } 50% { opacity: 1; } }',
  ].join('\\n');
  document.head.appendChild(style);
  return true;
})()`;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function countPaints(webContents, windowMs) {
  return new Promise(resolve => {
    let paints = 0;
    const onPaint = () => { paints += 1; };
    webContents.on('paint', onPaint);
    webContents.invalidate();
    setTimeout(() => {
      webContents.removeListener('paint', onPaint);
      resolve(paints);
    }, windowMs);
  });
}

async function main() {
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 900,
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setFrameRate(60);
  // A data: URL cannot link a file:// stylesheet (local-resource block), so the
  // fixture is written to disk and loaded as a file:// page.
  const fixturePath = path.join(root, '.orbit', 'tmp', 'pipeline-paint-plateau-fixture.html');
  mkdirSync(path.dirname(fixturePath), { recursive: true });
  writeFileSync(fixturePath, fixtureHtml, 'utf8');
  await win.loadFile(fixturePath);
  await sleep(SETTLE_MS);

  const infiniteAnimations = await win.webContents.executeJavaScript(INVENTORY_SCRIPT);
  // The invalidate() inside countPaints forces one repaint, so a perfectly
  // settled surface still reports 1 frame; the threshold absorbs it.
  const settledPaints = await countPaints(win.webContents, WINDOW_MS);

  await win.webContents.executeJavaScript(SHIMMER_INJECT_SCRIPT);
  await sleep(250);
  const sensitivityPaints = await countPaints(win.webContents, WINDOW_MS);
  const sensitivityAnimations = await win.webContents.executeJavaScript(INVENTORY_SCRIPT);

  const result = {
    schemaVersion: 1,
    authorityKind: 'pipeline-paint-plateau',
    settleMs: SETTLE_MS,
    windowMs: WINDOW_MS,
    maxSettledPaints: MAX_SETTLED_PAINTS,
    minSensitivityPaints: MIN_SENSITIVITY_PAINTS,
    settledPaints,
    infiniteAnimations,
    sensitivityPaints,
    sensitivityAnimationCount: sensitivityAnimations.length,
    instrumentValid: sensitivityPaints >= MIN_SENSITIVITY_PAINTS && sensitivityAnimations.length > 0,
    plateau: settledPaints <= MAX_SETTLED_PAINTS && infiniteAnimations.length === 0,
  };
  result.pass = result.instrumentValid && result.plateau;

  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  // eslint-disable-next-line no-console
  console.log(`[paint-plateau] ${JSON.stringify(result)}`);
  app.exit(result.pass ? 0 : 1);
}

app.whenReady().then(main).catch(err => {
  // eslint-disable-next-line no-console
  console.error('[paint-plateau] harness error:', err && err.stack ? err.stack : err);
  try {
    mkdirSync(path.dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify({ pass: false, error: String(err && err.message || err) }, null, 2)}\n`, 'utf8');
  } catch { /* best effort */ }
  app.exit(2);
});
