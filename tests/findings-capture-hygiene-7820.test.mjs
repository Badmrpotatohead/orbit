import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import { createFindingsToolCategory } from '../src/mcp-tools/findings.js';
import { FINDING_DUPLICATE_SIMILARITY_THRESHOLD, findingDuplicateSimilarity } from '../src/project-findings.js';
import { PROJECT_WIKI_SECTION } from '../src/project-rule-file-contract.js';
import { FINDINGS_CAPTURE_INSTRUCTION } from '../src/prompt-preamble.js';

const commit = 'a'.repeat(40);
const projectRoot = 'C:\\Sivants Projects\\Orbit';
const otherRoot = 'C:\\Sivants Projects\\StudioAnchor';

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT NOT NULL, claimed_by TEXT, metadata TEXT);
    INSERT INTO prompts (id, project, claimed_by) VALUES (11, 'orbit', 'codex');`);
  const category = createFindingsToolCategory({
    getDb: () => db,
    getProject: slug => slug === 'orbit' ? { path: projectRoot } : null,
    getAllProjects: () => ({ orbit: { path: projectRoot }, studioanchor: { path: otherRoot } }),
    readRunHead: () => commit,
  });
  const context = { sessionProjectSlug: 'orbit', mcpSessionId: 'test' };
  const add = async (assertion, evidence, distinct = false) => {
    const response = await category.execute('orbit_findings_add', {
      run_id: 11,
      findings: [{ assertion, kind: 'constraint', scope: 'project', evidence, ...(distinct ? { distinct: true } : {}) }],
    }, context);
    return { response, body: JSON.parse(response.content[0].text) };
  };
  return { db, add };
}

const evidence = path => [{ path, commit }];

test('known corpus duplicate groups refuse the second wording with the first id to cite', async () => {
  const groups = [
    [
      "A queued agent session cannot complete STEP 3's push: bash denies every `git push*` command and no Orbit MCP tool exposes a push, so a verified commit can remain reachable only from its run branch.",
      "Dependency-pool slot runs cannot `git push`: the harness denies bash pattern 'git push*', so isolated-worktree work stays one fast-forward commit ahead on the run branch for Orbit's integration step.",
    ],
    [
      "better-sqlite3 (queue.db / agent-sessions.db) is built against Electron's ABI here, so plain `node script.js` requiring it throws a NODE_MODULE_VERSION mismatch (130 vs 137 observed).",
      "node_modules/better-sqlite3's native binary in this worktree targets NODE_MODULE_VERSION 130 but the running Node needs 137, so tests opening a real better-sqlite3 Database fail with ERR_DLOPEN_FAILED regardless of source changes.",
    ],
    [
      'A commit citing a suffixed prompt tag is blocked at `git push` by the pre-push ledger gate unless that exact label has its own ledger row, even when the base integer is already allocated.',
      'A commit tagged with a collision-suffixed prompt number is blocked by the pre-push prompt-number ledger gate because Orbit mints no ledger assignment for the suffixed label.',
    ],
  ];
  for (const [firstAssertion, secondAssertion] of groups) {
    const { db, add } = fixture();
    const first = await add(firstAssertion, evidence('src/first.js'));
    const second = await add(secondAssertion, evidence('src/second.js'));
    assert.equal(first.response.isError, undefined);
    assert.equal(second.response.isError, undefined);
    assert.equal(second.body.findings[0].duplicate_of, first.body.findings[0].id);
    assert.equal(second.body.findings[0].assertion, firstAssertion);
    assert.equal(second.body.findings[0].hint, 'cite this finding instead');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_findings').get().n, 1);
    db.close();
  }
});

test('overlapping vocabulary with a different mechanism still inserts; distinct override is recorded', async () => {
  const { db, add } = fixture();
  const first = await add('The Electron test wrapper cannot execute Wiki database tests because node:sqlite is unavailable.', evidence('src/wiki.js'));
  const different = await add('The Electron test wrapper times out when a child process keeps an open handle.', evidence('src/wrapper.js'));
  assert.ok(different.body.findings[0].id);
  assert.notEqual(different.body.findings[0].id, first.body.findings[0].id);
  const override = await add('The Electron test wrapper cannot execute Wiki database tests because node:sqlite has no module.', evidence('src/other.js'), true);
  assert.ok(override.body.findings[0].id);
  assert.equal(override.body.findings[0].distinct, true);
  assert.equal(db.prepare('SELECT distinct_override FROM project_findings WHERE id = ?').get(override.body.findings[0].id).distinct_override, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_findings').get().n, 3);
  db.close();
});

test('out-of-project absolute evidence refuses with its registered owner; mixed evidence inserts', async () => {
  const { db, add } = fixture();
  const foreign = await add('StudioAnchor owns this finding.', evidence(`${otherRoot}\\Store\\package.json`));
  assert.equal(foreign.response.isError, true);
  assert.equal(foreign.body.code, 'wrong_project');
  assert.equal(foreign.body.owner_project, 'studioanchor');
  assert.match(foreign.body.error, /studioanchor/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'project_findings'").get().n, 0);
  const mixed = await add('Orbit and StudioAnchor evidence is mixed.', [
    ...evidence(`${otherRoot}\\Store\\package.json`),
    ...evidence(`${projectRoot}\\src\\project-findings.js`),
  ]);
  assert.ok(mixed.body.findings[0].id);
  db.close();
});

test('both capture instructions agree on the exclusions and stay within contract budgets', () => {
  for (const text of [PROJECT_WIKI_SECTION, FINDINGS_CAPTURE_INSTRUCTION]) {
    assert.match(text, /HEAD test failures \(report in completion\)/);
    assert.match(text, /session-only facts/);
    assert.match(text, /another project's findings under its slug/);
    assert.match(text, /After any empty search/);
    assert.match(text, /findings: added <ids>/);
    assert.match(text, /findings: nothing new/);
    assert.match(text, /an add is optional/);
  }
  assert.ok(PROJECT_WIKI_SECTION.length <= 600);
  assert.ok(FINDINGS_CAPTURE_INSTRUCTION.length <= 520);
  assert.equal(FINDING_DUPLICATE_SIMILARITY_THRESHOLD, 0.30);
  assert.ok(findingDuplicateSimilarity('git push denied by session', 'session denies git push') >= 0.30);
});
