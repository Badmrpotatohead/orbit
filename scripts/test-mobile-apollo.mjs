// scripts/test-mobile-apollo.mjs
// jsdom QA harness for src/modules/mobile-apollo.js (Mobile PWA Sub-F-1).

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
function jsonResp(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}
function fire(win, el, type = 'click') {
  const ev = new win.Event(type, { bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
}
function input(win, el, value) {
  el.value = value;
  fire(win, el, 'input');
}

function streamResp(win, chunks) {
  const enc = new TextEncoder();
  return {
    ok: true,
    body: new win.ReadableStream({
      start(controller) {
        chunks.forEach(c => controller.enqueue(enc.encode(c)));
        controller.close();
      }
    })
  };
}

async function makeEnv(fetchImpl) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'http://localhost/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  });
  const win = dom.window;
  win.__ORBIT_FORCE_MOBILE = true;
  win.TextDecoder = TextDecoder;
  win.TextEncoder = TextEncoder;
  win.ReadableStream = ReadableStream;
  win.matchMedia = (q) => ({
    matches: /max-width/.test(q), media: q,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  });
  win.requestAnimationFrame = (fn) => win.setTimeout(() => fn(Date.now()), 0);
  win.cancelAnimationFrame = (id) => win.clearTimeout(id);
  win.projColor = (slug) => ({ orbit: '#2E5DA8', hereforit: '#B23A3A' }[slug] || '#6B7280');
  win.rpPipelineRelativeTime = () => '2m ago';
  win._rpStatusData = { projects: [
    { slug: 'orbit', display_name: 'Orbit' },
    { slug: 'hereforit', display_name: 'HereForIt' },
  ] };
  win.showToast = () => {};
  win.confirm = () => true;
  win.fetch = fetchImpl || (async () => jsonResp({}, 404));

  const shellSrc = readFileSync(join(ROOT, 'src/modules/mobile-shell.js'), 'utf8');
  const apSrc = readFileSync(join(ROOT, 'src/modules/mobile-apollo.js'), 'utf8');
  win.eval(shellSrc);
  win.eval(apSrc);
  win.document.body.classList.add('is-web-tunnel');
  win.MobileShell.evaluate();
  win.MobileShell.switchTab('apollo');
  await flush(); await flush();
  return { dom, win };
}

async function ready(win) {
  for (let i = 0; i < 12; i++) {
    await flush();
    const c = win.document.getElementById('ob-content');
    if (c && c._obApWired) return c;
  }
  return win.document.getElementById('ob-content');
}

async function run() {
  console.log('mobile-apollo.js — jsdom QA harness\n');

  console.log('Shell + empty state:');
  {
    const { win } = await makeEnv();
    const c = await ready(win);
    check('Apollo tab exists in MobileShell', win.MobileShell.TABS.some(t => t.id === 'apollo'));
    check('MobileApollo test surface exists', typeof win.MobileApollo.render === 'function');
    check('empty/new chat state renders on first load', /What are you working on\?/.test(c.innerHTML));
    check('context bar renders project and model', /GPT-5\.6 Luna/.test(c.innerHTML) && /orbit\/main/.test(c.innerHTML));
    check('mic button has title Voice not supported on this device when SpeechRecognition is unavailable', !!c.querySelector('button[title="Voice not supported on this device"]'));
    check('send button disabled when textarea empty', !!c.querySelector('[data-ob-ap-send][disabled]'));
  }

  console.log('\nSending + streaming:');
  {
    const calls = [];
    const { win } = await makeEnv(async (url, opts) => {
      calls.push({ url, opts });
      if (url === '/api/apollo/chat') {
        return streamResp(win, [
          'data: {"type":"credit_estimate","estimate":0}\n\n',
          'data: {"type":"chunk","text":"Hello"}\n\n',
          'data: {"type":"chunk","text":" there"}\n\n',
          'data: {"type":"done","conversationId":"c1"}\n\n',
        ]);
      }
      return jsonResp({}, 404);
    });
    const c = await ready(win);
    const ta = c.querySelector('[data-ob-ap-input]');
    input(win, ta, 'Hi Apollo');
    check('send button enables after typing', !c.querySelector('[data-ob-ap-send]').disabled);
    fire(win, c.querySelector('[data-ob-ap-send]'));
    check('user message appends immediately on send', /Hi Apollo/.test(win.document.body.innerHTML));
    check('loading dots appear in sending state', !!win.document.querySelector('[data-ob-ap-loading]'));
    await flush(); await flush(); await flush();
    const chatCall = calls.find(c => c.url === '/api/apollo/chat');
    check('POST /api/apollo/chat called with stream true and no auth header', !!chatCall &&
      JSON.parse(chatCall.opts.body).stream === true && !('Authorization' in (chatCall.opts.headers || {})));
    check('chunk text appends to Apollo message element', /Hello there/.test(win.document.body.innerHTML));
    check('[DONE]/done transitions state to idle', win.MobileApollo.getState() === 'idle');
    check('send button returns after streaming completes', !!win.document.querySelector('[data-ob-ap-send]'));
  }

  console.log('\nStop + partial preservation:');
  {
    let abortCalled = false;
    class MockAbortController {
      constructor() { this.signal = {}; }
      abort() { abortCalled = true; }
    }
    const { win } = await makeEnv(async () => new Promise(() => {}));
    win.AbortController = MockAbortController;
    const c = await ready(win);
    input(win, c.querySelector('[data-ob-ap-input]'), 'stream long');
    fire(win, c.querySelector('[data-ob-ap-send]'));
    await flush();
    win.MobileApollo.__test.setMessages([
      { role: 'user', content: 'stream long' },
      { role: 'assistant', content: 'Partial text', loading: false },
    ]);
    win.MobileApollo.__test.setState('streaming');
    win.document.getElementById('ob-content').innerHTML = win.MobileApollo.render();
    await flush();
    check('Stop button visible in streaming state', !!win.document.querySelector('[data-ob-ap-stop]'));
    fire(win, win.document.querySelector('[data-ob-ap-stop]'));
    await flush();
    check('Stop button calls AbortController.abort()', abortCalled);
    check('partial message preserved after stop', /Partial text/.test(win.document.body.innerHTML));
    check('input re-enabled after stop', !win.document.querySelector('[data-ob-ap-input]').disabled);
  }

  console.log('\nErrors + retry:');
  {
    const { win } = await makeEnv(async () => { throw new Error('network down'); });
    const c = await ready(win);
    input(win, c.querySelector('[data-ob-ap-input]'), 'Retry me');
    fire(win, c.querySelector('[data-ob-ap-send]'));
    await flush(); await flush();
    check('error state renders on fetch failure', /Network error - check your connection/.test(win.document.body.innerHTML));
    check('Retry button appears after fetch failure', !!win.document.querySelector('[data-ob-ap-retry]'));
  }
  {
    const { win } = await makeEnv(async () => ({ ok: false, status: 500, body: null }));
    const c = await ready(win);
    input(win, c.querySelector('[data-ob-ap-input]'), 'Bad response');
    fire(win, c.querySelector('[data-ob-ap-send]'));
    await flush(); await flush();
    check('error state renders on non-ok response', /Apollo couldn't respond - try again/.test(win.document.body.textContent));
  }
  {
    let posts = 0;
    const { win } = await makeEnv(async (url) => {
      if (url === '/api/apollo/chat') {
        posts++;
        if (posts === 1) throw new Error('network down');
        return streamResp(win, ['data: {"type":"chunk","text":"ok"}\n\n', 'data: {"type":"done"}\n\n']);
      }
      return jsonResp({}, 404);
    });
    const c = await ready(win);
    input(win, c.querySelector('[data-ob-ap-input]'), 'Retry once');
    fire(win, c.querySelector('[data-ob-ap-send]'));
    await flush(); await flush();
    fire(win, win.document.querySelector('[data-ob-ap-retry]'));
    await flush(); await flush(); await flush();
    check('Retry re-sends last user message', posts === 2 && /ok/.test(win.document.body.innerHTML));
  }

  console.log('\nHistory drawer:');
  {
    const calls = [];
    const { win } = await makeEnv(async (url, opts = {}) => {
      calls.push({ url, opts });
      if (url === '/api/apollo/conversations') return jsonResp([
        { id: 'c1', project: 'orbit', preview: 'First user message that should truncate after forty characters', timestamp: '2026-05-31T12:00:00Z' },
      ]);
      if (url === '/api/apollo/conversations/c1') return jsonResp({
        id: 'c1', project: 'orbit', model: 'gpt-5.6-luna',
        messages: [{ role: 'user', content: 'Loaded user' }],
        responseText: 'Loaded assistant',
      });
      if (url === '/api/apollo/conversations/c1' && opts.method === 'DELETE') return { ok: true, status: 204 };
      return jsonResp({}, 404);
    });
    const c = await ready(win);
    fire(win, c.querySelector('[data-ob-ap-history]'));
    await flush(); await flush(); await flush();
    check('history panel opens on hamburger click', !!win.document.querySelector('[data-ob-ap-drawer]'));
    check('history rows render from mock GET response', /First user message/.test(win.document.body.innerHTML));
    fire(win, win.document.querySelector('[data-ob-ap-load="c1"]'));
    await flush(); await flush();
    check('tap history row triggers GET conversation', calls.some(x => x.url === '/api/apollo/conversations/c1'));
    check('loaded conversation replaces thread', /Loaded user/.test(win.document.body.innerHTML) && /Loaded assistant/.test(win.document.body.innerHTML));
  }
  {
    const calls = [];
    const { win } = await makeEnv(async (url, opts = {}) => {
      calls.push({ url, opts });
      if (url === '/api/apollo/conversations') return jsonResp([{ id: 'c1', project: 'orbit', preview: 'Delete me', timestamp: '2026-05-31T12:00:00Z' }]);
      if (url === '/api/apollo/conversations/c1' && opts.method === 'DELETE') return { ok: true, status: 204 };
      return jsonResp({}, 404);
    });
    const c = await ready(win);
    fire(win, c.querySelector('[data-ob-ap-history]'));
    await flush(); await flush();
    const wrap = win.document.querySelector('[data-ob-ap-hwrap="c1"]');
    wrap.classList.add('is-delete');
    check('delete row shows confirm affordance', wrap.classList.contains('is-delete') && !!wrap.querySelector('[data-ob-ap-delete="c1"]'));
    fire(win, wrap.querySelector('[data-ob-ap-delete="c1"]'));
    await flush(); await flush();
    check('confirm delete calls DELETE endpoint', calls.some(x => x.url === '/api/apollo/conversations/c1' && x.opts.method === 'DELETE'));
  }

  console.log('\nProject selector + new chat:');
  {
    const { win } = await makeEnv(async (url) => {
      if (url === '/api/apollo/conversations') return jsonResp([]);
      return jsonResp({}, 404);
    });
    const c = await ready(win);
    win.MobileApollo.__test.setMessages([{ role: 'user', content: 'old' }]);
    fire(win, c.querySelector('[data-ob-ap-history]'));
    await flush(); await flush();
    fire(win, win.document.querySelector('[data-ob-ap-new]'));
    await flush();
    check('New chat clears thread and resets state', win.MobileApollo.getMessages().length === 0 && /What are you working on\?/.test(win.document.body.innerHTML));
    fire(win, win.document.querySelector('[data-ob-ap-history]'));
    await flush(); await flush();
    fire(win, win.document.querySelector('[data-ob-ap-project-menu]'));
    await flush();
    check('Project selector renders projects from _rpStatusData mock', !!win.document.querySelector('[data-ob-ap-project="hereforit"]'));
    fire(win, win.document.querySelector('[data-ob-ap-project="hereforit"]'));
    await flush(); await flush();
    check('Project change starts new conversation', /hereforit\/main/.test(win.document.body.innerHTML) && win.MobileApollo.getMessages().length === 0);
  }

  console.log('\nAuto-scroll guard:');
  {
    const { win } = await makeEnv();
    const el = win.document.createElement('div');
    Object.defineProperty(el, 'scrollHeight', { value: 1000 });
    Object.defineProperty(el, 'clientHeight', { value: 400 });
    el.scrollTop = 540;
    check('auto-scroll predicate true within 80px of bottom', win.MobileApollo.__test.isNearBottom(el) === true);
    el.scrollTop = 300;
    check('auto-scroll predicate false when user is mid-read', win.MobileApollo.__test.isNearBottom(el) === false);
  }

  console.log('\nVoice (push-to-hold, Web Speech API):');
  {
    const { win } = await makeEnv();
    const c = await ready(win);

    // Mock SpeechRecognition
    let startCalled = false;
    let stopCalled = false;
    let abortCalled = false;
    class MockSpeechRecognition {
      constructor() {
        this.continuous = false;
        this.interimResults = true;
        this.lang = 'en-US';
      }
      start() { startCalled = true; }
      stop() { stopCalled = true; }
      abort() { abortCalled = true; }
    }
    win.SpeechRecognition = MockSpeechRecognition;

    let toastMsg = '';
    win.showToast = (msg) => { toastMsg = msg; };

    // 1. SpeechRecognition unavailable -> toast "Voice not supported on this device"
    win.SpeechRecognition = null;
    win.webkitSpeechRecognition = null;
    toastMsg = '';
    
    // Trigger pointerdown on mic button
    win.MobileApollo.__test.onMicPointerDown(new win.Event('pointerdown'));
    check('SpeechRecognition unavailable -> toast "Voice not supported on this device"', toastMsg === 'Voice not supported on this device');

    // Restore MockSpeechRecognition
    win.SpeechRecognition = MockSpeechRecognition;
    toastMsg = '';

    // 2. Short tap (< 200ms) shows "Hold to speak" toast
    win.MobileApollo.__test.onMicPointerDown(new win.Event('pointerdown'));
    // Fire pointerup immediately
    win.MobileApollo.__test.onDocPointerUp(new win.Event('pointerup'));
    check('Short tap (< 200ms) shows "Hold to speak" toast', toastMsg === 'Hold to speak');
    check('Short tap does not start SpeechRecognition', !startCalled);

    // Reset mocks
    startCalled = false;
    toastMsg = '';

    // 3. pointerdown held 200ms+ -> confirmed listening
    win.MobileApollo.__test.onMicPointerDown(new win.Event('pointerdown'));
    // Wait 250ms
    await flush(250);
    check('Held 200ms+ starts SpeechRecognition', startCalled);
    check('Held 200ms+ transitions to listening state', win.MobileApollo.getState() === 'listening');
    
    // Waveform overlay visible in listening state
    const overlay = win.document.querySelector('.ob-ap-listening-state');
    check('Waveform overlay visible in listening state', !!overlay);
    check('Waveform has 22 vertical bars', overlay.querySelectorAll('.ob-ap-wavebar').length === 22);

    // 4. pointerup calls _stopVoice
    win.MobileApollo.__test.onDocPointerUp(new win.Event('pointerup'));
    check('pointerup stops SpeechRecognition', stopCalled);
    check('State transitions to transcribing on release', win.MobileApollo.getState() === 'transcribing');

    // 5. Waveform overlay hidden in other states
    check('Waveform overlay hidden in transcribing state', !win.document.querySelector('.ob-ap-listening-state'));

    // 6. onresult populates textarea preview
    win.MobileApollo.__test.setInputPreview('hello world');
    check('setInputPreview sets textarea preview', win.MobileApollo.__test.getVoicePreviewText() === 'hello world');

    // 7. _cancelVoice transitions to idle state
    win.MobileApollo.__test.cancelVoice();
    check('cancelVoice aborts and transitions to idle state', win.MobileApollo.getState() === 'idle');
    check('cancelVoice clears input preview', win.MobileApollo.__test.getVoicePreviewText() === '');
  }

  console.log(`\n${'─'.repeat(48)}`);
  console.log(`PASS ${pass} · FAIL ${fail}`);
  if (fail) { console.log('Failed:'); failures.forEach(f => console.log('  - ' + f)); }
  process.exit(fail ? 1 : 0);
}

run().catch(e => { console.error('Harness crashed:', e); process.exit(2); });
