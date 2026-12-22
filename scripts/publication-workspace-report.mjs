import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getDatabase } from '../src/db-driver.js';
import { defaultPublishRunGit } from '../src/git-publish-state.js';
import { detectLiveProcessesRootedInWorktree } from '../src/live-worktree-processes.js';
import { configPath as orbitConfigPath, queueDb } from '../src/paths.js';
import {
  PUBLICATION_WORKSPACE_SCHEMA_VERSION,
  PublicationWorkspaceStore,
  collectPublicationWorkspaceInventory,
  inspectPublicationWorkspace,
} from '../src/publication-workspace.js';
import { integrationLockPathFor } from '../src/worktree-run-integration.js';
import {
  enumerateWindowsProcessCwdsNative,
  evaluateWindowsCwdObservation,
} from '../src/windows-publication-cwd-observer.js';

function parseArgs(argv) {
  const result = { configPath: orbitConfigPath, databasePath: queueDb, processScan: true, outputPath: null };
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--config') result.configPath = resolve(String(argv[++index] || ''));
    else if (arg === '--db') result.databasePath = resolve(String(argv[++index] || ''));
    else if (arg === '--output') result.outputPath = resolve(String(argv[++index] || ''));
    else if (arg === '--no-process-scan') result.processScan = false;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return result;
}

function tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function openWorkspaceStore(databasePath) {
  if (!databasePath || !existsSync(databasePath)) return { db: null, store: null, reason: 'workspace-database-unavailable' };
  let db;
  try {
    db = getDatabase(databasePath, { readonly: true, fileMustExist: true });
    if (!tableExists(db, 'publication_workspace_generations')) {
      db.close();
      return { db: null, store: null, reason: 'publication-workspace-schema-unavailable' };
    }
    return { db, store: new PublicationWorkspaceStore(db, { ensureSchema: false }), reason: null };
  } catch (error) {
    try { db?.close(); } catch { /* read-only diagnostic cleanup */ }
    return { db: null, store: null, reason: `workspace-database-unreadable:${error?.code || error?.name || 'unknown'}` };
  }
}

function git(cwd, args) {
  const result = defaultPublishRunGit(cwd, args, { timeoutMs: 15_000 });
  return { ...result, ok: result?.ok ?? result?.status === 0 };
}

function expectedBaseFor(lane) {
  const canonicalRef = lane.targets?.length === 1 ? lane.targets[0].canonicalRef : null;
  const result = lane.canonicalRoot
    ? git(lane.canonicalRoot, ['rev-parse', '--verify', canonicalRef || 'HEAD'])
    : { ok: false };
  return result.ok ? String(result.stdout || '').trim().toLowerCase() : null;
}

async function inspectProcesses(lane, enabled, windowsSnapshot = null) {
  const filesExamined = [
    ...new Set([
      ...(lane.checkoutPaths || []),
      ...(lane.worktrees || []).map(item => item.physicalPath || item.path),
      lane.workspacePath,
    ].filter(Boolean)),
  ].sort();
  if (!enabled || !lane.workspacePath || !existsSync(lane.workspacePath)) {
    return {
      complete: false,
      processes: [],
      diagnostics: [{ source: 'phase2-report', error: enabled ? 'workspace path unavailable' : 'process scan disabled' }],
      filesExamined,
      processesExamined: [],
      authority: 'unavailable',
    };
  }
  if (process.platform === 'win32') {
    if (!windowsSnapshot) {
      return evaluateWindowsCwdObservation({
        workspacePath: lane.workspacePath,
        snapshot: { method: 'windows-native-peb-current-directory-v1' },
        registryEnumerationComplete: false,
      });
    }
    return evaluateWindowsCwdObservation({
      workspacePath: lane.workspacePath,
      snapshot: windowsSnapshot,
      registeredProcesses: [],
      registryEnumerationComplete: false,
    });
  }
  const result = await detectLiveProcessesRootedInWorktree({ worktreePath: lane.workspacePath });
  return {
    platformContract: 'non-windows-proc-cwd-v1',
    complete: result.diagnostics.length === 0,
    processes: result.processes,
    diagnostics: result.diagnostics,
    filesExamined,
    processesExamined: result.processes.map(item => ({ pid: item.pid, command: item.command, source: item.source })),
    authority: 'non-windows-process-cwd-separate-contract',
  };
}

export async function readPublicationWorkspaceReport({ configPath, databasePath = queueDb, processScan = true } = {}) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const inventory = collectPublicationWorkspaceInventory({ projects: config.projects || {}, runGit: git });
  const state = openWorkspaceStore(databasePath);
  try {
    let windowsSnapshot = null;
    if (processScan && process.platform === 'win32') {
      try { windowsSnapshot = await enumerateWindowsProcessCwdsNative(); } catch (error) {
        windowsSnapshot = {
          method: 'windows-native-peb-current-directory-v1',
          architecture: process.arch,
          enumerationComplete: false,
          stableEnumeration: false,
          registryEnumerationComplete: false,
          processes: [],
          inaccessibleProcesses: [{ reason: 'observer-failure', detail: error?.code || error?.message || String(error) }],
          processRaces: [],
        };
      }
    }
    const lanes = [];
    for (const lane of inventory.repositoryLanes) {
      const current = state.store?.latestGeneration(lane.repositoryIdentity) || null;
      const processEvidence = await inspectProcesses(lane, processScan, windowsSnapshot);
      const expectedBase = expectedBaseFor(lane);
      const lockPath = lane.canonicalRoot ? integrationLockPathFor(lane.canonicalRoot) : null;
      const inspection = await inspectPublicationWorkspace({
        inventoryLane: lane,
        workspacePath: lane.workspacePath,
        expectedBase,
        owner: current?.owner || null,
        processEvidence,
        foreignLock: lockPath && existsSync(lockPath) ? { path: lockPath, state: 'present' } : null,
        runGit: git,
      });
      lanes.push({
        repositoryIdentity: lane.repositoryIdentity,
        aliases: lane.aliases,
        selectedWorkspace: lane.workspacePath,
        canonicalRoot: lane.canonicalRoot,
        targetRefs: lane.targets,
        ownership: current,
        ownershipState: current ? 'recorded-reproof-required' : 'unowned',
        expectedBase,
        inspection,
        blockedReason: inspection.blockers[0]?.code || null,
        wouldBeEligibleForFutureAuthorityTurn: inspection.eligible,
      });
    }
    return {
      schemaVersion: PUBLICATION_WORKSPACE_SCHEMA_VERSION,
      diagnosticOnly: true,
      publicationAuthorityGranted: false,
      inventory,
      ownershipStore: { available: Boolean(state.store), reason: state.reason },
      lanes,
      remainingPhase3Blockers: [
        'receipt-authoritative replacement fields',
        'complete fail-closed writer gates',
        'live canary cutover',
      ],
    };
  } finally {
    state.db?.close();
  }
}

async function main() {
  const options = parseArgs(process.argv);
  const report = await readPublicationWorkspaceReport(options);
  const output = `${JSON.stringify(report, null, 2)}\n`;
  if (options.outputPath) writeFileSync(options.outputPath, output);
  else process.stdout.write(output);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  await main();
}
