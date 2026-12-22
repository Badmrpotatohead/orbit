import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { JSDOM } from 'jsdom';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function welcome() {
  const start = dashboard.indexOf('<div id="first-launch-overlay"');
  const markup = dashboard.slice(start, dashboard.indexOf('<script type="module">', start));
  const scriptStart = dashboard.indexOf('window.ORBIT_COMMUNITY_LINKS =');
  const script = dashboard.slice(scriptStart, dashboard.indexOf('</script>', scriptStart));
  const dom = new JSDOM(markup, { runScripts: 'outside-only', url: 'http://127.0.0.1/' });
  dom.window.eval(script);
  return dom;
}

test('a first-run browser without the desktop bridge directs the user to the desktop app', async () => {
  const dom = welcome();
  try {
    const { window } = dom;
    window.showFirstLaunchOverlay({ firstLaunch: true, ready: true });
    await window.firstLaunchSignIn('local');
    const notice = window.document.querySelector('#flo-browser-setup');
    assert.equal(notice?.hidden, false);
    assert.equal(notice.textContent, 'Set up Orbit in the desktop app. This browser view works once setup is done.');
    await window.firstLaunchSignIn('local');
    assert.equal(window.document.querySelector('#first-launch-error').textContent, '');
  } finally {
    dom.window.close();
  }
});

test('a failed local setup uses setup wording and does not check sign-in', async () => {
  const dom = welcome();
  try {
    const { window } = dom;
    window.orbit = { firstLaunch: { choosePath: async () => ({ ok: false }) } };
    window.fetch = () => assert.fail('Local setup must not look for a signed-in session');
    window.showFirstLaunchOverlay({ firstLaunch: true, ready: true });
    await window.firstLaunchChoose('local');
    assert.match(window.document.querySelector('#first-launch-error').textContent, /Something went wrong with setup/);
  } finally {
    dom.window.close();
  }
});
