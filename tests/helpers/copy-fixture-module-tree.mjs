import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { parse } from 'acorn';

// Follow literal local imports, including lazy requires. Package dependencies
// belong to node_modules; fixture bootstraps must not maintain a second file list.
export function copyFixtureModuleTree(sourceRoot, destinationRoot, entries) {
  const root = resolve(sourceRoot);
  const copied = new Set();
  function copy(file) {
    const path = resolve(root, file);
    const local = relative(root, path);
    if (local === '..' || local.startsWith(`..${sep}`)) throw new Error(`Fixture dependency escapes source root: ${file}`);
    if (copied.has(local)) return;
    const source = readFileSync(path, 'utf8');
    copied.add(local);
    const destination = resolve(destinationRoot, local);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(path, destination);
    const syntax = parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true });
    function visit(node) {
      if (!node || typeof node !== 'object') return;
      const dependency = ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(node.type)
        ? node.source
        : node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'require'
          ? node.arguments[0] : null;
      if (dependency?.type === 'Literal' && /^\.{1,2}\//.test(dependency.value)) {
        copy(relative(root, resolve(dirname(path), dependency.value)));
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') visit(value);
      }
    }
    visit(syntax);
  }
  for (const entry of entries) copy(entry);
  return copied;
}
