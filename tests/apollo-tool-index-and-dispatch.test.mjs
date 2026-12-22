// Apollo's tool surface: a small always-loaded CORE set plus a name index and a
// find/call pair that reaches everything else.
//
// Why: Apollo's model-facing tools were entirely READ-ONLY (no project creation, no
// queueing) and every schema shipped on every request. Loading all ~145 schemas costs
// ~18.4k tokens per turn — tools render at position 0, so it is paid on every call.
// Anthropic ships this natively (tool search + defer_loading), but Apollo's default
// path is Gemini via Sivants credits where that does not exist, so the index is built
// here and works on any provider.
import assert from 'node:assert/strict';
import test from 'node:test';

import { ORBIT_TOOL_DEFS, createToolExecutor } from '../src/tools.js';
import { APOLLO_MODEL_FACING_TOOL_NAMES } from '../src/apollo/apollo-tool-schema.js';

const exec = createToolExecutor({ projects: {} }, {});
const coreNames = new Set(APOLLO_MODEL_FACING_TOOL_NAMES);

test('the core set stays bounded — the whole point is not shipping every schema', () => {
  const core = JSON.stringify(ORBIT_TOOL_DEFS.filter((d) => coreNames.has(d.name)));
  const all = JSON.stringify(ORBIT_TOOL_DEFS);
  const coreTokens = core.length / 4;
  const allTokens = all.length / 4;

  // Measured 2026-09-19 on 158 ORBIT_TOOL_DEFS entries (chars/4):
  //   read half (ALLOWED_APOLLO_TOOLS, 84 tools)        ~9,696
  //   gated write half (APOLLO_GATED_WRITE_TOOLS, 22)   ~3,654   <- added by #7648
  //   core total                                       ~13,350
  //   every tool                                       ~20,923
  //   saving vs loading everything                      ~7,573
  // The old 6,000 ceiling was already exceeded at HEAD (9,696) because #7123 grew
  // the read half to 84 tools; it had stopped being a live gate. These bounds are
  // set from the measurement above with room for a few additions, so the test fails
  // again when the surface actually grows. Re-measure before changing either number.
  assert.ok(coreTokens < 15000,
    `core schemas ~${Math.round(coreTokens)} tokens — too big; move something behind orbit_find_tool`);
  assert.ok(allTokens - coreTokens > 6000,
    'the saving vs loading everything should be substantial; if not, revisit the split');
});

test('the discovery pair is always loaded, or nothing else is reachable', () => {
  assert.ok(coreNames.has('orbit_find_tool'), 'orbit_find_tool must be in the core set');
  assert.ok(coreNames.has('orbit_call_tool'), 'orbit_call_tool must be in the core set');
});

test('the co-pilot essentials are loaded — Apollo could not create a project or queue work', () => {
  for (const name of ['orbit_create_project', 'orbit_queue_prompt', 'orbit_git_status']) {
    assert.ok(coreNames.has(name), `${name} should be in the always-loaded core set`);
  }
});

test('the secret-reading vault tool is NOT in the always-loaded set', () => {
  // orbit_vault_list (names only) is core; orbit_vault_get returns secret VALUES and
  // must stay behind an explicit lookup rather than sitting in every prompt.
  assert.equal(coreNames.has('orbit_vault_get'), false);
});

test('orbit_find_tool returns usable schemas for a non-core tool', async () => {
  // #7648 put the common writers (orbit_vercel_deploy among them) into the core
  // set, so the old 'vercel deploy' query no longer reaches a NON-core tool. Godot
  // is deliberately outside both halves of the surface and is what this test needs.
  const res = await exec('orbit_find_tool', { query: 'godot scene', limit: 3 });
  assert.ok(Array.isArray(res.matches) && res.matches.length > 0, 'expected matches');
  const hit = res.matches[0];
  assert.ok(hit.name.startsWith('orbit_'), 'match should be a real tool name');
  assert.ok(hit.inputSchema, 'a match without a schema is useless — the model cannot call it');
  assert.equal(coreNames.has(hit.name), false, 'this test is only meaningful for a NON-core tool');
});

test('orbit_find_tool ranks name matches above description matches', async () => {
  const res = await exec('orbit_find_tool', { query: 'git', limit: 5 });
  assert.match(res.matches[0].name, /git/, 'a name match should outrank a description mention');
});

test('orbit_find_tool handles empty query and no-match without throwing', async () => {
  assert.ok((await exec('orbit_find_tool', { query: '   ' })).error);
  const none = await exec('orbit_find_tool', { query: 'zzzzznotarealthing' });
  assert.deepEqual(none.matches, []);
  assert.ok(none.hint, 'a no-match should tell the model what to try next');
});

test('orbit_call_tool dispatch is transparent — same result as calling directly', async () => {
  const direct = await exec('orbit_read_file', {});
  const viaCall = await exec('orbit_call_tool', { name: 'orbit_read_file', args: {} });
  assert.deepEqual(viaCall, direct);

  // Omitted args must not throw — models routinely leave it off.
  assert.deepEqual(await exec('orbit_call_tool', { name: 'orbit_read_file' }), direct);
});

test('orbit_call_tool refuses unknown names and cannot recurse into itself', async () => {
  assert.match((await exec('orbit_call_tool', { name: 'orbit_not_a_tool' })).error, /Unknown tool/);
  assert.match((await exec('orbit_call_tool', { name: 'orbit_call_tool', args: {} })).error, /cannot invoke/);
  assert.match((await exec('orbit_call_tool', { name: 'orbit_find_tool', args: {} })).error, /cannot invoke/);
  assert.ok((await exec('orbit_call_tool', {})).error, 'missing name must error, not throw');
});

test('every core tool name resolves to a real definition', () => {
  const defined = new Set(ORBIT_TOOL_DEFS.map((d) => d.name));
  const missing = [...coreNames].filter((n) => !defined.has(n));
  assert.deepEqual(missing, [], `core names with no definition: ${missing.join(', ')}`);
});
