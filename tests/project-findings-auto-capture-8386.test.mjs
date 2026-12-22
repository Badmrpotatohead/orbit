import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import {
  AUTO_CAPTURE_BACKFILL_TOOL, AUTO_CAPTURE_SYSTEM, addAutoCapturedFinding, autoCaptureReport,
  createCoveredAutoCaptureGenerator, createWikiAutoCaptureObserver, runWikiAutoCapture,
  runWikiAutoCaptureBackfill,
} from '../src/project-findings-auto-capture.js';
import { computeProjectFindingsPilotSummary, ensureProjectFindingsWikiSchema } from '../src/project-findings-wiki.js';
import { searchProjectFindings } from '../src/project-findings.js';
import { ensureAgentWorkSchema, getAgentWorkItem } from '../src/agent-work-store.js';
import { drainLegacyWikiWork } from '../src/wiki-curator-queue-drain.js';
import { runManualWikiCurationPass } from '../src/project-findings-curation.js';

const commit = 'a'.repeat(40);
const projects = {
  cadenze: { path: '/projects/cadenze' },
  orbit: { path: '/projects/orbit' },
  'studioanchor-reach': { path: '/projects/reach' },
  tellsafe: { id: 'tellsafe-id', path: '/projects/tellsafe' },
};
// Derived from the TellSafe 13011 lesson supplied by the task author. Build-only
// dummy values are deliberately not usable Firebase credentials.
const notes = 'The worktree lacks Firebase config. npm run build fails auth/invalid-api-key without NEXT_PUBLIC_FIREBASE_* values. NEXT_PUBLIC_FIREBASE_API_KEY=build-only NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=build.invalid NEXT_PUBLIC_FIREBASE_PROJECT_ID=build-only npm run build succeeds for build-only validation.';
const command = 'NEXT_PUBLIC_FIREBASE_API_KEY=build-only NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=build.invalid NEXT_PUBLIC_FIREBASE_PROJECT_ID=build-only npm run build';
const lesson = {
  assertion: 'TellSafe linked worktrees lack Firebase config; build-only NEXT_PUBLIC_FIREBASE_* placeholders allow npm run build to pass auth/invalid-api-key.',
  kind: 'constraint', scope: 'project',
  evidence: [{ command, outcome: 'succeeds for build-only validation', commit }],
};
function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, verdict TEXT, metadata TEXT,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    completed_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), completion_original_report TEXT);
    CREATE TABLE prompts_archive AS SELECT * FROM prompts WHERE 0;`);
  ensureProjectFindingsWikiSchema(db);
  const row = (id, reportNotes = notes, status = 'completed') => {
    db.prepare(`INSERT INTO prompts (id,project,status,verdict,metadata,completion_original_report)
      VALUES (?, 'tellsafe', ?, 'shipped', ?, ?)`).run(id, status,
      JSON.stringify({ agentPromptComposition: { runner: 'codex' } }),
      JSON.stringify({ report: { STATUS: 'Shipped', SUMMARY: 'Build verification completed.', NOTES: reportNotes, COMMIT: commit } }));
    return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  };
  const run = (r, generate = async () => ({ findings: [lesson], inputTokens: 100, outputTokens: 50, costUsd: 0.001 })) =>
    runWikiAutoCapture(db, { row: r, projects, generate, add: args => addAutoCapturedFinding(db, args) });
  return { db, row, run };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('legacy Wiki drain closes open items and captures archived and orphan reports once', async () => {
  const { db, row, run } = fixture();
  ensureAgentWorkSchema(db);
  for (const id of [1, 2, 3, 4, 5]) row(id);
  db.exec('INSERT INTO prompts_archive SELECT * FROM prompts WHERE id = 2; DELETE FROM prompts WHERE id IN (2, 5)');
  await run(db.prepare('SELECT * FROM prompts WHERE id = 3').get(), async () => ({ findings: [] }));
  const insertClaim = db.prepare(`INSERT INTO project_findings_tool_calls
    (project, run_id, runner, tool, outcome, capture_status, user_charge_usd)
    VALUES ('tellsafe', ?, 'auto-capture', ?, 'ok', 'queued', 0)`);
  for (const id of [1, 2, 4, 5]) insertClaim.run(id, 'wiki_auto_capture');
  insertClaim.run(3, AUTO_CAPTURE_BACKFILL_TOOL);
  insertClaim.run(4, AUTO_CAPTURE_BACKFILL_TOOL);
  const submit = db.prepare(`INSERT INTO agent_work_items
    (project, kind, target, instruction, input, status, completed_by, created_at, updated_at, expires_at)
    VALUES ('tellsafe', ?, ?, '', ?, ?, ?, '2026-11-27', '2026-11-27', '2099-01-01')`);
  const workId = submit.run('wiki_curator', 'wiki-curator', JSON.stringify({
    runs: [{ runId: 3, project: 'tellsafe' }, { runId: 5, project: 'tellsafe', notes, commit }],
    curation: { findings: [] },
  }), 'open', null).lastInsertRowid;
  const completedId = submit.run('wiki_curator', 'old', '{"curation":{}}', 'completed', 'agent').lastInsertRowid;
  const otherId = submit.run('daily_summary', 'other', '{}', 'open', null).lastInsertRowid;
  const captured = [];
  const logs = [];
  let curationCalls = 0;
  const options = {
    projects, log: message => logs.push(message),
    generate: async (_, { runId }) => {
      captured.push(runId);
      if (runId === 4) return { findings: [{ ...lesson, evidence: [{ path: 'made-up.js', commit }] }] };
      return { findings: [lesson] };
    },
    curate: (project, projectId, passId) => runManualWikiCurationPass(db, {
      project, projectId, passId,
      generate: async () => { curationCalls++; return { proposals: [] }; },
    }),
  };
  const counts = await drainLegacyWikiWork(db, options);
  assert.deepEqual(captured, [1, 2, 4, 5]);
  assert.equal(curationCalls, 1);
  assert.deepEqual({ ...counts, rejections: { ...counts.rejections } }, {
    rows: 6, itemsClosed: 1, findingsCreated: 1, seenAgain: 2, rejections: { already_completed: 2, ungrounded_path: 1 },
  });
  assert.match(logs[0], /"findingsCreated":1,"seenAgain":2/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM project_findings_tool_calls WHERE capture_status='queued'").get().n, 0);
  assert.equal(db.prepare("SELECT capture_status FROM project_findings_tool_calls WHERE run_id=3 AND tool='wiki_auto_capture'").get().capture_status, 'completed');
  assert.equal(getAgentWorkItem(db, workId).completedBy, 'orbit');
  assert.equal(getAgentWorkItem(db, completedId).completedBy, 'agent');
  assert.equal(getAgentWorkItem(db, otherId).status, 'open');
  assert.equal((await drainLegacyWikiWork(db, { ...options, generate: assert.fail, curate: assert.fail })).rows, 0);
  // Simulate a stop after recording the curation pass but before closing its item.
  db.prepare("UPDATE agent_work_items SET status = 'open' WHERE id = ?").run(workId);
  assert.equal((await drainLegacyWikiWork(db, { ...options, generate: assert.fail })).itemsClosed, 1);
  assert.equal(curationCalls, 1);
  db.close();
});

test('TellSafe 13011 report fixture produces a lead with command evidence through the covered generator', async () => {
  const { db, row, run } = fixture();
  const r = row(13011);
  db.prepare(`INSERT INTO project_findings_tool_calls(project,run_id,tool,outcome,result_count,query_preview)
    VALUES ('tellsafe',13011,'orbit_findings_search','ok',0,'build Firebase')`).run();
  let calls = 0;
  const generator = createCoveredAutoCaptureGenerator(async (route, body, options) => {
    calls++;
    assert.equal(route, 'wiki_curator');
    assert.equal(options.callType, 'wiki_curator');
    assert.equal(options.model, 'gpt-6-luna');
    assert.equal(options.disableOpenAiFallback, true);
    assert.equal(options.disableAnthropicFallback, true);
    assert.ok(options.signal);
    const input = JSON.parse(body.contents[0].parts[0].text);
    assert.equal(input.notes, notes);
    assert.deepEqual(input.emptySearchQueries, ['build Firebase']);
    assert.match(body.systemInstruction.parts[0].text, /retry with no identified cause/);
    assert.equal(options.reasoningEffort, 'high');
    return { candidates: [{ content: { parts: [{ text: JSON.stringify({ findings: [lesson] }) }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 } };
  }, { price: { input: 1, output: 2 } });
  const result = await run(r, generator);
  assert.equal(result.status, 'completed');
  assert.equal(calls, 1);
  const finding = db.prepare('SELECT * FROM project_findings').get();
  assert.equal(finding.origin_runner, 'auto-capture');
  assert.equal(finding.status, 'lead');
  assert.deepEqual(JSON.parse(finding.evidence), lesson.evidence);
  const call = db.prepare("SELECT * FROM project_findings_tool_calls WHERE tool='wiki_auto_capture'").get();
  assert.equal(call.cost_usd, 0.0002);
  assert.equal(call.user_charge_usd, 0);
  assert.equal(call.input_tokens, 100);
  assert.equal(searchProjectFindings(db, { project: 'tellsafe', query: 'build Firebase' }).length, 1);
  db.close();
});

test('second TellSafe lesson records seen-again, not a near duplicate or a citation; same run is restart-idempotent', async () => {
  const { db, row, run } = fixture();
  await run(row(13011));
  const second = row(13012);
  const result = await run(second, async () => ({ findings: [{ ...lesson,
    assertion: 'TellSafe Firebase config is missing in linked worktrees; NEXT_PUBLIC_FIREBASE_* build-only placeholders let npm run build avoid auth/invalid-api-key.' }] }));
  assert.equal(result.results[0].seen_again, true);
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings_seen_again').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings_events').get().n, 0);
  assert.equal(db.prepare('SELECT cite_count FROM project_findings').get().cite_count, 0);
  assert.equal((await run(second, () => { throw Error('must not call twice'); })).alreadyClaimed, true);
  // Exact fingerprints take the seen-again path too.
  await run(row(13013));
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings_seen_again').get().n, 2);
  ensureProjectFindingsWikiSchema(db);
  assert.equal(db.prepare('SELECT origin_runner FROM project_findings').get().origin_runner, 'auto-capture');
  const pilot = computeProjectFindingsPilotSummary(db, { project: 'tellsafe', projectId: 'tellsafe-id' });
  assert.equal(pilot.recentUsage.seenAgain, 2);
  assert.equal(pilot.recentUsage.autoCapturedByDay[0].count, 1);
  assert.equal(pilot.byRunner.find(item => item.runner === 'auto-capture').findings, 1);
  db.close();
});

test('routine merge and push narration extracts nothing; running rows never dispatch', async () => {
  const { db, row, run } = fixture();
  await run(row(10, 'Merged origin/master, retried git push, deploy succeeded.'), async input => {
    assert.match(input.notes, /Merged origin/);
    assert.match(AUTO_CAPTURE_SYSTEM, /anything restating the diff/);
    return { findings: [] };
  });
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings').get().n, 0);
  assert.equal(await run(row(11, notes, 'running'), () => { throw Error('must not dispatch'); }), null);
  db.close();
});

test('covered outage records a skip and zero user charge without fallback', async () => {
  const { db, row, run } = fixture();
  let calls = 0;
  const generator = createCoveredAutoCaptureGenerator(async () => {
    calls++; throw Object.assign(Error('subscription down'), { code: 'CURATOR_COVERED_UNAVAILABLE' });
  }, { price: { input: 1, output: 2 } });
  const result = await run(row(12), generator);
  assert.equal(result.status, 'skipped');
  assert.equal(calls, 1);
  const call = db.prepare("SELECT * FROM project_findings_tool_calls WHERE tool='wiki_auto_capture'").get();
  assert.equal(call.rejection_reason, 'covered_path_unavailable');
  assert.equal(call.user_charge_usd, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings').get().n, 0);
  db.close();
});

test('candidate validation rejects secrets, foreign-project evidence, overrides and invented evidence', async () => {
  const { db, row, run } = fixture();
  const foreign = { ...lesson, evidence: [{ path: '/projects/orbit/src/server.js', commit }] };
  await run(row(20, notes + ' /projects/orbit/src/server.js'), async () => ({ findings: [foreign] }));
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings').get().n, 0);
  await run(row(21), async () => ({ findings: [{ ...lesson, assertion: 'ghp_' + 'a'.repeat(36) }] }));
  await run(row(22), async () => ({ findings: [{ ...lesson, evidence: [{ path: 'invented.js', commit }] }] }));
  await run(row(23), async () => ({ findings: [{ ...lesson, distinct: true }] }));
  await run(row(24), async () => ({ findings: [{ ...lesson, kind: 'unknown' }] }));
  await run(row(25), async () => ({ findings: [lesson, lesson, lesson, lesson] }));
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings').get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM project_findings_tool_calls WHERE outcome='invalid'").get().n, 6);
  db.close();
});

test('finalization returns before any capture work and verdict stays unchanged while generation is suspended', async () => {
  const { db, row } = fixture();
  row(30);
  let dbReads = 0, generated = false, release;
  const suspended = new Promise(resolve => { release = resolve; });
  const observer = createWikiAutoCaptureObserver({ getDb: () => { dbReads++; return db; }, getProjects: () => projects,
    generate: async () => { generated = true; await suspended; return { findings: [] }; },
    add: args => addAutoCapturedFinding(db, args) });
  observer.notify(30);
  assert.equal(dbReads, 0, 'notification performs no synchronous DB/model work on finalization path');
  assert.equal(generated, false);
  await tick();
  assert.equal(generated, true);
  assert.equal(db.prepare('SELECT verdict FROM prompts WHERE id=30').get().verdict, 'shipped');
  release(); await tick();
  assert.equal(db.prepare('SELECT verdict FROM prompts WHERE id=30').get().verdict, 'shipped');
  db.close();
});

test('covered job deadline bounds a hung provider and ignores late output', async () => {
  let signal;
  const generator = createCoveredAutoCaptureGenerator(async (_route, _body, options) => {
    signal = options.signal; return new Promise(() => {});
  }, { price: { input: 1, output: 2 }, timeoutMs: 5 });
  // Keep the fixture alive while the production deadline's unref timer fires.
  const keepAlive = setInterval(() => {}, 100);
  try { await assert.rejects(generator({ project: 'tellsafe' }, { runId: 31 }), /capture_deadline/); }
  finally { clearInterval(keepAlive); }
  assert.equal(signal.aborted, true);
});

test('pilot uses existing theme-aware Wiki primitives and renders escaped daily counts', () => {
  const source = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const a = source.indexOf('function _wikiGoNoGoRowHtml('), b = source.indexOf('var _wikiCurationRunState', a);
  const context = { esc: s => String(s).replaceAll('<', '&lt;'), escJsAttr: String };
  vm.createContext(context); vm.runInContext(source.slice(a, b), context);
  const html = context._wikiPilotSectionHtml({ pilot: { recentUsage: { autoCapturedByDay: [{ day: '<unsafe>', count: 2 }], seenAgain: 3 } } });
  assert.match(html, /Auto-captured findings per day/);
  assert.match(html, /Lessons seen again/);
  assert.match(html, /&lt;unsafe>: 2/);
  assert.match(html, /wiki-stat/);
  assert.doesNotMatch(html, /#[0-9a-f]{6}/i);
});

test('restart recovers unclaimed terminal reports including archived rows and never retries an interrupted claim', async () => {
  const { db, row, run } = fixture();
  db.prepare(`INSERT INTO project_findings_tool_calls(runner,tool,outcome,created_at)
    VALUES ('auto-capture','wiki_auto_capture_started','ok','2000-01-01')`).run();
  await run(row(40), async () => ({ findings: [] }));
  row(41); row(42); row(43);
  db.exec(`INSERT INTO prompts_archive SELECT * FROM prompts WHERE id=43; DELETE FROM prompts WHERE id=43;`);
  db.prepare(`INSERT INTO project_findings_tool_calls(project,run_id,runner,tool,outcome,capture_status)
    VALUES ('tellsafe',41,'auto-capture','wiki_auto_capture','ok','running')`).run();
  let calls = 0;
  const observer = createWikiAutoCaptureObserver({ getDb: () => db, getProjects: () => projects,
    generate: async () => { calls++; return { findings: [] }; }, add: args => addAutoCapturedFinding(db, args),
    log: message => assert.fail(message), backfill: null });
  observer.start();
  for (let i=0; i<5; i++) await tick();
  assert.equal(calls, 2);
  assert.equal(db.prepare("SELECT capture_status FROM project_findings_tool_calls WHERE run_id=41").get().capture_status, 'skipped');
  assert.equal(db.prepare("SELECT count(*) n FROM project_findings_tool_calls WHERE capture_status='completed'").get().n, 3);
  observer.notify(42); await tick();
  assert.equal(calls, 2);
  db.close();
});

test('home-routed auto-capture duplicates become observations and offline candidates never create unchecked projections', async () => {
  const { createProjectFindingsNode, ensureProjectFindingsHomeSchema } = await import('../src/project-findings-home.js');
  const homeDb = new Database(':memory:'), clientDb = new Database(':memory:');
  for (const db of [homeDb, clientDb]) ensureProjectFindingsHomeSchema(db);
  const home = createProjectFindingsNode({ db: homeDb, nodeId: 'home', project: 'tellsafe', projectId: 'tellsafe-id',
    getHomeNode: () => 'home', getConfig: () => ({ projects }) });
  let online = true;
  const client = createProjectFindingsNode({ db: clientDb, nodeId: 'client', project: 'tellsafe', projectId: 'tellsafe-id',
    getHomeNode: () => 'home', getConfig: () => ({ projects }), transport: { request: async (_node, frame) => {
      if (!online) throw Error('offline');
      return home.receiveFrame(frame, { resolveAuthority: () => ({ authority: 'project-agent', project: 'tellsafe' }) });
    } } });
  const add = runId => client.add({ findings: [lesson], runId, runner: 'auto-capture', observedCommit: commit,
    forwardedCredential: { delegationAuthority: { authority: 'project-agent', requestedProject: 'tellsafe' } } });
  const first = await add(50), second = await add(51);
  assert.ok(first.findings[0].id);
  assert.equal(second.findings[0].seen_again, true);
  assert.equal(homeDb.prepare('SELECT count(*) n FROM project_findings_seen_again').get().n, 1);
  assert.equal(homeDb.prepare('SELECT cite_count FROM project_findings').get().cite_count, 0);
  online = false;
  const offline = await add(52);
  assert.equal(offline.findings[0].error, 'wiki_home_unavailable');
  assert.equal(clientDb.prepare('SELECT count(*) n FROM project_findings').get().n, 0);
  assert.equal(clientDb.prepare('SELECT count(*) n FROM project_findings_spool').get().n, 0);
  homeDb.close(); clientDb.close();
});

// These fixtures are copied from completion_original_report for the named real
// queue rows. They intentionally retain the report's actual SUMMARY/NOTES text
// rather than replacing it with a hand-written test summary.
const realReports = [
  { id: 13086, project: 'cadenze', commit: 'c67dd3d1fb324dff8e7e180c6159d303fa1e1a59',
    summary: 'All six requirements are covered: separate iOS Solo build and Capacitor input; Studio files and mode UI removal; Backing Tracks v2 and Song Chords removal; verification-code exclusion; final-step bundle QA; and the App Review feature inventory. The existing web build is unchanged.',
    notes: 'npx cap copy ios passed; all 400 copied source assets match exactly and the 402-file native public directory passed the bundle guard. npx cap sync ios copied the correct assets but could not install native dependencies because pod is unavailable on Windows; iOS compilation/device acceptance remains pending.' },
  { id: 13126, project: 'studioanchor-reach', commit: '5c52e6dacde942970712a67d5108c09b004d5a00',
    summary: 'Finished the #633 failed-send and verified-sender work already on master. The send worker now refuses an unverified From before Resend and returns a zero-delivery campaign to draft, and the default sender is aligned to the verified sending domain (custom domain when verified, otherwise the Reach subdomain). The #633 migration is applied on the agent database and a rolled-back write proved the new column. The repair script was dry-run only.',
    notes: 'Tests: vitest prompt-633-send-failure, prompt-633-from-check, and settings-hooks, 24 passed. next build compiled and typechecked, then failed prerendering /auth/action with Firebase auth/invalid-api-key because the agent env has no Firebase web config. Prisma client was generated. findings: nothing new' },
  { id: 13133, project: 'orbit', commit: '1b0128b1051741ad12a77f8b96bccfafca86d377',
    summary: 'Added Article 13 as a new MDX post at the given slug with the body pasted verbatim, plus the cover image copied from the named Atlas 07 thumbnail. No existing post covered this topic, so nothing was replaced. The landing build passes and the commit is on origin/master.',
    notes: '`npm run build` rewrites landing/orbit-docs/src/data/public-atlas-paths.json and public-glossary.json (build side effect); these were not staged or committed and are still modified in the worktree. Integration: origin/master already contained my base (merge was a no-op), then pushed HEAD:master (7d6abdb9d..1b0128b10) with pre-push checks passing.' },
  { id: 13136, project: 'orbit', commit: 'de8cb5312e3068bcbdd3c01fc8785ac929465d24',
    summary: 'Updated remote build settlement so a matching running history row keeps the record live through all four existing checks, while later terminal history repairs the in-memory status and durable release intent by exact node/build identity. Focused verification passed and the task commit was pushed to origin/master; the live refresh of intent 4a6e1511 remains unobserved.',
    notes: 'An initial pre-push probe failed on a NO_COLOR warning and timeout; a normal retry with NO_COLOR unset passed every required gate.' },
  { id: 13153, project: 'orbit', commit: 'f129ac7c3b011605476fcf8d96e2b17d0937b270',
    summary: 'Added Article 14 as a NEW post (no existing file covered the topic, so nothing was replaced) with the final copy pasted verbatim, plus the named 1280x720 cover thumbnail. Build passes; commit f129ac7c3 is on origin/master via a direct push (origin/master already contained the branch base, so no merge commit was needed).',
    notes: 'Side effect: `npm run build` modified landing/orbit-docs/src/data/public-atlas-paths.json and public-glossary.json (generated data); these were NOT staged or committed and remain as uncommitted changes in the slot (a `git checkout` to restore them was blocked by the destructive-command guard).' },
  { id: 13170, project: 'tellsafe', commit: '906d109',
    summary: 'Signers now get one emailed copy of the signed waiver on their first signature of a given waiver text, from both save paths (multi-person saveWaiverPeople and legacy single-person respond route). Dedupe uses a plaintext-free waiverReceipts marker created with Firestore create(), the send is wrapped in waitUntil from @vercel/functions, and the marker is deleted if the send throws. Pushed to origin/main (906d109); the production deployment is READY. The live Resend check was not run.',
    notes: 'DEVIATION: sendWaiverReceipt lives in new lib/waiver-receipt-email.ts, not lib/email.ts. lib/email.ts is hashed in scripts/release/backend-baseline.json, so editing it makes verify.mjs fail with "Backend cutover required", and the prompt forbids touching the baseline. The new file mirrors the Resend setup, escapeHtml and idempotency headers from lib/email.ts (small duplication); lib/email.ts is unchanged.' },
];

const routineReport = { id: 13146, project: 'tellsafe', commit: 'a093fa7279e5a542976ff7b20de50c0b550aaad3',
  summary: 'Updated Pro annual pricing across the landing page, /pricing, and in-app billing to show the monthly equivalent and annual total. Release verification and live production HTML checks passed after deployment.',
  notes: 'Integration path: remote push to origin/main; no merge or push retry was needed. Production deployment dpl_3Rgnxzszw1PwoArsDeXh9fEMoKiv is READY.' };

function storedRow(report) {
  return { id: report.id, project: report.project, status: 'completed', completed_at: '2026-11-08T00:00:00.000Z',
    completion_original_report: JSON.stringify({ report: { STATUS: 'Shipped', SUMMARY: report.summary,
      NOTES: report.notes, COMMIT: report.commit } }) };
}

const realLessons = new Map([
  [13086, { assertion: 'On Windows, npx cap sync ios copies Capacitor assets but cannot install native dependencies because pod is unavailable.', kind: 'constraint', scope: 'project', evidence: [{ command: 'npx cap sync ios', outcome: 'could not install native dependencies because pod is unavailable on Windows' }] }],
  [13126, { assertion: 'Reach next build can fail prerendering /auth/action with Firebase auth/invalid-api-key when the agent environment has no Firebase web config.', kind: 'constraint', scope: 'project', evidence: [{ command: 'next build', outcome: 'failed prerendering /auth/action with Firebase auth/invalid-api-key because the agent env has no Firebase web config' }] }],
  [13133, { assertion: 'Orbit npm run build rewrites public Atlas paths and glossary JSON as a generated side effect.', kind: 'behavior', scope: 'project', evidence: [{ command: 'npm run build', outcome: 'rewrites landing/orbit-docs/src/data/public-atlas-paths.json and public-glossary.json' }] }],
  [13136, { assertion: 'Orbit pre-push can fail when NO_COLOR conflicts with FORCE_COLOR; retry with NO_COLOR unset.', kind: 'procedure', scope: 'project', evidence: [{ command: 'NO_COLOR unset', outcome: 'passed every required gate' }] }],
  [13153, { assertion: 'Orbit npm run build rewrites public Atlas paths and glossary JSON as a generated side effect.', kind: 'behavior', scope: 'project', evidence: [{ command: 'npm run build', outcome: 'modified landing/orbit-docs/src/data/public-atlas-paths.json and public-glossary.json' }] }],
  [13170, { assertion: 'TellSafe lib/email.ts is backend-baseline hashed; editing it makes verify.mjs require a backend cutover.', kind: 'constraint', scope: 'project', evidence: [{ path: 'lib/email.ts' }, { path: 'scripts/release/backend-baseline.json' }] }],
]);

test('real stored reports produce five findings and one seen-again while routine narration produces none', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, verdict TEXT, metadata TEXT,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), completed_at TEXT,
    completion_original_report TEXT); CREATE TABLE prompts_archive AS SELECT * FROM prompts WHERE 0;`);
  ensureProjectFindingsWikiSchema(db);
  for (const report of [...realReports, routineReport]) {
    const row = storedRow(report);
    db.prepare(`INSERT INTO prompts(id,project,status,completed_at,completion_original_report) VALUES(?,?,?,?,?)`)
      .run(row.id, row.project, row.status, row.completed_at, row.completion_original_report);
    db.prepare(`INSERT INTO project_findings_tool_calls(project,run_id,runner,tool,outcome,capture_status,result_count,user_charge_usd)
      VALUES(?,?,'auto-capture','wiki_auto_capture','ok','completed',0,0)`).run(row.project, row.id);
  }
  const generatedInputs = [];
  const result = await runWikiAutoCaptureBackfill(db, { projects,
    generate: async (input, { runId }) => { generatedInputs.push(input); return { findings: realLessons.has(runId) ? [realLessons.get(runId)] : [] }; },
    add: args => addAutoCapturedFinding(db, args) });
  assert.equal(result.rows, 7);
  assert.equal(result.findingsCreated, 5);
  assert.equal(result.seenAgain, 1);
  assert.deepEqual(result.rejections, {});
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings').get().n, 5);
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings_seen_again').get().n, 1);
  assert.equal(generatedInputs.find(item => item.project === 'tellsafe' && item.notes.includes('backend-baseline')).summary, realReports.at(-1).summary);
  assert.ok(db.prepare(`SELECT count(*) n FROM project_findings_tool_calls WHERE tool = ? AND user_charge_usd = 0`).get(AUTO_CAPTURE_BACKFILL_TOOL).n >= 8);
  assert.equal((await runWikiAutoCaptureBackfill(db, { projects, generate: assert.fail, add: assert.fail })).alreadyClaimed, true);
  db.close();
});

test('summary falls back to the stored original report and omitted commits are filled before validation', async () => {
  const raw = { status: 'Shipped', summary: '', notes: '', commit,
    originalReport: { STATUS: 'Shipped', SUMMARY: 'Stored summary text.', NOTES: notes, COMMIT: commit } };
  const row = { id: 200, project: 'tellsafe', status: 'completed', completion_original_report: JSON.stringify({ report: raw }) };
  assert.equal(autoCaptureReport(row).summary, 'Stored summary text.');
  const withoutCommit = { ...lesson, evidence: lesson.evidence.map(({ commit: _commit, ...item }) => item) };
  const f = fixture();
  await f.run(f.row(202), async input => {
    assert.ok(input.summary);
    assert.ok(input.notes);
    return { findings: [withoutCommit] };
  });
  assert.equal(JSON.parse(f.db.prepare('SELECT evidence FROM project_findings').get().evidence)[0].commit, commit);
  f.db.close();
});

test('invented commands and unfaithful outcomes are rejected with per-candidate reasons', async () => {
  const { db, row, run } = fixture();
  await run(row(300), async () => ({ findings: [
    { ...lesson, evidence: [{ command: 'invented-command --apply', outcome: 'succeeded', commit }] },
    { ...lesson, evidence: [{ command, outcome: 'invented unrelated deployment result', commit }] },
  ] }));
  const call = db.prepare("SELECT rejection_reason FROM project_findings_tool_calls WHERE run_id=300").get();
  assert.deepEqual(JSON.parse(call.rejection_reason), [
    { candidate: 0, error: 'ungrounded_command' },
    { candidate: 1, error: 'ungrounded_outcome' },
  ]);
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings').get().n, 0);
  db.close();
});

test('backfill defers without a covered session before creating its singleton claim', async () => {
  const { db } = fixture();
  const result = await runWikiAutoCaptureBackfill(db, {
    projects, generate: assert.fail, add: assert.fail, captureAvailable: () => false,
  });
  assert.deepEqual(result, { deferred: true, reason: 'covered_path_unavailable' });
  assert.equal(db.prepare('SELECT count(*) n FROM project_findings_tool_calls WHERE tool = ?')
    .get(AUTO_CAPTURE_BACKFILL_TOOL).n, 0);
  db.close();
});


test('outside-session capture refuses secrets and invented evidence and stores commitless leads', async () => {
  const { db } = fixture();
  const row = { project: 'tellsafe', id: null };
  const session = { harness: 'codex', sessionId: 'outside', size: 100, text: 'The SDK requires src/config.js.' };
  const candidate = { assertion: 'SDK needs a config file.', kind: 'constraint', scope: 'project', evidence: [{ path: 'src/config.js' }] };
  let generated = 0;
  const run = (value, findings) => runWikiAutoCapture(db, { row, projects, session: value,
    resolveCommit: async () => null, generate: async () => { generated++; return { findings }; } });
  const secret = await run({ ...session, text: `GitHub key ${'ghp_' + 'Z'.repeat(36)}` }, [candidate]);
  assert.equal(secret.rejectionReason, 'secret_detected_in_transcript');
  assert.equal(generated, 0);
  const ungrounded = await run({ ...session, size: 101 }, [{ ...candidate, evidence: [{ path: 'invented.js' }] }]);
  assert.equal(ungrounded.results[0].error, 'ungrounded_path');
  const lead = await run({ ...session, size: 102 }, [candidate]);
  assert.ok(lead.results[0].id);
  const stored = db.prepare('SELECT * FROM project_findings WHERE id=?').get(lead.results[0].id);
  assert.equal(stored.observed_commit, null);
  assert.equal(stored.status, 'lead');
  assert.deepEqual(JSON.parse(stored.evidence), candidate.evidence);
  const duplicate = await run({ ...session, size: 103 }, [candidate]);
  assert.equal(duplicate.results[0].seen_again, true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM project_findings').get().n, 1);
  const verifiedCommit = 'b'.repeat(40);
  const committed = await runWikiAutoCapture(db, { row, projects,
    session: { ...session, size: 104, text: `Commit bbbbbbb explains why the worker requires src/worker.js.` },
    resolveCommit: async (root, hash) => hash === 'bbbbbbb' ? verifiedCommit : null,
    generate: async input => {
      assert.equal(input.commit, verifiedCommit);
      return { findings: [{ ...candidate, assertion: 'Worker startup depends on initialization ordering.', evidence: [{ path: 'src/worker.js' }] }] };
    },
  });
  assert.equal(db.prepare('SELECT observed_commit FROM project_findings WHERE id=?').get(committed.results[0].id).observed_commit, verifiedCommit);
  db.close();
});
