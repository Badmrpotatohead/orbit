// A brand-new user, minutes into guided onboarding, was shown a red
// "SYNC BLOCKED · unknown file" in their sidebar.
//
// ~/.orbit-sandbox/startup-workspace-sync-state.json settles what it meant:
//   { "state": "degraded", "reason": "unexpected-branch",
//     "message": "Dev startup expected 'master' but found 'orbit/workspace'.",
//     "blockingFile": null, "dirtyPaths": [] }
//
// i.e. `npm run dev`'s pre-launch git sync refused because ORBIT'S OWN SOURCE CHECKOUT is
// on a dev branch instead of master. Nothing to do with the user, their projects, or any
// file. Two defects:
//
//   (a) The badge was shown to someone who could not act on it. Its retry action resolves
//       config.projects[state.project] and 409s when the recorded workspace is not a
//       configured project - which is exactly the sandbox's situation.
//   (b) "unknown file" was not a fallback but a fabrication. blockingFile is structurally
//       null for every refusal that returns before `git status` is ever run - the
//       'unexpected-branch' refusal at src/dev-workspace-sync.js:106 is two lines above
//       that call - so the placeholder asserted BOTH that a file was to blame AND that
//       Orbit did not know which one. Neither was true, and `reason` and `message` were in
//       the payload the whole time.
//
// This is NOT a safeFetch casualty: that call site handles a null response correctly and
// renders no badge at all on failure.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildStartupWorkspaceSyncWarning,
  describeStartupWorkspaceSyncBlock,
  startupWorkspaceSyncBlockSubject,
} from '../src/startup-workspace-sync-state.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dashboardSource = readFileSync(join(ROOT, 'src', 'dashboard.html'), 'utf8');
const serverSource = readFileSync(join(ROOT, 'src', 'server.js'), 'utf8');

// Comments are prose. This fix quotes the placeholder it deleted ("unknown file") in its
// own explanatory comments, so a raw substring search matches the explanation and reports
// the opposite of the truth - the false-failure trap documented in
// tests/qubic-hero-facing.test.mjs.
// Only whole-line `//` comments are stripped. A block-comment regex is NOT safe here:
// src/server.js contains `/*` inside string literals and regexes, so `/\*[\s\S]*?\*\//`
// deletes real code between them and every source assertion silently reports false.
function stripComments(source) {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}
const dashboardCode = stripComments(dashboardSource);
const serverCode = stripComments(serverSource);

// The live state file, verbatim.
const LIVE_STATE = Object.freeze({
  schemaVersion: 1,
  state: 'degraded',
  project: 'orbit',
  cwd: '/Volumes/Sivants Projects/code-orbit',
  reason: 'unexpected-branch',
  message: "Dev startup expected 'master' but found 'orbit/workspace'.",
  blockingFile: null,
  dirtyPaths: [],
});

// ── (b) the label ───────────────────────────────────────────────────────────

test('the live refusal is named by what it was, not by a fabricated file', () => {
  assert.equal(startupWorkspaceSyncBlockSubject(LIVE_STATE), 'unexpected branch');
  assert.equal(
    describeStartupWorkspaceSyncBlock(LIVE_STATE),
    "Dev startup expected 'master' but found 'orbit/workspace'.",
    'the refusal already wrote a better sentence than any map can reconstruct',
  );
});

test('no refusal, mapped or not, ever renders as "unknown file"', () => {
  const reasons = [
    'unexpected-branch', 'detached-head', 'fetch-failed', 'status-unreadable',
    'tip-unreadable', 'canonical-tip-unreadable', 'workspace-relationship-unreadable',
    'canonical-relationship-unreadable', 'workspace-canonical-relationship-unreadable',
    'worktree-list-unreadable', 'canonical-checked-out-elsewhere', 'workspace-diverged',
    'canonical-diverged', 'workspace-canonical-diverged', 'dirty-overlap-unreadable',
    'dirty-preservation-failed', 'dirty-preservation-unverifiable', 'dirty-restore-failed',
    'dirty-restore-verification-failed', 'state-changed-before-sync',
    'canonical-changed-before-sync', 'canonical-fast-forward-failed',
    'workspace-fast-forward-failed', 'post-sync-verification-failed', 'dev-sync-failed',
    // A reason nobody has mapped yet is still a fact we hold; render it, don't discard it.
    'some-future-refusal',
  ];
  for (const reason of reasons) {
    const subject = startupWorkspaceSyncBlockSubject({ ...LIVE_STATE, reason });
    assert.ok(subject, `${reason} must produce a subject`);
    assert.ok(!/unknown file/.test(subject), `${reason} must not render as "unknown file"`);
    assert.ok(!/^unknown$/i.test(subject), `${reason} must not render as bare "unknown"`);
  }
});

test('a refusal with no reason at all says so rather than blaming a file', () => {
  const subject = startupWorkspaceSyncBlockSubject({ state: 'degraded', blockingFile: null });
  assert.equal(subject, 'reason not recorded');
  assert.ok(!/file/.test(subject), 'absence of a reason is not evidence of a file');
});

test('a real blocking file is still named, and still wins', () => {
  const dirty = { ...LIVE_STATE, reason: 'dirty-overlap', blockingFile: 'src/server.js' };
  assert.equal(startupWorkspaceSyncBlockSubject(dirty), 'src/server.js');
  assert.match(describeStartupWorkspaceSyncBlock(dirty), /local file src\/server\.js blocks the incoming change/);
  // dirtyPaths[0] is the documented secondary source.
  assert.equal(
    startupWorkspaceSyncBlockSubject({ ...LIVE_STATE, reason: 'dirty-overlap', blockingFile: null, dirtyPaths: ['src/a.js'] }),
    'src/a.js',
  );
});

test('the Needs You warning stops asserting a file for a fileless refusal', () => {
  const warning = buildStartupWorkspaceSyncWarning(LIVE_STATE);
  assert.ok(!/unknown file/.test(warning.reason));
  assert.match(warning.reason, /Dev startup expected 'master' but found 'orbit\/workspace'/);
  assert.equal(warning.metadata.blockingFile, null, 'null must stay null, not become a placeholder');
  assert.equal(warning.metadata.blockSubject, 'unexpected branch');
  // The dirty case is unchanged.
  const dirty = buildStartupWorkspaceSyncWarning({ ...LIVE_STATE, reason: 'dirty-overlap', blockingFile: 'src/server.js' });
  assert.equal(dirty.metadata.blockingFile, 'src/server.js');
  assert.match(dirty.reason, /local file src\/server\.js/);
});

test('every "unknown file" placeholder is gone from the shipped code', () => {
  // Three sites: the sidebar badge text, its tooltip, and the Needs You detail line.
  assert.ok(!/unknown file/.test(dashboardCode), 'dashboard.html still renders an "unknown file" placeholder');
  assert.ok(
    !/unknown file/.test(stripComments(readFileSync(join(ROOT, 'src', 'startup-workspace-sync-state.js'), 'utf8'))),
    'startup-workspace-sync-state.js still renders an "unknown file" placeholder',
  );
  assert.ok(!/an unknown file/.test(dashboardCode), 'the tooltip variant must be gone too');
});

test('the badge and the Needs You line are driven off the refusal', () => {
  // Prompt #6982 removed this stale startup-sync refusal from the sidebar badge.
  assert.doesNotMatch(dashboardCode, /SYNC BLOCKED · \$\{subject\}/, 'the sidebar badge must not name the refusal subject');
  assert.ok(
    /_workspaceSyncReasonLabel\(degradation\.reason\)/.test(dashboardCode),
    'the badge must fall back to the reason, never to a file placeholder',
  );
  assert.ok(
    /item\.metadata\?\.blockingFile\s*\?\s*`Blocking file: \$\{item\.metadata\.blockingFile\}`/.test(dashboardCode),
    'the Needs You line must only say "Blocking file" when there is one',
  );
  assert.ok(
    /blockSubject: startupWorkspaceSyncBlockSubject\(workspaceSyncDegradation\)/.test(serverCode),
    'the server must send the named subject alongside the payload',
  );
});

// ── (a) the audience gate ───────────────────────────────────────────────────

function loadAudienceGate(configForTest) {
  const BEGIN = '// [orbit-test-anchor: workspace-sync-audience]';
  const END = '// [/orbit-test-anchor: workspace-sync-audience]';
  const start = serverSource.indexOf(BEGIN);
  const stop = serverSource.indexOf(END);
  assert.ok(start !== -1 && stop > start, 'src/server.js must expose the workspace-sync-audience anchored region');
  const body = serverSource.slice(start + BEGIN.length, stop);
  const dir = mkdtempSync(join(tmpdir(), 'orbit-ws-audience-'));
  const file = join(dir, 'audience.mjs');
  writeFileSync(file, [
    "import { resolve } from 'node:path';",
    `const config = ${JSON.stringify(configForTest)};`,
    `const __dirname = ${JSON.stringify(join(ROOT, 'src'))};`,
    'const loadConfig = () => config;',
    body,
    'export { _workspaceSyncDegradationAudience };',
  ].join('\n'), 'utf8');
  return import(pathToFileURL(file).href);
}

const DEV_CONFIG = {
  firstLaunchAttempted: true,
  firstLaunchCompleted: true,
  settings: { onboardingComplete: true },
  projects: { orbit: { path: '/Volumes/Sivants Projects/code-orbit' } },
};
const SANDBOX_CONFIG = {
  firstLaunchAttempted: true,
  firstLaunchCompleted: false,
  settings: {},
  projects: {},
};

test('the developer on a dev branch still sees it - that is the one audience it is for', async () => {
  const { _workspaceSyncDegradationAudience } = await loadAudienceGate(DEV_CONFIG);
  const a = _workspaceSyncDegradationAudience(LIVE_STATE);
  assert.equal(a.actionable, true, 'the recorded workspace is a configured project, so the retry can run');
  assert.equal(a.onboardingInProgress, false);
  assert.equal(a.audienceSuppressed, false, 'a dev on a dev branch must keep the badge');
});

test('the first-run user in the sandbox does not', async () => {
  const { _workspaceSyncDegradationAudience } = await loadAudienceGate(SANDBOX_CONFIG);
  const a = _workspaceSyncDegradationAudience(LIVE_STATE);
  assert.equal(a.actionable, false, "the retry would 409 - there is no config.projects['orbit']");
  assert.equal(a.onboardingInProgress, true);
  assert.equal(a.audienceSuppressed, true);
});

test('each gate suppresses on its own', async () => {
  // Onboarding in progress, but the project IS configured: still suppressed. A developer
  // concern about Orbit's source branch is noise in the first ten minutes of the app.
  const onboardingDev = await loadAudienceGate({ ...DEV_CONFIG, firstLaunchCompleted: false, settings: {} });
  const a = onboardingDev._workspaceSyncDegradationAudience(LIVE_STATE);
  assert.equal(a.actionable, true);
  assert.equal(a.audienceSuppressed, true, 'onboarding-in-progress suppresses on its own');

  // Onboarding done, but the project is absent: still suppressed, because the badge's
  // primary action cannot run for this viewer.
  const strandedUser = await loadAudienceGate({ ...SANDBOX_CONFIG, firstLaunchCompleted: true, settings: { onboardingComplete: true } });
  const b = strandedUser._workspaceSyncDegradationAudience(LIVE_STATE);
  assert.equal(b.onboardingInProgress, false);
  assert.equal(b.audienceSuppressed, true, 'an unactionable badge suppresses on its own');
});

test('a workspace recorded at a different path than the configured project is not actionable', async () => {
  // Exactly the /api/startup-workspace-sync/retry 409 condition, mirrored.
  const { _workspaceSyncDegradationAudience } = await loadAudienceGate(DEV_CONFIG);
  const a = _workspaceSyncDegradationAudience({ ...LIVE_STATE, cwd: '/somewhere/else' });
  assert.equal(a.actionable, false);
  assert.equal(a.audienceSuppressed, true);
});

test('the dashboard honours the gate before it renders anything red', () => {
  assert.ok(
    /signal\.reason === 'startup-workspace-sync-degraded' && signal\.audienceSuppressed === true/.test(dashboardCode),
    'the badge view must check the audience gate',
  );
  // Explicit === true: an old payload without the field must NOT be suppressed by accident.
  assert.ok(
    !/signal\.audienceSuppressed\s*\)/.test(dashboardCode),
    'the gate must be an explicit true, so a missing field keeps the existing behaviour',
  );
  assert.ok(
    /\.\.\._workspaceSyncDegradationAudience\(workspaceSyncDegradation\)/.test(serverCode),
    'the server must publish the gate on the availability payload',
  );
});

// ── the trustworthy inheritance ─────────────────────────────────────────────

test('the divergence override carries its own trust flag instead of borrowing one', () => {
  // `trustworthy` decides whether the client renders the state at all. The override used
  // to inherit it from `...availability` - the COMPLETION_LOG/shipped-version check, which
  // has nothing to say about a git-sync refusal. An untrusted shipped-version check
  // silently suppressed a divergence read straight off disk; a trusted one lent its
  // credibility to an assertion it never made.
  const overrideBlock = serverCode.slice(
    serverCode.indexOf('const effectiveAvailability = workspaceSyncDegradation?.state'),
    serverCode.indexOf('const available = maxOrbitRuntimeVersion('),
  );
  assert.ok(overrideBlock.length > 0, 'the /version override block was not found');
  assert.ok(
    /trustworthy: Number\(workspaceSyncDegradation\.schemaVersion\) === 1/.test(overrideBlock),
    'the override must set trustworthy from its own evidence - the state file it just read',
  );
  assert.ok(
    /trustSource: 'startup-workspace-sync-state'/.test(overrideBlock),
    'the trust source must be recorded so the inheritance cannot quietly return',
  );
  // The spread still comes first; the point is that trustworthy is reassigned after it.
  assert.ok(
    overrideBlock.indexOf('...availability') < overrideBlock.indexOf('trustworthy:'),
    'the own-trust assignment must come after the spread, or it would be overwritten',
  );
});


test('source currency warning remains actionable for this unregistered checkout', async () => {
  const { _workspaceSyncDegradationAudience } = await loadAudienceGate(SANDBOX_CONFIG);
  const result = _workspaceSyncDegradationAudience({ state: 'degraded', sourceCurrency: true, cwd: ROOT });
  assert.equal(result.audienceSuppressed, false);
  assert.equal(result.actionable, true);
});
