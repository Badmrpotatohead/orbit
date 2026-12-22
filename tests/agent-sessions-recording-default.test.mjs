import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { resolveRecordingPreference } from '../src/agent-sessions/recording-preferences.js';

function config({ global, project } = {}) {
  return {
    ...(global === undefined ? {} : { agentSessions: { recording: { default: global } } }),
    projects: {
      fixture: {
        settings: project === undefined ? {} : { agentSessions: { recording: { default: project } } },
      },
    },
  };
}

// RECORDED DECISION, 2026-09-03, Chris Rupp: recording is ON by default with 30-day
// retention. This REVERSES the #7000 default this suite was written for (audit-028,
// "off unless chosen") and removes its per-project list. Only an explicit 'off' turns
// recording off; absent config means on.
test('recording defaults to ON when the stored setting is absent', () => {
  const preference = resolveRecordingPreference('fixture', { config: config() });
  assert.equal(preference.globalDefault, 'on');
  assert.equal(preference.recordingRequested, true);
});

test('an explicit off is still honoured — the default changed, not the switch', () => {
  const preference = resolveRecordingPreference('fixture', { config: config({ global: 'off' }) });
  assert.equal(preference.globalDefault, 'off');
  assert.equal(preference.recordingRequested, false);
});

test('a project Never record override wins over global on', () => {
  const preference = resolveRecordingPreference('fixture', { config: config({ global: 'on', project: 'off' }) });
  assert.equal(preference.projectOverride, 'off');
  assert.equal(preference.recordingRequested, false);
});

test('a project Always record override wins over global off', () => {
  const preference = resolveRecordingPreference('fixture', { config: config({ global: 'off', project: 'on' }) });
  assert.equal(preference.projectOverride, 'on');
  assert.equal(preference.recordingRequested, true);
});

test('the launch route resolves the durable preference at the launch boundary', () => {
  const route = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
  // The launch route's body is the extracted handler registered by
  // app.post('/api/agent-sessions', ...); slice that handler, not the registration line.
  const start = route.indexOf('const agentSessionLaunchHandler = async');
  const end = route.indexOf('_agentSessionLaunchHandler = agentSessionLaunchHandler;', start);
  assert.ok(start >= 0 && end > start, 'launch handler anchors must exist');
  const launch = route.slice(start, end);
  assert.match(launch, /recordingRequested:\s*resolveRecordingPreference\(identity\.projectId\)/);
  assert.doesNotMatch(launch, /recordingRequested:\s*body\.recordingRequested/);
});

test('setup copy and the ONE recording control remain explicit', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /<h2>Record Sessions<\/h2>/);
  assert.match(dashboard, /On by default\. Orbit keeps an encrypted local transcript of each new Session for 30 days\. You can stop recording inside any Session, and it never restarts for that Session\./);
  // One global switch, plus the per-Session Stop the spec requires. The per-project
  // list went with the #7000 default it belonged to.
  for (const label of ['Use the global setting', '>Always record<', '>Never record<']) {
    assert.ok(!dashboard.includes(label), `the per-project recording list is gone: ${label}`);
  }
  // The history empty state must not still promise the old default either.
  assert.ok(!dashboard.includes('default to Never recorded until you choose otherwise'));
  assert.match(dashboard, /This change applies to the next Session\./);
  assert.match(dashboard, /recordingDisclosure\?\.message/);
  // The capture gate is untouched: the default says what Orbit WANTS, the gate says
  // what it MAY do, and the launch disclosure still states the truth per Session.
  assert.match(dashboard, /_apolloAgentSessionEscape\(recordingLine\)/);
});
