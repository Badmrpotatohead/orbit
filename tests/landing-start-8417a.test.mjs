import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { captureAttribution } from '../landing/src/lib/start-attribution.mjs';
import { initSignupDownload } from '../landing/src/lib/signup-download.mjs';
import { startCopy, signupCopy } from '../landing/src/content/start-copy.mjs';

test('first touch survives navigation, duplicates, and later campaigns without changing URL', () => {
  const dom = new JSDOM('', { url: 'https://orbitdev.app/start?utm_source=x&utm_source=second&utm_medium=article&utm_campaign=test&utm_content=closing' });
  const expected = { utm_source: 'x', utm_medium: 'article', utm_campaign: 'test', utm_content: 'closing' };
  const original = dom.window.location.href;
  assert.deepEqual(captureAttribution(dom.window), expected);
  assert.equal(dom.window.location.href, original);
  dom.window.history.replaceState({}, '', '/install?utm_source=youtube');
  assert.deepEqual(captureAttribution(dom.window), expected);
  dom.window.close();
});

test('missing UTMs use direct or referrer host; corrupt and blocked storage cannot break signup', () => {
  for (const referrer of ['', 'https://www.linkedin.com/article/example']) {
    const dom = new JSDOM('', { url: 'https://orbitdev.app/start', ...(referrer ? { referrer } : {}) });
    dom.window.sessionStorage.setItem('orbit:first-touch', '{bad');
    assert.equal(captureAttribution(dom.window).utm_source, referrer ? 'www.linkedin.com' : 'direct');
    dom.window.history.replaceState({}, '', '/start?utm_source=x');
    assert.equal(captureAttribution(dom.window).utm_source, referrer ? 'www.linkedin.com' : 'direct');
    Object.defineProperty(dom.window, 'sessionStorage', { get() { throw new Error('blocked'); } });
    assert.deepEqual(captureAttribution(dom.window), { utm_source: 'x', utm_medium: null, utm_campaign: null, utm_content: null });
    dom.window.close();
  }
});

test('built page submits hidden attribution fields and download events for Windows and Android', async () => {
  const html = readFileSync('landing/dist/client/start/index.html', 'utf8');
  for (const [ua, width] of ['Windows NT 10.0', 'Android Mobile'].flatMap((ua) => [1280, 390].map((width) => [ua, width]))) {
    const dom = new JSDOM(html, { url: 'https://orbitdev.app/start?utm_source=x&utm_medium=article&utm_campaign=test' });
    const { window } = dom;
    Object.defineProperty(window, 'innerWidth', { value: width });
    const root = window.document.querySelector('[data-signup-download]');
    const requests = [], events = [];
    window.posthog = { capture: (...args) => events.push(args) };
    initSignupDownload(root, { window, navigator: { userAgent: ua }, fetch: async (...args) => {
      requests.push(args);
      return Response.json({ invited: true });
    } });
    const expected = { utm_source: 'x', utm_medium: 'article', utm_campaign: 'test', utm_content: null };
    for (const [key, value] of Object.entries(expected)) assert.equal(root.querySelector(`input[name="${key}"]`).value, value || '');
    root.querySelector('[data-email-input]').value = 'delivered+orbit8417a@resend.dev';
    root.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(JSON.parse(requests[0][1].body), { email: 'delivered+orbit8417a@resend.dev', ...expected });
    assert.equal(root.querySelector('form').hidden, true);
    // Dispatch without navigation or contacting the installer host.
    root.querySelector('[data-install-win]').dispatchEvent(new window.Event('click'));
    assert.deepEqual(events.at(-1), ['installer_downloaded', { platform: 'windows', version: root.dataset.version || 'latest', source: 'start_page', ...expected }]);
    assert.equal(window.document.documentElement.dataset.orbitPlatform, ua.startsWith('Android') ? 'mobile' : 'windows');
    if (ua.startsWith('Android')) assert.equal(root.querySelector('[data-submit-label]').textContent, signupCopy.mobileSubmit);
    assert.equal(window.location.search, '?utm_source=x&utm_medium=article&utm_campaign=test');
    console.log(JSON.stringify({ ua, width, submitted: JSON.parse(requests[0][1].body), downloadEvent: events.at(-1) }));
    window.close();
  }
});

test('built start has centralized copy, canonical, sitemap, safe links, and no forbidden copy', () => {
  const html = readFileSync('landing/dist/client/start/index.html', 'utf8');
  const dom = new JSDOM(html);
  const { document } = dom.window;
  assert.equal(document.querySelector('link[rel="canonical"]').href, 'https://www.orbitdev.app/start');
  assert.equal(document.querySelector('meta[name="robots"][content*="noindex"]'), null);
  document.querySelectorAll('script, style').forEach((node) => node.remove());
  const visibleCopy = document.body.textContent;
  assert.doesNotMatch(visibleCopy, /[\u2013\u2014]|\btrial\b|orbit\.sivants\.com/i);
  assert.ok(visibleCopy.includes(startCopy.headline));
  for (const text of [...startCopy.bullets, ...startCopy.lessons.map((lesson) => lesson.label)]) assert.ok(visibleCopy.includes(text));
  for (const link of document.querySelectorAll('a')) assert.match(link.href, /^https:\/\/(www\.orbitdev\.app\/|github\.com\/Badmrpotatohead\/orbit(-releases\/|$))/);
  assert.match(readFileSync('landing/dist/client/sitemap-0.xml', 'utf8'), /<loc>https:\/\/www\.orbitdev\.app\/start<\/loc>/);
  assert.ok(!html.includes('OfficeHero'));
  const component = readFileSync('landing/src/components/SignupDownload.astro', 'utf8');
  assert.ok(component.includes(':global(html[data-orbit-platform="mobile"]) .downloads { display: none; }'));
  assert.match(component, /@media \(max-width: 640px\)/);
  assert.match(readFileSync('landing/src/pages/start.astro', 'utf8'), /@media \(max-width: 760px\)/);
  dom.window.close();
});
