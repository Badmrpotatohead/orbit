// qa-apollo-mobile-voice.mjs — Orbit-specific QA script
// Verifies Apollo Voice Phase 7f (mobile PWA — touch push-to-hold + provider
// parity). Source-level checks only — no browser, no running server. Every
// inline <script> block in dashboard.html is compiled via vm.Script so a
// syntax error in the 7f additions fails the build.

import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const started = Date.now();
const checks = [];
const failed = [];

function check(name, condition, message) {
  let pass = false;
  try { pass = !!condition(); } catch (err) { pass = false; message = `${message} (threw: ${err.message})`; }
  checks.push({ name, pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
}

function finish(environmentError = null) {
  const pass = failed.length === 0 && !environmentError;
  console.log(JSON.stringify({
    script: 'qa-apollo-mobile-voice',
    pass, checks, failed, skipped: false,
    environment_error: environmentError,
    duration_ms: Date.now() - started,
  }, null, 2));
  process.exit(pass ? 0 : 1);
}

let html = '';
let css = '';
let whisper = '';
try {
  html = readFileSync(new URL('../../src/dashboard.html', import.meta.url), 'utf8');
  css = readFileSync(new URL('../../src/dashboard.css', import.meta.url), 'utf8');
  whisper = readFileSync(new URL('../../src/whisper-stt.js', import.meta.url), 'utf8');
} catch (err) {
  finish(`cannot read source files: ${err.message}`);
}

// ── 1. Every inline <script> block in dashboard.html parses ──
const scriptBlocks = [];
const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
let m;
while ((m = re.exec(html)) !== null) {
  if (/\bsrc\s*=/.test(m[1])) continue;          // external script — nothing inline to parse
  if (/type\s*=\s*["'](?!text\/javascript|module|application\/javascript)/i.test(m[1])) continue; // non-JS (templates)
  scriptBlocks.push(m[2]);
}
check('dashboard.html has inline <script> blocks', () => scriptBlocks.length > 0,
  'no inline script blocks found — extraction regex may be wrong');
let parsedOk = 0;
let parseErr = '';
scriptBlocks.forEach((code, i) => {
  try { new vm.Script(code, { filename: `dashboard-inline-${i}.js` }); parsedOk++; }
  catch (err) { parseErr = `block #${i}: ${err.message}`; }
});
check('every inline <script> block compiles (vm.Script)', () => parsedOk === scriptBlocks.length,
  `only ${parsedOk}/${scriptBlocks.length} blocks parsed — ${parseErr}`);

// ── 2. Mobile detection — media queries, never UA sniffing ──
const isMobileDef = (html.match(/var _isMobilePWA =[\s\S]*?\}\)\(\);/) || [''])[0];
check('_isMobilePWA is defined', () => isMobileDef.length > 0, '_isMobilePWA definition not found');
check('_isMobilePWA uses pointer/hover media queries', () =>
  /any-pointer:\s*coarse/.test(isMobileDef) && /any-hover:\s*hover/.test(isMobileDef) &&
  /display-mode:\s*standalone/.test(isMobileDef),
  '_isMobilePWA is missing the required matchMedia checks');
check('_isMobilePWA does NOT use UA sniffing', () =>
  !/userAgent|navigator\.platform|navigator\.vendor/.test(isMobileDef),
  '_isMobilePWA references navigator.userAgent / platform / vendor');

// ── 3. Touch push-to-hold ──
check('touch handlers call the shared startPTT()/stopPTT()', () =>
  /_apolloVoiceOnMicTouchStart[\s\S]*?startPTT\(\)/.test(html) &&
  /_apolloVoiceOnMicTouchEnd[\s\S]*?stopPTT\(\)/.test(html),
  'touch handlers do not delegate to startPTT()/stopPTT()');
const touchStart = (html.match(/function _apolloVoiceOnMicTouchStart[\s\S]*?\n\}/) || [''])[0];
const touchEnd = (html.match(/function _apolloVoiceOnMicTouchEnd[\s\S]*?\n\}/) || [''])[0];
check('touchstart handler calls e.preventDefault()', () => /preventDefault\(\)/.test(touchStart),
  'preventDefault() missing from _apolloVoiceOnMicTouchStart');
check('touchend handler calls e.preventDefault()', () => /preventDefault\(\)/.test(touchEnd),
  'preventDefault() missing from _apolloVoiceOnMicTouchEnd');
check('touchcancel handler is wired', () => /addEventListener\('touchcancel'/.test(html),
  'no touchcancel listener registered');
check('NO touchmove bounds checking on the mic (finger drift must not cancel)', () =>
  !/addEventListener\('touchmove'/.test(html),
  'a touchmove listener is registered — finger drift would cancel PTT');
check('touchstart guards startPTT with an idempotency check', () =>
  /_apolloVoiceSessionActive\(\)\)\s*startPTT\(\)/.test(html),
  'startPTT() is not guarded by _apolloVoiceSessionActive() in the touch handler');
check('haptic feedback lives only in the touch handler (user-initiated only)', () => {
  const inHtml = (html.match(/navigator\.vibrate/g) || []).length;
  const inHandler = (touchStart.match(/navigator\.vibrate/g) || []).length;
  return inHandler > 0 && inHandler === inHtml; // every vibrate call is inside touchstart
}, 'navigator.vibrate appears outside the touchstart handler');

// ── 4. AudioContext — lazy, never on page load ──
check('AudioContext is declared null at module scope', () => /var _audioCtx = null;/.test(html),
  '_audioCtx is not initialised to null');
check('AudioContext is created lazily (guarded by if (!_audioCtx))', () =>
  /if \(!_audioCtx\) _audioCtx = new AC\(\)/.test(html),
  'AudioContext construction is not gated behind a lazy if (!_audioCtx) check');
const audioCtxNews = (html.match(/new (?:AudioContext|webkitAudioContext|AC)\(/g) || []);
check('AudioContext is constructed exactly once, lazily', () => audioCtxNews.length === 1,
  `found ${audioCtxNews.length} AudioContext constructions — expected exactly 1 (lazy)`);
check('iOS resume retry policy — 3 failures before OS-native fallback', () =>
  /_iosResumeFailCount\+\+/.test(html) && /_iosResumeFailCount >= 3/.test(html),
  'the 3-consecutive-failure threshold for OS-native fallback is missing');

// ── 5. Audio format detection ──
check('getSupportedAudioFormat() prefers webm then mp4 then aac', () => {
  const fn = (html.match(/function getSupportedAudioFormat[\s\S]*?\n\}/) || [''])[0];
  return /audio\/webm;codecs=opus/.test(fn) && /audio\/mp4/.test(fn) &&
         /audio\/aac/.test(fn) && /return null/.test(fn);
}, 'getSupportedAudioFormat() does not cover webm → mp4 → aac → null');

// ── 6. Mobile UI adaptations ──
check('mobile mic touch target is >= 48px', () =>
  /body\.apollo-mobile \.apollo-mic-btn[\s\S]{0,160}?width: 48px; height: 48px;/.test(css),
  'no 48px mobile mic-button rule in dashboard.css');
check('continuous toggle relabels to "Auto-listen" on mobile', () =>
  /cont\.textContent = 'Auto-listen';/.test(html),
  'the continuous toggle is not relabelled to Auto-listen on mobile');
check('info icon used instead of a hover tooltip', () =>
  /apollo-continuous-info/.test(html) && /_apolloVoiceToggleContinuousInfo/.test(html),
  'no tap-to-explain info icon for the Auto-listen toggle');
check('event-card density default does not overwrite an existing pref', () =>
  /cur === undefined \|\| cur === null/.test(html) &&
  /apolloEventDensity = 'compact'/.test(html),
  'the compact-density default is not guarded against an existing preference');
check('background-tab PTT cancellation is implemented', () =>
  /visibilitychange/.test(html) && /_apolloVoiceOnVisibilityChange/.test(html) &&
  /went to background/.test(html),
  'no visibilitychange handler cancelling an in-progress PTT capture');
check('mic is hidden when no STT path is available', () =>
  /_apolloVoiceHideUnsupported/.test(html) &&
  /Voice input isn't supported on this browser/.test(html),
  'no mic-hide path + plain-language notice when STT is unsupported');

// ── 7. Whisper relay accepts mp4/aac ──
check('relayWhisperTranscription accepts a mimeType argument', () =>
  /relayWhisperTranscription\(\{ audio, sessionId, useByokKey, byokKey, mimeType \}\)/.test(whisper),
  'relayWhisperTranscription does not accept mimeType');
check('relay maps mp4/aac/wav formats (not hardcoded webm)', () => {
  const fn = (whisper.match(/function _whisperAudioFormat[\s\S]*?\n\}/) || [''])[0];
  return /audio\/mp4/.test(fn) && /audio\/aac/.test(fn) && /audio\/webm/.test(fn);
}, '_whisperAudioFormat does not cover mp4/aac/webm');
check('relay no longer hardcodes a .webm filename', () =>
  !/`\$\{sessionId\}\.webm`/.test(whisper),
  'the relay still hardcodes ${sessionId}.webm');

finish();
