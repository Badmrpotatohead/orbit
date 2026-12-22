import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * @typedef {Object} HandlerContext
 * @property {string} worktreePath
 * @property {string} projectSlug
 * @property {string} projectPath
 * @property {number} sessionId
 * @property {string} branch
 * @property {string|null} configDir - Orbit handler only, null otherwise
 * @property {Record<string,string>} env
 * @property {(line: string) => void} log
 */

/**
 * @typedef {Object} PrebuildResult
 * @property {boolean} ok
 * @property {Array<{name: string, ok: boolean, durationMs: number, output: string}>} steps
 * @property {boolean} skipped
 * @property {string} [error]
 */

/**
 * @typedef {Object} PreviewProcess
 * @property {'node-server'|'dev-server'|'static'|'none'} kind
 * @property {number|null} pid
 * @property {number} port
 * @property {string} handlerId
 * @property {string} worktreePath
 * @property {string} logPath
 * @property {string} startedAt - ISO 8601
 */

export function readPackageJson(projectPath) {
  try {
    return JSON.parse(readFileSync(join(projectPath, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

export function hasDep(pkg, name) {
  return Boolean(pkg?.dependencies?.[name] || pkg?.devDependencies?.[name]);
}

export const ConfiguredServerHandler = {
  id: 'configured-server',
  label: 'Configured Server',
  priority: 100,
  canPreview: true,

  detect(_project, projectConfig = {}) {
    return Array.isArray(projectConfig.servers) && projectConfig.servers.length > 0;
  },

  async prebuild(_ctx) {
    return { ok: true, skipped: true, steps: [] };
  },

  getServerConfig(projectConfig = {}) {
    return Array.isArray(projectConfig.servers) ? projectConfig.servers[0] : null;
  },

  async startPreview(ctx, port) {
    return {
      kind: 'dev-server',
      pid: null,
      port,
      handlerId: 'configured-server',
      worktreePath: ctx.worktreePath,
      logPath: '',
      startedAt: new Date().toISOString(),
    };
  },

  async stopPreview(_proc) {},

  previewUrl(port) {
    return `http://localhost:${port}`;
  },

  async healthcheck(port) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2000);
      const r = await fetch(`http://localhost:${port}/health`, { signal: ctrl.signal });
      clearTimeout(t);
      return r.ok;
    } catch {
      return false;
    }
  },
};

export const StaticFileHandler = {
  id: 'static-file',
  label: 'Static Files',
  priority: 0,
  canPreview: true,

  detect(_project, _projectConfig = {}) {
    return true;
  },

  async prebuild(_ctx) {
    return { ok: true, skipped: true, steps: [] };
  },

  getServerConfig() {
    return { command: 'npx serve .', port: 0, cwd: '.' };
  },

  async startPreview(_ctx, port) {
    return {
      kind: 'static',
      pid: null,
      port,
      handlerId: 'static-file',
      worktreePath: _ctx.worktreePath,
      logPath: '',
      startedAt: new Date().toISOString(),
    };
  },

  async stopPreview(_proc) {},

  previewUrl(_port) {
    return `http://localhost:${_port}`;
  },

  async healthcheck(port) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2000);
      const r = await fetch(`http://localhost:${port}`, { signal: ctrl.signal });
      clearTimeout(t);
      return r.ok;
    } catch {
      return false;
    }
  },
};

export const UnknownProjectHandler = StaticFileHandler;

export const HANDLERS = [ConfiguredServerHandler, StaticFileHandler];

export function detectHandler(project, projectConfig = {}) {
  return HANDLERS
    .slice()
    .sort((a, b) => b.priority - a.priority)
    .find(h => {
      try {
        return h.detect(project, projectConfig);
      } catch {
        return false;
      }
    }) || StaticFileHandler;
}
