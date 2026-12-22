import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** The pool helper inherits Electron's executable in production. */
export function poolWorkerRuntime({ electronVersion = process.versions.electron, abi = process.versions.modules } = {}) {
  return Object.freeze({ type: electronVersion ? 'electron' : 'node', abi: String(abi || '') || null });
}

export function poolWorkerRuntimeReadiness(worktreeConfig, { workerRuntime = poolWorkerRuntime() } = {}) {
  if (!worktreeConfig || worktreeConfig.dependencyMode !== 'pool') {
    return Object.freeze({ provisionable: true, reason: null });
  }
  // nativeRuntime identifies the ABI target for native dependencies. A project
  // with no declared native modules has no ABI-sensitive artifact for the pool
  // helper's host runtime to conflict with, so do not turn metadata into a
  // permanent provisioning gate.
  const nativeModules = Array.isArray(worktreeConfig.nativeModules) ? worktreeConfig.nativeModules : [];
  if (nativeModules.length === 0) {
    return Object.freeze({ provisionable: true, reason: null });
  }
  const configured = String(worktreeConfig.nativeRuntime || '');
  if (configured !== workerRuntime.type) {
    return Object.freeze({
      provisionable: false,
      reason: `dependency-pool native runtime mismatch: configured '${configured}' but pool worker executes under '${workerRuntime.type}' (ABI ${workerRuntime.abi || 'unknown'})`,
    });
  }
  return Object.freeze({ provisionable: true, reason: null });
}

export const POOL_WORKER_RUNTIME_SAFETY_REFUSAL_CODE = 'POOL_WORKER_RUNTIME_SAFETY_REFUSAL';

export function assertPoolWorkerRuntimeCompatibility(worktreeConfig, { workerRuntime = poolWorkerRuntime() } = {}) {
  const readiness = poolWorkerRuntimeReadiness(worktreeConfig, { workerRuntime });
  if (!readiness.provisionable) {
    const error = new Error(readiness.reason);
    error.code = POOL_WORKER_RUNTIME_SAFETY_REFUSAL_CODE;
    error.kind = 'safety_refusal';
    throw error;
  }
  return true;
}

export function auditIsolationPrerequisites({ projects = {}, db = null, workerRuntime = poolWorkerRuntime(), exists = existsSync } = {}) {
  const rows = [];
  for (const [slug, project] of Object.entries(projects || {})) {
    const config = project?.settings?.worktree;
    if (config?.isolation !== 'required' || config?.dependencyMode !== 'pool') continue;
    const projectPath = String(project?.path || '');
    const packageJson = projectPath && exists(join(resolve(projectPath), 'package.json'));
    const poolCount = db ? Number(db.prepare("SELECT COUNT(*) AS count FROM worktree_dependency_pool WHERE slug = ?").get(slug)?.count || 0) : 0;
    const runtimeReadiness = poolWorkerRuntimeReadiness(config, { workerRuntime });
    let reason = runtimeReadiness.reason;
    if (!reason && !packageJson) reason = 'unprovisionable: project has no package.json; scaffolded npm ci must not be attempted';
    if (!reason && poolCount === 0) reason = 'dependency pool is missing; explicit operator provisioning is required';
    rows.push({ slug, isolation: config.isolation, dependencyMode: config.dependencyMode, poolCount, packageJson, provisionable: !!packageJson && runtimeReadiness.provisionable, reason });
  }
  return rows;
}
