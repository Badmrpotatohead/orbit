import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as acorn from 'acorn';

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (['loc', 'start', 'end', 'range'].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const child of value) {
        if (child && typeof child.type === 'string') walk(child, visit);
      }
    } else if (value && typeof value.type === 'string') {
      walk(value, visit);
    }
  }
}

function literalToolNames(arrayExpression) {
  const names = [];
  const spreads = [];
  for (const element of arrayExpression?.elements || []) {
    if (element?.type === 'SpreadElement' && element.argument?.type === 'Identifier') {
      spreads.push(element.argument.name);
      continue;
    }
    if (element?.type !== 'ObjectExpression') continue;
    const nameProperty = element.properties.find((property) => (
      property?.type === 'Property'
      && !property.computed
      && ((property.key?.type === 'Identifier' && property.key.name === 'name') || property.key?.value === 'name')
    ));
    if (nameProperty?.value?.type === 'Literal' && typeof nameProperty.value.value === 'string') {
      names.push(nameProperty.value.value);
    }
  }
  return { names, spreads };
}

function findArrayInitializer(source, predicate) {
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  let found = null;
  walk(ast, (node) => {
    if (found || node.type !== 'VariableDeclarator') return;
    const array = node.init?.type === 'ArrayExpression'
      ? node.init
      : (node.init?.type === 'CallExpression'
        && node.init.callee?.type === 'MemberExpression'
        && node.init.callee.object?.name === 'Object'
        && node.init.callee.property?.name === 'freeze'
        && node.init.arguments?.[0]?.type === 'ArrayExpression'
        ? node.init.arguments[0]
        : null);
    if (array && predicate(node)) found = array;
  });
  return found;
}

export function extractBuiltInMcpToolNames(root) {
  const serverSource = readFileSync(join(root, 'src', 'mcp-server.js'), 'utf8');
  const rawToolDefs = findArrayInitializer(serverSource, (node) => node.id?.type === 'Identifier' && node.id.name === 'rawToolDefs');
  if (!rawToolDefs) throw new Error('Could not find buildRegisteredTools rawToolDefs array in src/mcp-server.js');
  const main = literalToolNames(rawToolDefs);

  const names = [...main.names];
  for (const spread of main.spreads) {
    if (spread === 'imageStudioLiveDefinitions') {
      const definitions = JSON.parse(readFileSync(join(root, 'src', 'mcp-tools', 'image-studio-live-definitions.json'), 'utf8'));
      if (!Array.isArray(definitions) || definitions.some(t => typeof t.name !== 'string' || !t.inputSchema)) throw new Error('Invalid Image Studio live definitions');
      names.push(...definitions.map(t => t.name));
      continue;
    }
    const definitionSource = spread === 'DANCEOS_TOOL_DEFS'
      ? join(root, 'src', 'danceos.js')
      : spread === 'BOARD_MCP_TOOL_DEFINITIONS'
        ? join(root, 'src', 'mcp-board-tools.js')
        : spread === 'HOST_SENSITIVE_READ_TOOL_DEFINITIONS'
          ? join(root, 'src', 'mcp-host-read-tools.js')
        : spread === 'SECURITY_MCP_TOOL_DEFINITIONS'
          ? join(root, 'src', 'mcp-security-tool-definitions.js')
        : spread === 'TRIAGE_MCP_TOOL_DEFINITIONS'
          ? join(root, 'src', 'mcp-triage-tool-definitions.js')
        : spread === 'ITSAPLAN_MCP_TOOL_DEFINITIONS'
          ? join(root, 'src', 'mcp-itsaplan-tool-definitions.js')
        : spread === 'LEDGER_TOOL_DEFINITIONS'
          ? join(root, 'src', 'mcp-tools', 'ledger.js')
        : spread === 'AGENT_WORK_TOOL_DEFINITIONS'
          ? join(root, 'src', 'mcp-tools', 'agent-work.js')
        : spread === 'AGENT_ACTIVITY_TOOL_DEFINITIONS'
          ? join(root, 'src', 'mcp-tools', 'agent-activity.js')
        : spread === 'benchmarkSuiteTools'
          ? join(root, 'src', 'benchmark-suite-tools.js')
        : spread === 'COMPUTE_TOOL_DEFINITIONS'
          ? join(root, 'src', 'mcp-tools', 'compute.js')
        : spread === 'DISPATCH_TOOL_DEFINITIONS'
          ? join(root, 'src', 'mcp-tools', 'dispatch.js')
        : null;
    if (!definitionSource) {
      throw new Error(`Unresolved MCP tool-definition spread ${spread}; extend the coverage extractor before adding tools through it.`);
    }
    const definitionText = readFileSync(definitionSource, 'utf8');
    const definitions = findArrayInitializer(definitionText, (node) => node.id?.type === 'Identifier' && node.id.name === spread);
    if (!definitions) throw new Error(`Could not resolve ${spread} in ${definitionSource}`);
    const extracted = literalToolNames(definitions);
    if (extracted.spreads.length > 0) {
      throw new Error(`${spread} contains unresolved definition spreads: ${extracted.spreads.join(', ')}`);
    }
    names.push(...extracted.names);
  }

  return [...new Set(names)].sort();
}

