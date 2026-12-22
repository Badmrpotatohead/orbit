// Test-only source closure for the versioned initialization migration. Include
// local helpers, imported helpers and their constants, not unrelated functions
// elsewhere in queue.js. This catches changed data migrations as well as DDL.
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { parse } from 'acorn';

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'start' || key === 'end') continue;
    if (Array.isArray(value)) value.forEach(item => walk(item, visit));
    else if (value && typeof value === 'object') walk(value, visit);
  }
}

export function queueMigrationContract(root = process.cwd()) {
  const modules = new Map();
  const entries = new Map();
  function load(file) {
    if (modules.has(file)) return modules.get(file);
    const source = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    const definitions = new Map();
    const imports = new Map();
    for (const top of ast.body) {
      const node = top.declaration || top;
      if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') definitions.set(node.id.name, node);
      if (node.type === 'VariableDeclaration') for (const declaration of node.declarations) {
        if (declaration.id.type === 'Identifier') definitions.set(declaration.id.name, declaration);
      }
      if (top.type === 'ImportDeclaration' && top.source.value.startsWith('.')) {
        for (const binding of top.specifiers) imports.set(binding.local.name, {
          file: resolve(dirname(file), top.source.value), symbol: binding.imported?.name || '*',
        });
      }
    }
    const result = { source, definitions, imports };
    modules.set(file, result);
    return result;
  }
  function include(file, symbol) {
    if (!existsSync(file) || !/\.(?:m?js|cjs)$/.test(file)) return;
    const key = `${relative(root, file).replaceAll('\\', '/')}:${symbol}`;
    if (entries.has(key)) return;
    entries.set(key, ''); // fence cycles
    const module = load(file);
    const node = module.definitions.get(symbol);
    if (!node) { entries.set(key, module.source); return; }
    entries.set(key, module.source.slice(node.start, node.end));
    walk(node, child => {
      if (child.type === 'Identifier') {
        if (module.definitions.has(child.name)) include(file, child.name);
        else if (module.imports.has(child.name)) {
          const target = module.imports.get(child.name); include(target.file, target.symbol);
        }
      }
      if (child.type === 'ImportExpression' && typeof child.source.value === 'string' && child.source.value.startsWith('.')) {
        include(resolve(dirname(file), child.source.value), '*');
      }
    });
  }
  include(resolve(root, 'src/queue.js'), 'initializeQueue');
  const hash = createHash('sha256');
  for (const [key, source] of [...entries].sort(([a], [b]) => a.localeCompare(b))) hash.update(`${key}\n${source}\n`);
  return { hash: hash.digest('hex'), sources: [...new Set([...entries.keys()].map(key => key.split(':')[0]))].sort() };
}
