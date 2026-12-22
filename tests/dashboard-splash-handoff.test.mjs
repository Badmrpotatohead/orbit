import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const root = process.cwd();
const mainSource = readFileSync(join(root, 'electron', 'main.js'), 'utf8');
const startupWindowControllerSource = readFileSync(join(root, 'electron', 'startup-window-controller.js'), 'utf8');
const dashboardSource = readFileSync(join(root, 'src', 'dashboard.html'), 'utf8');

describe('desktop dashboard splash handoff', () => {
  it('does not release the dashboard from the shell-paint watchdog', () => {
    const watchdogStart = dashboardSource.indexOf('function startDashboardReadyWatchdog()');
    assert.notEqual(watchdogStart, -1, 'dashboard watchdog should exist');
    const watchdogEnd = dashboardSource.indexOf('\nasync function init()', watchdogStart);
    assert.notEqual(watchdogEnd, -1, 'dashboard watchdog should be bounded by init');
    const watchdogBody = dashboardSource.slice(watchdogStart, watchdogEnd);

    assert.match(watchdogBody, /keeping dashboard hidden until dashboard-ready/);
    assert.doesNotMatch(watchdogBody, /markDashboardReadyAfterPaint\(/);
    assert.doesNotMatch(watchdogBody, /window\.orbit\.dashboardReady/);
  });

  it('forces dashboard body opacity on ready marker', () => {
    const markerStart = dashboardSource.indexOf('async function markDashboardReadyAfterPaint(reason)');
    assert.notEqual(markerStart, -1, 'dashboard ready marker should exist');
    const markerEnd = dashboardSource.indexOf('\nfunction startDashboardReadyWatchdog()', markerStart);
    assert.notEqual(markerEnd, -1, 'dashboard ready marker should be bounded by watchdog');
    const markerBody = dashboardSource.slice(markerStart, markerEnd);

    assert.match(markerBody, /document\.body\.classList\.add\('dashboard-ready'\)/);
    assert.match(markerBody, /document\.body\.style\.setProperty\('opacity', '1', 'important'\)/);
    assert.match(dashboardSource, /body\.dashboard-ready\s*\{\s*opacity:\s*1 !important;/);
    assert.match(dashboardSource, /body\.dashboard-shell-ready\s*\{\s*opacity:\s*1 !important;/);
  });

  it('does not reveal a blank main window when the dashboard-ready fallback cap fires', () => {
    const capStart = mainSource.indexOf('_dashboardRevealFallbackTimer = setTimeout');
    assert.notEqual(capStart, -1, 'fallback cap timer should exist');
    const capEnd = mainSource.indexOf('}, DASHBOARD_REVEAL_CAP_MS);', capStart);
    assert.notEqual(capEnd, -1, 'fallback cap timer should be bounded');
    const capBody = mainSource.slice(capStart, capEnd);

    assert.match(capBody, /keeping splash open until renderer is ready/);
    assert.doesNotMatch(capBody, /_revealMainAndCloseSplash/);
    assert.doesNotMatch(capBody, /_closeSplashAfterReveal/);
    assert.doesNotMatch(capBody, /splashWin\.close/);
    assert.doesNotMatch(capBody, /win\.show\(/);
    assert.doesNotMatch(capBody, /_dashboardReadyReceived\s*=\s*true/);
  });

  it('does not make the splash desktop-topmost during startup', () => {
    assert.match(mainSource, /createStartupWindowController/);

    const keepStart = mainSource.indexOf('function _keepSplashAboveMain(reason)');
    assert.notEqual(keepStart, -1, '_keepSplashAboveMain should exist');
    const keepEnd = mainSource.indexOf('\n}\n\nfunction _clearDashboardRevealTimers', keepStart);
    assert.notEqual(keepEnd, -1, '_keepSplashAboveMain should be bounded');
    const keepBlock = mainSource.slice(keepStart, keepEnd);

    assert.match(keepBlock, /startupWindows\.keepSplashAboveOrbit\(splashWin, reason\)/);
    assert.doesNotMatch(keepBlock, /setAlwaysOnTop\(true\)/);
    assert.doesNotMatch(keepBlock, /\.focus\(/);

    const createStart = mainSource.indexOf('async function createSplashWindow(bounds)');
    assert.notEqual(createStart, -1, 'createSplashWindow should exist');
    const createEnd = mainSource.indexOf('\n}\n\nfunction _sleep(ms)', createStart);
    assert.notEqual(createEnd, -1, 'createSplashWindow should be bounded');
    const createBlock = mainSource.slice(createStart, createEnd);

    assert.match(createBlock, /startupWindows\.splashWindowOptions\(\)/);
    assert.doesNotMatch(createBlock, /alwaysOnTop:\s*true/);
    assert.match(createBlock, /_keepSplashAboveMain\('splash-created'\)/);
    assert.match(createBlock, /_keepSplashAboveMain\('splash-loaded'\)/);
  });

  it('keeps startup splash focus behind the startup controller', () => {
    assert.doesNotMatch(mainSource, /splashWin\.focus\(\)/);
    assert.match(mainSource, /startupWindows\.focusStartupSurface\(\{ splashWindow: splashWin, mainWindow: win, userInitiated: true \}\)/);
  });

  it('does not show the hidden main window while the splash is bridging startup', () => {
    const loadStart = mainSource.indexOf('async function loadDashboard(window, port)');
    assert.notEqual(loadStart, -1, 'loadDashboard should exist');
    const loadEnd = mainSource.indexOf('\nfunction showCrashScreen', loadStart);
    assert.notEqual(loadEnd, -1, 'loadDashboard should be bounded');
    const loadBlock = mainSource.slice(loadStart, loadEnd);

    assert.match(loadBlock, /startupWindows\.shouldShowHiddenMainBeforeDashboardReady\(\{ bridgingSplash \}\)/);
    assert.doesNotMatch(loadBlock, /window\.showInactive\(\)/);
    assert.doesNotMatch(loadBlock, /main window pre-ready warmup\/show/);
  });

  it('makes the main BrowserWindow own the startup surface on normal boot', () => {
    assert.match(mainSource, /const MAIN_WINDOW_OWNS_STARTUP_SURFACE = true;/);

    const createStart = mainSource.indexOf('async function createWindow()');
    assert.notEqual(createStart, -1, 'createWindow should exist');
    const createEnd = mainSource.indexOf('\n}\n\n// ── IPC: Apollo stuck-session message relay', createStart);
    assert.notEqual(createEnd, -1, 'createWindow should be bounded');
    const createBlock = mainSource.slice(createStart, createEnd);

    assert.match(createBlock, /if \(!MAIN_WINDOW_OWNS_STARTUP_SURFACE\) {\s+await createSplashWindow\(splashBounds\);\s+}/);
    assert.match(createBlock, /skipTaskbar:\s*!MAIN_WINDOW_OWNS_STARTUP_SURFACE/);
    assert.match(createBlock, /await win\.loadFile\(join\(__dirname, 'loading\.html'\)\)/);
    assert.match(createBlock, /main window loaded loading\.html as startup surface/);
    assert.match(createBlock, /startupWindows\.revealMainWindow\(win, \{ reason: 'main-window-startup-surface'/);
  });

  it('keeps the navigation guard open only for Orbit-owned local startup pages', () => {
    assert.match(mainSource, /function createWindow\(\)/);
    assert.match(mainSource, /const isOrbitElectronFileUrl = \(url\) =>/);
    assert.match(mainSource, /const target = resolve\(fileURLToPath\(url\)\)/);
    assert.match(mainSource, /target\.startsWith\(`\$\{electronDir\}\$\{sep\}`\)/);
    assert.match(mainSource, /const isAllowedRendererNavigation = \(url\) => isLocalUrl\(url\) \|\| isOrbitElectronFileUrl\(url\)/);
    assert.doesNotMatch(mainSource, /if \(!url\.startsWith\('http:\/\/localhost:'\) && !url\.startsWith\('http:\/\/127\.0\.0\.1:'\)\)/);
  });

  it('does not show a blank main window over the legacy splash path', () => {
    const createCall = mainSource.indexOf('const window = await createWindow();');
    assert.notEqual(createCall, -1, 'startup createWindow call should exist');
    const startupShowEnd = mainSource.indexOf('// ── DevTools shortcuts', createCall);
    assert.notEqual(startupShowEnd, -1, 'startup show block should be bounded');
    const startupShowBlock = mainSource.slice(createCall, startupShowEnd);

    assert.match(startupShowBlock, /if \(_splashAlive\(\)\)/);
    assert.match(startupShowBlock, /initial main-window show skipped while splash owns startup/);
    const splashBranch = startupShowBlock.slice(
      startupShowBlock.indexOf('if (_splashAlive())'),
      startupShowBlock.indexOf('} else {', startupShowBlock.indexOf('if (_splashAlive())')),
    );
    assert.doesNotMatch(splashBranch, /window\.show\(\)/);
    assert.doesNotMatch(splashBranch, /window\.focus\(\)/);
  });

  it('does not reload an already-ready visible dashboard after splash handoff', () => {
    const loadStart = mainSource.indexOf('async function loadDashboard(window, port)');
    assert.notEqual(loadStart, -1, 'loadDashboard should exist');
    const loadEnd = mainSource.indexOf('\nfunction showCrashScreen', loadStart);
    assert.notEqual(loadEnd, -1, 'loadDashboard should be bounded');
    const loadBlock = mainSource.slice(loadStart, loadEnd);

    assert.match(loadBlock, /_dashboardReadyReceived/);
    assert.match(loadBlock, /currentDashboardUrl\.startsWith\(expectedDashboardOrigin\)/);
    assert.match(loadBlock, /loadDashboard skipped — dashboard already ready/);
    assert.match(loadBlock, /loadDashboard ignored ERR_ABORTED because dashboard is still loaded/);
    assert.ok(
      loadBlock.indexOf('loadDashboard skipped — dashboard already ready') < loadBlock.indexOf('window.loadURL(url)'),
      'already-ready dashboard guard should run before loadURL',
    );
  });

  it('logs dashboard-ready IPC, splash topmost release, and final splash close separately', () => {
    assert.match(mainSource, /orbit:dashboardReady received/);
    assert.match(startupWindowControllerSource, /splash topmost released/);
    assert.match(mainSource, /final splash close/);
  });

  it('re-arms dashboard bridges in the main window instead of spawning another splash', () => {
    const bridgeStart = mainSource.indexOf('async function _beginDashboardBridge(reason)');
    assert.notEqual(bridgeStart, -1, 'dashboard bridge should exist');
    const bridgeEnd = mainSource.indexOf('\nasync function loadDashboard(window, port)', bridgeStart);
    assert.notEqual(bridgeEnd, -1, 'dashboard bridge should be bounded');
    const bridgeBlock = mainSource.slice(bridgeStart, bridgeEnd);

    assert.match(bridgeBlock, /if \(MAIN_WINDOW_OWNS_STARTUP_SURFACE\)/);
    assert.match(bridgeBlock, /await win\.loadFile\(join\(__dirname, 'loading\.html'\)\)/);
    assert.match(bridgeBlock, /main-window dashboard bridge re-armed/);
    assert.ok(
      bridgeBlock.indexOf('await win.loadFile') < bridgeBlock.indexOf('return;'),
      'main-window bridge should return before legacy splash fallback',
    );
    assert.ok(
      bridgeBlock.indexOf('return;') < bridgeBlock.indexOf('await createSplashWindow(bounds)'),
      'legacy splash creation must be unreachable in the main-window policy branch',
    );
  });

  it('keeps the splash open until the dashboard has presented after main-window show', () => {
    assert.match(mainSource, /async function _waitForDashboardPresentedFrame/);
    assert.match(mainSource, /body\.classList\.contains\('dashboard-ready'\)/);
    assert.match(mainSource, /allowShellReady[\s\S]*body\.classList\.contains\('dashboard-shell-ready'\)/);
    assert.match(mainSource, /document\.getElementById\('left-sidebar-panel'\)/);
    assert.match(mainSource, /document\.getElementById\('workspace'\)/);
    assert.match(mainSource, /document\.getElementById\('electron-titlebar'\)/);

    const revealStart = mainSource.indexOf('function _revealMainAndCloseSplash(reason, options = {})');
    assert.notEqual(revealStart, -1, 'reveal function should exist');
    const revealEnd = mainSource.indexOf('\n}\n\n// Re-arm the splash', revealStart);
    assert.notEqual(revealEnd, -1, 'reveal function should be bounded');
    const revealBlock = mainSource.slice(revealStart, revealEnd);

    assert.match(revealBlock, /startupWindows\.revealMainWindow\(win, \{ reason, loadWindowBounds: _loadWindowBounds \}\)/);
    const showIndex = revealBlock.indexOf('startupWindows.revealMainWindow');
    const finishIndex = revealBlock.indexOf('_finishDashboardRevealAfterPaint(reason, options)');
    assert.ok(showIndex >= 0, 'main window should be revealed through the startup controller');
    assert.ok(finishIndex > showIndex, 'paint wait should be scheduled after main-window reveal');

    const finishStart = mainSource.indexOf('async function _finishDashboardRevealAfterPaint(reason, options = {})');
    const finishEnd = mainSource.indexOf('\n}\n\n// Reveal the (hidden)', finishStart);
    const finishBlock = mainSource.slice(finishStart, finishEnd);
    assert.match(finishBlock, /const presented = await _waitForDashboardPresentedFrame\(reason, options\)/);
    assert.match(finishBlock, /if \(!presented\)/);
    assert.match(finishBlock, /keeping splash open and retrying/);
    assert.ok(
      finishBlock.indexOf('if (!presented)') < finishBlock.indexOf('_closeSplashAfterReveal(reason)'),
      'splash close should happen only after the presented-frame wait',
    );

    const closeStart = mainSource.indexOf('function _closeSplashAfterReveal(reason)');
    assert.notEqual(closeStart, -1, 'close function should exist');
    const closeEnd = mainSource.indexOf('\n}\n\nasync function _finishDashboardRevealAfterPaint', closeStart);
    assert.notEqual(closeEnd, -1, 'close function should be bounded');
    const closeBlock = mainSource.slice(closeStart, closeEnd);
    assert.match(closeBlock, /startupWindows\.closeSplashAfterReveal\(splashWin, \{ reason, mainWindow: win \}\)/);
    assert.doesNotMatch(closeBlock, /win\.focus\(\)/);
  });
});
