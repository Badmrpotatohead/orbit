#!/usr/bin/env node
// CLI wrapper around src/startup-git-sync.js (#6066).
//
// Called by scripts/git-sync-with-safety.sh on app launch. Kept thin: every
// decision lives in the module so it can be exercised in a scratch clone by
// src/startup-git-sync.test.js.
//
// Exit code is always 0 on a completed decision — including "skipped the reset".
// The launcher must not be blocked by this; a stale checkout beats a dead app.

import { spawnSync } from '../src/managed-child-process.js';
import { readFileSync } from 'node:fs';
import { configPath } from '../src/paths.js';
import { DEFAULT_REF, resolveStartupPublishPolicy, resolveStartupWorkspacePolicy, runStartupSync } from '../src/startup-git-sync.js';
import { resolveDevWorkspaceSyncPolicy, runDevWorkspaceSync } from '../src/dev-workspace-sync.js';
import {
  clearStartupWorkspaceSyncDegradation,
  recordStartupWorkspaceSyncDegradation,
} from '../src/startup-workspace-sync-state.js';

const ref = process.argv[2] || DEFAULT_REF;
const cwd = process.cwd();

function configuredPolicies() {
  try {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    return {
      publishPolicy: resolveStartupPublishPolicy(config, cwd),
      workspacePolicy: resolveStartupWorkspacePolicy(config, cwd),
      devWorkspacePolicy: resolveDevWorkspaceSyncPolicy(config, cwd),
    };
  } catch {
    return { publishPolicy: null, workspacePolicy: null, devWorkspacePolicy: null };
  }
}

function git(args, { timeoutMs } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  const timedOut = result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGTERM';
  return {
    ok: !timedOut && result.status === 0,
    stdout: result.stdout || '',
    stderr: result.stderr || result.error?.message || '',
    timedOut,
  };
}

const policies = configuredPolicies();
const outcome = policies.workspacePolicy?.workspaceBranch
  ? runDevWorkspaceSync({
      git,
      policy: policies.devWorkspacePolicy,
      log: message => console.log(message),
    })
  : runStartupSync({
      git,
      ref,
      cwd,
      publishPolicy: policies.publishPolicy,
      workspacePolicy: policies.workspacePolicy,
      patchPath: process.env.ORBIT_STARTUP_SALVAGE_PATCH || null,
      log: message => console.log(message),
    });
if (outcome.ok) {
  clearStartupWorkspaceSyncDegradation();
} else {
  const degradation = recordStartupWorkspaceSyncDegradation({
    project: policies.devWorkspacePolicy?.project || 'orbit',
    cwd,
    reason: outcome.reason || 'startup-sync-failed',
    message: outcome.message || 'Startup workspace synchronization failed.',
    blockingFile: outcome.blockingFile || outcome.dirtyPaths?.[0] || null,
    dirtyPaths: outcome.dirtyPaths || [],
    canonicalBranch: policies.devWorkspacePolicy?.canonicalBranch || null,
    workspaceBranch: policies.devWorkspacePolicy?.workspaceBranch || null,
  });
  console.error(`[startup-git] visible degradation recorded for ${degradation.blockingFile || degradation.reason}`);
}
if (!outcome.ok && outcome.action === 'skip-reset') {
  console.log('[startup-git] sync skipped — launching on the current local state');
}
process.exit(0);
