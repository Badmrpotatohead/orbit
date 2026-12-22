import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import { resolveExistingReadPathByRoots, isPathWithinRoot } from '../mcp-workspace-roots.js';
import { redact } from '../redact.js';

// An allowlist over the shared tool definitions/executor, not a second registry.
const READS = new Set(['orbit_read_file', 'orbit_list_files', 'orbit_grep_file',
  'orbit_code_search', 'orbit_queue_list', 'orbit_get_completions']);
const FILES = new Set(['orbit_read_file', 'orbit_list_files', 'orbit_grep_file']);
const protectedPath = path => path.split(/[\\/]/).some(part =>
  /^(?:\.git|\.orbit|\.orbit-tmp|\.ssh|\.aws|\.env(?:\..*)?|vault(?:\..*)?|credentials(?:\..*)?|config\.json)$/i.test(part));
const denied = () => ({ status: 'denied', sources: [] });

export function createMeetingToolAccess({ getConfig, definitions, nativeExecutor, readProjectKnowledge, connected }) {
  function configFor(project) {
    const config = getConfig();
    if (typeof project !== 'string' || !/^[\w.-]{1,100}$/.test(project) ||
        !Object.hasOwn(config?.projects || {}, project) || !config.projects[project]?.path) throw new Error('Project unavailable');
    return { ...config, projects: { [project]: config.projects[project] }, settings: { ...config.settings, mcpReadExtraFolders: [] } };
  }
  function list(project) {
    if (!project) return [];
    configFor(project);
    const tools = definitions.filter(def => READS.has(def.name)).map(def => ({ name: def.name,
      description: def.description.slice(0, 500), schema: structuredClone(def.inputSchema), readOnly: true }));
    if (readProjectKnowledge) tools.unshift({ name: 'project.knowledge', description: 'Search selected project registry, delta and meeting brief.',
      readOnly: true, schema: { type: 'object', properties: { query: { type: 'string', maxLength: 400 } }, required: ['query'], additionalProperties: false } });
    // Connector classification and project eligibility are re-read at dispatch.
    for (const tool of connected?.list(project) || []) if (tool.readOnly) tools.push(tool);
    return tools;
  }
  async function execute({ project, name, args = {}, signal }) {
    if (signal?.aborted) throw new Error('Cancelled');
    try {
      const config = configFor(project);
      const tool = list(project).find(item => item.name === name);
      if (!tool || !args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 4000) return denied();
      if (Object.hasOwn(args, 'project') && args.project !== project) return denied();
      let scoped = structuredClone(args);
      if (READS.has(name)) {
        // Scope selectors are host-owned. Unknown fields cannot become escape hatches.
        if (Object.keys(scoped).some(key => !Object.hasOwn(tool.schema.properties || {}, key))) return denied();
        if (name === 'orbit_code_search') {
          if (scoped.repo_id || scoped.file_path || scoped.scope && scoped.scope !== 'project') return denied();
          scoped.scope = 'project'; scoped.file_path = config.projects[project].path;
          scoped.limit = Math.min(10, Math.max(1, scoped.limit || 10));
        }
        if (name !== 'orbit_grep_file') scoped.project = project;
      }
      if (!new AjvJsonSchemaValidator().getValidator(tool.schema)(scoped).valid) return denied();
      let sourcePath = name;
      if (FILES.has(name)) {
        const root = resolve(config.projects[project].path);
        const supplied = scoped.path || '.';
        if (typeof supplied !== 'string' || isAbsolute(supplied) || /:|\0/.test(supplied) || protectedPath(supplied)) return denied();
        const target = resolve(root, supplied);
        if (!isPathWithinRoot(target, root)) return denied();
        const physical = resolveExistingReadPathByRoots(target, [{ path: root, kind: 'project' }]);
        if (protectedPath(relative(physical.canonicalRoot, physical.path))) return denied();
        sourcePath = relative(root, target).replace(/\\/g, '/') || '.';
        scoped.path = physical.path;
        if (name === 'orbit_read_file') {
          scoped.startLine = Math.max(1, scoped.startLine || 1);
          scoped.endLine = Math.min(scoped.startLine + 119, scoped.endLine || scoped.startLine + 119);
        }
      }
      let value;
      if (name === 'project.knowledge') return await readProjectKnowledge({ project, query: scoped.query, signal });
      if (name.startsWith('mcp.')) {
        const result = await connected.execute({ project, name, args: scoped, readOnly: true }, { signal });
        if (!result.confirmed) return { status: 'unavailable', sources: [] };
        value = result.value;
      } else value = await nativeExecutor(config, { readRoots: [{ path: config.projects[project].path, kind: 'project' }],
        restrictCodeSearchToProject: true })(name, scoped);
      if (signal?.aborted) throw new Error('Cancelled');
      if (!value || value.error || value.unavailable || ['binary', 'image'].includes(value.type)) return { status: 'unavailable', sources: [] };
      // Keep indexed repository/revision identity in the actual evidence, never
      // describe indexed code as the current checkout. No synthetic search hits.
      const serialized = redact(typeof value.content === 'string' ? value.content : JSON.stringify(value));
      const excerpt = serialized.slice(0, 2600);
      const id = 'tool-' + createHash('sha256').update(project + '\0' + name + '\0' + JSON.stringify(scoped) + '\0' + serialized).digest('hex').slice(0, 24);
      return { status: excerpt ? 'ok' : 'empty', sources: excerpt ? [{ id, path: sourcePath, excerpt,
        ...(serialized.length > excerpt.length ? { truncated: true } : {}) }] : [] };
    } catch {
      if (signal?.aborted) throw new Error('Cancelled');
      return { status: 'unavailable', sources: [] };
    }
  }
  return { list, execute };
}
