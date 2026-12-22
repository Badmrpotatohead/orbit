import assert from 'node:assert/strict';
import test from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CONTROL_PLANE_WRITE_TOOLS,
  MIXED_MODE_CONTROL_PLANE_RESOLVERS,
  MIXED_MODE_REPO_EFFECT_RESOLVERS,
  PROJECT_REPO_WRITE_TOOLS,
  REPO_EFFECT_CONTROL_PLANE_WRITE,
  REPO_EFFECT_PROJECT_REPO_WRITE,
  REPO_EFFECT_READ_ONLY,
  classifyMcpRepositoryEffect,
  mcpCallNeedsProjectWorktree,
} from '../src/mcp-repo-effect-classifier.js';
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const effectOf = (tool, args = {}, platform = 'win32') =>
  classifyMcpRepositoryEffect(tool, args, { platform }).effect;

test('#7179a every built-in MCP tool has exactly one repository-worktree classification', () => {
  const toolNames = extractBuiltInMcpToolNames(root);

  const unclassified = toolNames.filter((name) => (
    classifyMcpRepositoryEffect(name, {}).resolvedFrom === 'unclassified-write'
  ));
  assert.deepEqual(
    unclassified,
    [],
    `Write-inventory tools with no repository classification: ${unclassified.join(', ')}. `
    + 'Add each to PROJECT_REPO_WRITE_TOOLS, CONTROL_PLANE_WRITE_TOOLS, or a mixed-mode resolver '
    + 'in src/mcp-repo-effect-classifier.js.',
  );

  // Every classified name appears in exactly one table. Checking all four —
  // rather than only the project-repo set against the other three — is what
  // catches a name added to both resolver tables at once (#7574).
  const memberships = new Map();
  for (const [tableName, table] of Object.entries({
    PROJECT_REPO_WRITE_TOOLS,
    CONTROL_PLANE_WRITE_TOOLS,
    MIXED_MODE_REPO_EFFECT_RESOLVERS,
    MIXED_MODE_CONTROL_PLANE_RESOLVERS,
  })) {
    for (const name of (table instanceof Set ? [...table] : Object.keys(table))) {
      const seen = memberships.get(name) || [];
      seen.push(tableName);
      memberships.set(name, seen);
    }
  }
  const doubleClassified = [...memberships]
    .filter(([, tables]) => tables.length > 1)
    .map(([name, tables]) => `${name} (${tables.join(' + ')})`);
  assert.deepEqual(doubleClassified, [], `Tools classified more than once: ${doubleClassified.join(', ')}`);

  // A name in a table the classifier no longer consults would be silently
  // unreachable; all four tables are live, so all four are checked.
  const stale = [...memberships.keys()].filter((name) => !toolNames.includes(name));
  assert.deepEqual(stale, [], `Repository-effect classifier names tools that are no longer registered: ${stale.join(', ')}`);
});

test('#7179a the repository classifier is narrower than the broad MCP write inventory', () => {
  // Every repository write is a write in the broad inventory, so acting-node
  // provenance and authorization keep applying unchanged. The reverse is not
  // true: control-plane writes stay writes for security purposes while needing
  // no project worktree.
  for (const name of PROJECT_REPO_WRITE_TOOLS) {
    assert.ok(MCP_WRITE_TOOL_NAMES.has(name), `${name} must remain in MCP_WRITE_TOOL_NAMES`);
    assert.equal(MCP_READ_TOOL_NAMES.has(name), false, `${name} must not also be a read tool`);
  }
  for (const name of CONTROL_PLANE_WRITE_TOOLS) {
    assert.ok(MCP_WRITE_TOOL_NAMES.has(name), `${name} must remain in MCP_WRITE_TOOL_NAMES`);
  }
  for (const name of MCP_READ_TOOL_NAMES) {
    assert.equal(effectOf(name), REPO_EFFECT_READ_ONLY, `${name} is a read tool and must classify read_only`);
  }
});

test('#7179a control-plane bookkeeping never requires a project worktree', () => {
  assert.equal(effectOf('orbit_vault_delegate_exec', { confirm: false }), REPO_EFFECT_READ_ONLY);
  assert.equal(effectOf('orbit_vault_delegate_exec', { confirm: true }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(mcpCallNeedsProjectWorktree('orbit_vault_delegate_exec', { confirm: true }), false);
  // The three named in the #7179a report: completion registration looped,
  // settings saves provisioned instead of saving (#7178), and session control
  // must stay reachable when a worktree cannot be made.
  assert.equal(effectOf('orbit_register_completion', { project: 'orbit' }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_set_project_setting', { project: 'orbit', key: 'x', value: '1' }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_start_worktree_session', { project: 'orbit' }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_resume_worktree_session', {}), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_end_worktree_session', { project: 'orbit' }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_rearm_dependency_guard', { project: 'orbit', confirm: true }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_write_context', { project: 'orbit', name: 'specification' }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_append_context', { project: 'orbit', name: 'specification', content: 'x' }), REPO_EFFECT_CONTROL_PLANE_WRITE);

  for (const name of [
    'orbit_register_completion',
    'orbit_set_project_setting',
    'orbit_queue_prompt',
    'orbit_board_write',
    'orbit_findings_add',
    'orbit_note_send',
    'orbit_lock_file',
    'orbit_vault_set',
    'orbit_write_context',
    'orbit_append_context',
  ]) {
    assert.equal(mcpCallNeedsProjectWorktree(name, { project: 'orbit' }), false, `${name} must not require a worktree`);
  }
});

test('#7179a mixed-mode tools resolve from their arguments, not their names', () => {
  // #7574 — every handoff write mode targets <project>/context/handoffs/, which
  // is canonical context documentation rather than source, so none of them
  // needs a worktree. Read mode is still honestly read_only.
  assert.equal(effectOf('orbit_handoff', { mode: 'read', project: 'orbit' }), REPO_EFFECT_READ_ONLY);
  assert.equal(effectOf('orbit_handoff', { mode: 'READ', project: 'orbit' }), REPO_EFFECT_READ_ONLY);
  assert.equal(effectOf('orbit_handoff', { project: 'orbit', content: 'x' }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_handoff', { mode: 'write', project: 'orbit' }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_handoff', { mode: 'update_project_default', project: 'orbit' }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_handoff', { mode: 'update_default', project: 'orbit' }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_handoff', { mode: 'update_shared_default', confirm: true }), REPO_EFFECT_CONTROL_PLANE_WRITE);

  assert.equal(effectOf('orbit_exec_shell', { project: 'orbit', command: 'git status --short' }), REPO_EFFECT_READ_ONLY);
  assert.equal(
    effectOf('orbit_exec_shell', { project: 'orbit', command: 'powershell -Command "Get-Content package.json"' }),
    REPO_EFFECT_READ_ONLY,
  );
  assert.equal(effectOf('orbit_exec_shell', { project: 'orbit', command: 'npm run build' }), REPO_EFFECT_PROJECT_REPO_WRITE);

  assert.equal(effectOf('orbit_stash_resolve', { project: 'orbit', action: 'show' }), REPO_EFFECT_READ_ONLY);
  assert.equal(effectOf('orbit_stash_resolve', { project: 'orbit', action: 'pop' }), REPO_EFFECT_PROJECT_REPO_WRITE);

  // Scaffolding writes docs and config (ORBIT.md, .gitignore, .mcp.json,
  // context/workflow.md), the same class #7462 exempted for context writes.
  assert.equal(effectOf('orbit_scaffold', { project: 'orbit', dry_run: true }), REPO_EFFECT_READ_ONLY);
  assert.equal(effectOf('orbit_scaffold', { project: 'orbit' }), REPO_EFFECT_CONTROL_PLANE_WRITE);

  assert.equal(effectOf('orbit_devtools', { action: 'dom_query', selector: '#a' }), REPO_EFFECT_READ_ONLY);
  assert.equal(effectOf('orbit_devtools', { action: 'evaluate', expression: '1' }), REPO_EFFECT_CONTROL_PLANE_WRITE);

  assert.equal(effectOf('orbit_cleanup_old_logs', { dryRun: true }), REPO_EFFECT_READ_ONLY);
  assert.equal(effectOf('orbit_cleanup_old_logs', {}), REPO_EFFECT_CONTROL_PLANE_WRITE);

  assert.equal(effectOf('orbit_bootstrap_from_git', { project: 'orbit', dryRun: true }), REPO_EFFECT_READ_ONLY);
  assert.equal(effectOf('orbit_bootstrap_from_git', { project: 'orbit', dryRun: false }), REPO_EFFECT_CONTROL_PLANE_WRITE);

  assert.equal(effectOf('orbit_neon_query', { sql: 'SELECT 1' }), REPO_EFFECT_READ_ONLY);
  assert.equal(effectOf('orbit_neon_query', { sql: '/* orbit:write */ UPDATE t SET a = 1' }), REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(effectOf('orbit_supabase_query', { sql: 'SELECT 1' }), REPO_EFFECT_READ_ONLY);
  assert.equal(effectOf('orbit_supabase_query', { sql: '/* orbit:write */ DELETE FROM t' }), REPO_EFFECT_CONTROL_PLANE_WRITE);
});

test('#7179a repository writes still require a worktree and unknown tools stay conservative', () => {
  for (const name of ['orbit_write_file', 'orbit_delete_file', 'orbit_run_script']) {
    assert.equal(mcpCallNeedsProjectWorktree(name, { project: 'orbit', path: 'C:/p/a.js' }), true, `${name} must require a worktree`);
  }
  // A plugin-supplied tool CI cannot enumerate keeps today's behaviour: it
  // reaches its handler without provisioning, and is never reported read_only.
  const plugin = classifyMcpRepositoryEffect('some_plugin_tool', {});
  assert.equal(plugin.effect, REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(plugin.resolvedFrom, 'unclassified');
});

test('#7574 the worktree gate covers code writes only, never documentation or control plane', () => {
  // Operator rule: the gate exists because of code changes. Every tool below
  // writes documentation, configuration, run evidence, or drives an external or
  // local service. Each handler was read before it moved, and none of them
  // writes project source.
  for (const name of [
    'orbit_register_diary',
    'orbit_server_start',
    'orbit_godot_launch_editor',
    'orbit_godot_run_project',
    'orbit_godot_stop_project',
    'orbit_vercel_deploy',
    'orbit_railway_deploy',
    'orbit_github_pr',
  ]) {
    assert.equal(mcpCallNeedsProjectWorktree(name, { project: 'orbit' }), false, `${name} must not require a worktree`);
    assert.equal(CONTROL_PLANE_WRITE_TOOLS.has(name), true, `${name} belongs in CONTROL_PLANE_WRITE_TOOLS`);
  }

  // orbit_handoff writes <project>/context/handoffs/*.md. ChatGPT was refused
  // working_session_required on exactly this call.
  assert.equal(mcpCallNeedsProjectWorktree('orbit_handoff', { mode: 'write', project: 'orbit' }), false);
  assert.equal(mcpCallNeedsProjectWorktree('orbit_handoff', { project: 'orbit' }), false);

  // The code paths keep their worktree. This is the half of the rule that must
  // not drift while the other half is being widened.
  for (const name of ['orbit_write_file', 'orbit_delete_file', 'orbit_benchmark_apply', 'orbit_run_script']) {
    assert.equal(mcpCallNeedsProjectWorktree(name, { project: 'orbit' }), true, `${name} must require a worktree`);
  }
  for (const name of ['orbit_godot_add_node', 'orbit_godot_create_scene', 'orbit_godot_save_scene']) {
    assert.equal(mcpCallNeedsProjectWorktree(name, { project: 'orbit' }), true, `${name} must require a worktree`);
  }
  assert.equal(mcpCallNeedsProjectWorktree('orbit_exec_shell', { project: 'orbit', command: 'npm run build' }, 'win32'), true);
  assert.equal(mcpCallNeedsProjectWorktree('orbit_stash_resolve', { project: 'orbit', action: 'pop' }), true);

  // The tables are the mechanism, not the verdict: no control-plane resolver
  // may ever return project_repo_write, which is exactly what lets
  // applyWorkingSessionSchema drop the working_session suffix for its tool.
  for (const [name, resolver] of Object.entries(MIXED_MODE_CONTROL_PLANE_RESOLVERS)) {
    for (const args of [{}, { mode: 'write' }, { dry_run: false }, { dryRun: false }, { action: 'evaluate' }]) {
      assert.notEqual(
        resolver(args, { platform: 'win32' }),
        REPO_EFFECT_PROJECT_REPO_WRITE,
        `${name} must never resolve to a repository write`,
      );
    }
    assert.equal(mcpCallNeedsProjectWorktree(name, {}), false, `${name} must not require a worktree`);
  }
});
