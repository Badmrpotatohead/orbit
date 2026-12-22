// #8380: render only the Orbit mode chrome in an isolated headless browser.
// The hosted inbox is covered by the separate hidden Electron document test.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from '../../src/managed-child-process.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const browser = process.env.ORBIT_HEADLESS_BROWSER || [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find(existsSync);
assert.ok(browser, 'Set ORBIT_HEADLESS_BROWSER to a Chromium executable');
const temporary = join(root, '.orbit/tmp');
const artifacts = join(root, '.orbit/artifacts/triage-mode-8380');
mkdirSync(temporary, { recursive: true });
mkdirSync(artifacts, { recursive: true });
const fixture = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/mode.css">
<style>html,body{margin:0;height:100%;background:var(--parchment-background);color:var(--parchment-text-high);font-family:Arial,sans-serif}body{display:flex;flex-direction:column;--sidebar-width:48px;--canvas-margin-right:0px}#topbar{height:44px;flex:none;border-bottom:1px solid var(--parchment-border);padding-left:16px;display:flex;align-items:center;gap:12px;font-size:12px}#stage{display:flex;flex:1;min-height:0}#taskbar{height:36px;flex:none;border-top:1px solid var(--parchment-border)}#triage-mode-panel{min-width:0;min-height:0}.material-symbols-outlined{font-family:Arial;font-size:0!important}.material-symbols-outlined:before{content:'◈';font-size:16px}.canvas-zone{display:none}#drawer-backdrop{display:none}</style>
<style>#right-panel-overlay{position:fixed;top:44px;bottom:36px;right:0;width:809px;max-width:60vw;transform:translateX(100%);background:var(--parchment-surface);border-left:1px solid var(--parchment-border);display:flex;align-items:flex-start;padding:16px;box-sizing:border-box}#right-panel-overlay.open{transform:none}@media(min-width:900px){body{--sidebar-width:240px}}</style>
</head><body><div id="topbar">Orbit <button id="coord-mode-btn-triage" class="coord-mode-btn">Triage</button></div><div id="stage"><main class="canvas-zone"></main><main id="triage-mode-panel"></main></div><footer id="taskbar"></footer><div id="drawer-backdrop"></div><aside id="right-panel-overlay">Pipeline</aside><pre id="result" hidden></pre>
<script>
const dark = new URL(location).searchParams.has('dark'); document.documentElement.classList.toggle('dark',dark);
const pipeline = new URL(location).searchParams.has('pipeline'); document.getElementById('right-panel-overlay').classList.toggle('open',pipeline);
let shows=0, hides=0, subscriber; const navigations=[]; const bridgeState={loading:false,canGoBack:false,canGoForward:false,error:null};
window.orbit={triage:{getState:async()=>bridgeState,show:async()=>{shows++;subscriber?.(bridgeState);return bridgeState},hide:async()=>{hides++;return bridgeState},navigate:async options=>{navigations.push(options);return bridgeState},onState:fn=>{subscriber=fn;return()=>{subscriber=null}}}};
window.showMissionControlMode=()=>{};
</script><script src="/mode.js"></script><script>
(async()=>{
enterTriageMode(); await new Promise(r=>setTimeout(r,150)); const idleShows=shows; await new Promise(r=>setTimeout(r,150));
document.getElementById('triage-mode-connect').click(); await new Promise(r=>setTimeout(r,150));
const form=document.querySelector('.triage-mode-shell');const input=document.querySelector('input');
const rect=document.getElementById('triage-mode-view').getBoundingClientRect(); const toolbar=document.querySelector('.triage-mode-toolbar').getBoundingClientRect();
const rail=document.getElementById('right-panel-overlay').getBoundingClientRect(); const availableRight=pipeline?rail.left:innerWidth;
const controls=Array.from(document.querySelectorAll('.triage-mode-actions button')).map(button=>{const r=button.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom}});
const rgb=s=>(s.match(/[0-9.]+/g)||[]).slice(0,3).map(Number); const lum=a=>a.map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4}).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0); const ratio=(a,b)=>(Math.max(lum(a),lum(b))+.05)/(Math.min(lum(a),lum(b))+.05);
const p=document.getElementById('triage-mode-status'), primary=document.getElementById('triage-mode-connect'); const fStyle=getComputedStyle(document.querySelector('.triage-mode-toolbar')); const pStyle=getComputedStyle(p);const bStyle=getComputedStyle(primary);
document.getElementById('result').textContent=JSON.stringify({ok:rect.width>0&&rect.width<=1280&&rect.left===toolbar.left&&rect.right<=availableRight&&rect.bottom<=innerHeight-36&&toolbar.right<=availableRight&&controls.every(r=>r.left>=toolbar.left&&r.right<=availableRight&&r.bottom<=rect.top)&&controls[0].left-toolbar.left<220&&shows===1&&!input&&navigations.some(n=>n.action==='connect'),dark,pipeline,width:innerWidth,shows,idleShows,hides,viewWidth:Math.round(rect.width),horizontalOverflow:document.documentElement.scrollWidth>innerWidth,bodyContrast:ratio(rgb(pStyle.color),rgb(fStyle.backgroundColor)),buttonContrast:ratio(rgb(bStyle.color),rgb(bStyle.backgroundColor))});
})();
</script></body></html>`;
const files = new Map([
  ['/theme.css', ['text/css', 'src/theme-tokens.css']],
  ['/mode.css', ['text/css', 'src/modules/triage-mode.css']],
  ['/mode.js', ['text/javascript', 'src/modules/triage-mode.js']],
]);
const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  const file = files.get(path);
  response.setHeader('Content-Type', file?.[0] || 'text/html');
  response.end(file ? readFileSync(join(root, file[1])) : fixture);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
try {
  for (const dark of [false, true]) for (const [width, pipeline] of [[2763, false], [2763, true], [1920, true], [1440, true], [600, false]]) {
    const profile = mkdtempSync(join(temporary, 'triage-ui-'));
    let stdout = '', stderr = '';
    const label = `${dark ? 'dark' : 'light'}-${width}${pipeline ? '-pipeline' : ''}`;
    try {
      const result = await new Promise((done, fail) => {
        const query = new URLSearchParams({ ...(dark ? { dark: '1' } : {}), ...(pipeline ? { pipeline: '1' } : {}) });
        const child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`, `--window-size=${width},850`, '--virtual-time-budget=3000', '--dump-dom', `--screenshot=${join(artifacts, label + '.png')}`, `http://127.0.0.1:${server.address().port}/?${query}`], { windowsHide: true, stdio: 'pipe' });
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        const timer = setTimeout(() => { child.kill(); fail(new Error('Headless layout fixture did not finish')); }, 30000);
        child.once('error', error => { clearTimeout(timer); fail(error); });
        child.once('exit', code => { clearTimeout(timer); done(code); });
      });
      assert.equal(result, 0, stderr);
      const raw = stdout.match(/<pre id="result" hidden="">([^<]+)<\/pre>/)?.[1];
      assert.ok(raw, 'Headless fixture must publish its layout results');
      const resultData = JSON.parse(raw.replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
      assert.equal(resultData.ok, true, JSON.stringify(resultData));
      assert.equal(resultData.horizontalOverflow, false, JSON.stringify(resultData));
      assert.ok(resultData.bodyContrast >= 4.5, `Body contrast ${resultData.bodyContrast}`);
      assert.ok(resultData.buttonContrast >= 4.5, `Button contrast ${resultData.buttonContrast}`);
      console.log(JSON.stringify({ label, ...resultData }));
    } finally {
      assert.ok(resolve(profile).startsWith(resolve(temporary) + sep));
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
} finally { await new Promise(done => server.close(done)); }
