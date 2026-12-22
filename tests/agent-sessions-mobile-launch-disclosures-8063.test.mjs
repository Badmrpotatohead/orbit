// Agent Sessions — the paired-phone launch shows the same launch-screen disclosures.
//
// #8056 appended LAUNCH_VENDOR_POLICY_DISCLOSURES to the desktop /setup payload. The
// phone launch path mints its own confirmation receipt (mobile-explicit-full-access-…),
// yet its setup route returned no disclosure list and the PWA sheet showed one line of
// Full Access copy. These tests keep the full list on the phone before "Agree and start".

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.ORBIT_AGENT_SESSIONS = '1';

const { mountMobileAgentSessionRoutes } = await import('../src/routes/mobile-agent-sessions.js');
const { LAUNCH_VENDOR_POLICY_DISCLOSURES } = await import('../src/agent-sessions/recorded-outcomes.js');
const { fullAccessDisclosureLines } = await import('../src/agent-sessions/capability-grant.js');
const {
  MOBILE_AGENT_SESSION_DISCLOSURE_FALLBACK,
  mobileAgentSessionDisclosures,
} = await import('../orbit-mobile/src/services/agentSessionDisclosures.js');

const expected = [...fullAccessDisclosureLines({ normalConfiguration: false }), ...LAUNCH_VENDOR_POLICY_DISCLOSURES];

function response() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('the phone setup route returns the Full Access lines, then the vendor-policy lines', async () => {
  const entries = [];
  const app = {
    get(path, guard, handler) { entries.push({ path, handler }); },
    post() {},
  };
  const mounted = mountMobileAgentSessionRoutes({ app, requireMobileToken: () => {} });
  assert.equal(mounted.mounted, true);
  const setup = entries.find((entry) => entry.path === '/api/mobile/agent-sessions/setup');
  const res = response();
  await setup.handler({}, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.access.choice.id, 'full_access');
  assert.deepEqual(res.body.access.disclosures, expected);
  const joined = res.body.access.disclosures.join('\n');
  assert.match(joined, /not confirmed in writing/i);
  assert.match(joined, /disconnect other sessions of the same agent/i);
  // A phone never launches with a normal CLI configuration.
  assert.doesNotMatch(joined, /Normal CLI configuration is enabled/);
});

test('the PWA fallback carries the server lines in the same order', () => {
  assert.deepEqual([...MOBILE_AGENT_SESSION_DISCLOSURE_FALLBACK], expected);
  assert.ok(Object.isFrozen(MOBILE_AGENT_SESSION_DISCLOSURE_FALLBACK));
});

test('the sheet uses the desktop list and falls back when a desktop sends none', () => {
  const fromDesktop = ['Line one from the desktop.', 'Line two from the desktop.'];
  assert.deepEqual(mobileAgentSessionDisclosures({ access: { disclosures: fromDesktop } }), fromDesktop);
  assert.deepEqual(
    mobileAgentSessionDisclosures({ access: { disclosures: ['Kept.', '', '  ', 7, null] } }),
    ['Kept.'],
  );
  for (const setup of [undefined, null, {}, { access: {} }, { access: { disclosures: [] } }, { access: { disclosures: 'text' } }, { access: { disclosures: [''] } }]) {
    assert.equal(mobileAgentSessionDisclosures(setup), MOBILE_AGENT_SESSION_DISCLOSURE_FALLBACK, JSON.stringify(setup));
  }
});

test('the PWA sheet renders the list before the start button', () => {
  const sheet = readFileSync(new URL('../orbit-mobile/src/components/MobileAgentSessionSheet.tsx', import.meta.url), 'utf8');
  assert.match(sheet, /useState<readonly string\[\]>\(MOBILE_AGENT_SESSION_DISCLOSURE_FALLBACK\)/);
  assert.match(sheet, /setDisclosures\(mobileAgentSessionDisclosures\(data\)\)/);
  const list = sheet.indexOf('{disclosures.map((line) => <li key={line}>{line}</li>)}');
  const startButton = sheet.indexOf("'Agree and start'");
  assert.ok(list >= 0, 'the sheet must render every disclosure line');
  assert.ok(startButton >= 0);
  assert.ok(list < startButton, 'the disclosures must come before the start button');
});
