import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { detectPlatform, initSignupDownload } from '../landing/src/lib/signup-download.mjs';
import { loadInstallers, RELEASES_PAGE } from '../landing/src/lib/installers.mjs';

const component = readFileSync(new URL('../landing/src/components/SignupDownload.astro', import.meta.url), 'utf8');
// Exercise the real form markup with DOM events, without a browser or live session.
const markup = component.slice(component.indexOf('<div class="signup-download"'), component.indexOf('<script>'))
  .replace('data-download-source={source}', 'data-download-source="homepage_invite"')
  .replace(/href=\{installers.windows\}/g, 'href="https://github.com/Badmrpotatohead/orbit-releases/releases/latest"')
  .replace(/href=\{installers.mac\}/g, 'href="https://github.com/Badmrpotatohead/orbit-releases/releases/latest"');

function setup(payload, { status = 200, ua = 'Windows NT 10.0', fail = false } = {}) {
  const dom = new JSDOM(`<a href="https://orbitdev.app/#join" data-preserve-utm>Get Orbit</a>${markup}`, {
    url: 'https://orbitdev.app/?utm_source=a%2Bb&utm_custom=hello+world&utm_source=second&other=discard#join',
  });
  const { window } = dom;
  const root = window.document.querySelector('[data-signup-download]');
  const calls = [], analytics = [], copied = [];
  const navigator = { userAgent: ua, clipboard: { writeText: async (text) => copied.push(text) } };
  window.posthog = { capture: (...args) => analytics.push(args), captureException() {} };
  const fetch = async (...args) => {
    calls.push(args);
    if (fail) throw new Error('offline');
    return new Response(JSON.stringify(payload), { status });
  };
  initSignupDownload(root, { window, navigator, fetch });
  const get = (selector) => root.querySelector(selector);
  const submit = async () => {
    get('[data-invite-email]').value = 'delivered+orbit8416@resend.dev';
    get('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  return { window, get, submit, calls, analytics, copied };
}

test('desktop and mobile platform detection honors UA, hints, and touch iPads', () => {
  for (const [ua, expected] of [
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'windows'],
    ['Mozilla/5.0 (X11; Linux x86_64)', 'windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'mac'],
    ['Mozilla/5.0 (Linux; Android 15) Mobile', 'mobile'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18)', 'mobile'],
  ]) assert.equal(detectPlatform({ userAgent: ua }), expected);
  assert.equal(detectPlatform({ userAgentData: { platform: 'macOS', mobile: false } }), 'mac');
  assert.equal(detectPlatform({ userAgentData: { platform: 'Android', mobile: true } }), 'mobile');
  assert.equal(detectPlatform({ userAgentData: { platform: 'Android', mobile: false } }), 'mobile');
  assert.equal(detectPlatform({ platform: 'MacIntel', maxTouchPoints: 5 }), 'mobile');
  assert.equal(detectPlatform({}), 'windows');
});

test('code appears in place, copies literally, keeps analytics, and preserves raw duplicate UTMs', async () => {
  const s = setup({ invited: true, inviteCode: '<test-code>' });
  await s.submit();
  assert.equal(s.get('[data-invite-result]').hidden, false);
  assert.equal(s.get('[data-invite-code]').textContent, '<test-code>');
  assert.equal(s.get('[data-invite-code]').children.length, 0);
  s.get('[data-invite-copy]').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(s.copied, ['<test-code>']);
  assert.equal(s.get('form').hidden, true);
  assert.equal(s.get('[data-downloads]').dataset.signupComplete, 'true');
  assert.equal(s.window.location.pathname, '/');
  const [url, options] = s.calls[0];
  assert.equal(url, 'https://api.sivants.com/api/orbit/waitlist/join?utm_source=a%2Bb&utm_custom=hello+world&utm_source=second');
  const attribution = { utm_source: 'a+b', utm_medium: null, utm_campaign: null, utm_content: null };
  assert.deepEqual(JSON.parse(options.body), { email: 'delivered+orbit8416@resend.dev', ...attribution });
  assert.equal(s.window.document.querySelector('a[data-preserve-utm]').href,
    'https://orbitdev.app/?utm_source=a%2Bb&utm_custom=hello+world&utm_source=second#join');
  assert.equal(new URL(s.get('[data-install-win]').href).search,
    '?utm_source=a%2Bb&utm_custom=hello+world&utm_source=second');
  assert.deepEqual(s.analytics[0], ['invite_requested', { outcome: 'sent', source: 'homepage_invite', ...attribution }]);
  assert.ok(!JSON.stringify(s.analytics).includes('<test-code>'));
  s.window.close();
});

test('current API response provides downloads and an honest fallback without inventing a code', async () => {
  const s = setup({ invited: true });
  await s.submit();
  assert.equal(s.get('[data-invite-result]').hidden, true);
  assert.match(s.get('[data-invite-message]').textContent, /Use the code in your email/);
  assert.match(s.get('[data-invite-message]').textContent, /download Orbit now/);
  assert.equal(s.get('[data-downloads]').dataset.signupComplete, 'true');
  s.window.close();
});

test('Android offers email action and retains the mobile state after signup', async () => {
  const s = setup({ invited: true, inviteCode: 'TEST' }, { ua: 'Android Mobile' });
  assert.equal(s.window.document.documentElement.dataset.orbitPlatform, 'mobile');
  assert.equal(s.get('[data-submit-label]').textContent, 'Email me the download link');
  await s.submit();
  assert.match(s.get('[data-invite-message]').textContent, /Open the download link on your computer/);
  assert.equal(s.window.document.documentElement.dataset.orbitPlatform, 'mobile');
  s.window.close();
});

test('returning users can download without a new code', async () => {
  const s = setup({ alreadyActive: true });
  await s.submit();
  assert.match(s.get('[data-invite-message]').textContent, /already have an Orbit account/);
  assert.deepEqual(s.analytics[0][1], { outcome: 'already_active', source: 'homepage_invite', utm_source: 'a+b', utm_medium: null, utm_campaign: null, utm_content: null });
  s.window.close();
});

test('invalid, limited, server, and transport errors keep the form usable', async () => {
  for (const config of [{ status: 400 }, { status: 429 }, { status: 503 }, { fail: true }]) {
    const s = setup({}, config);
    await s.submit();
    assert.equal(s.get('[data-invite-message]').dataset.state, 'error');
    assert.equal(s.get('form').hidden, false);
    assert.equal(s.get('[data-invite-submit]').disabled, false);
    s.window.close();
  }
});

test('release resolver accepts only existing release-host installers and selects Apple Silicon', async () => {
  const saved = globalThis.fetch;
  const base = 'https://github.com/Badmrpotatohead/orbit-releases/releases/download/v1/';
  try {
    globalThis.fetch = async () => Response.json({ tag_name: 'v1', assets: [
      { name: 'Setup.exe', browser_download_url: `${base}Setup.exe` },
      { name: 'Orbit-arm64.dmg', browser_download_url: `${base}Orbit-arm64.dmg` },
      { name: 'Orbit-x64.dmg', browser_download_url: `${base}Orbit-x64.dmg` },
      { name: 'Setup.exe', browser_download_url: 'https://example.invalid/Setup.exe' },
    ] });
    assert.deepEqual(await loadInstallers(), { version: '1', windows: `${base}Setup.exe`, mac: `${base}Orbit-arm64.dmg` });
    globalThis.fetch = async () => { throw new Error('offline'); };
    assert.deepEqual(await loadInstallers(), { version: '', windows: RELEASES_PAGE, mac: RELEASES_PAGE });
  } finally { globalThis.fetch = saved; }
});
