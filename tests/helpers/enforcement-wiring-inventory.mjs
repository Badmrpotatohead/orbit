import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'acorn';

export const REMEDIATION_EXPORT_NAME = /^(?:repair|recover|expire|settle|release|reclaim|enforceExpired)/i;

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const SKIP_DIRECTORIES = new Set(['node_modules', 'vendor', 'dist', 'build', '.git', '.worktrees', '.orbit']);

function walk(node, visitors, ancestors = []) {
  if (!node || typeof node !== 'object') return;
  const nextAncestors = node.type ? [...ancestors, node] : ancestors;
  if (node.type && typeof visitors[node.type] === 'function') visitors[node.type](node, nextAncestors);
  for (const [key, value] of Object.entries(node)) {
    if (['start', 'end', 'loc', 'range'].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const child of value) walk(child, visitors, nextAncestors);
    } else if (value && typeof value === 'object') {
      walk(value, visitors, nextAncestors);
    }
  }
}

function sourceFiles(root, directory = path.join(root, 'src'), output = []) {
  if (!existsSync(directory)) return output;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name)) sourceFiles(root, path.join(directory, entry.name), output);
      continue;
    }
    if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) output.push(path.join(directory, entry.name));
  }
  return output;
}

function lineAt(source, offset) {
  return source.slice(0, offset).split('\n').length;
}

function functionName(node, ancestors) {
  if (node.id?.name) return node.id.name;
  const parent = ancestors.at(-2);
  if (parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier') return parent.id.name;
  if (parent?.type === 'Property' && !parent.computed && parent.key?.type === 'Identifier') return parent.key.name;
  return null;
}

function calledName(callee) {
  if (callee?.type === 'Identifier') return callee.name;
  if (callee?.type === 'MemberExpression') {
    if (!callee.computed && callee.property?.type === 'Identifier') return callee.property.name;
    if (callee.computed && callee.property?.type === 'Literal') return String(callee.property.value || '');
  }
  return null;
}

function isIdentifierReference(node, ancestors) {
  const parent = ancestors.at(-2);
  if (!parent) return true;
  if (parent.type === 'VariableDeclarator' && parent.id === node) return false;
  if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(parent.type)
      && (parent.id === node || parent.params?.includes(node))) return false;
  if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed) return false;
  if (parent.type === 'Property' && parent.key === node && !parent.computed && parent.value !== node) return false;
  if (parent.type === 'MethodDefinition' && parent.key === node && !parent.computed) return false;
  if (['ImportSpecifier', 'ImportDefaultSpecifier', 'ImportNamespaceSpecifier', 'ExportSpecifier', 'LabeledStatement', 'BreakStatement', 'ContinueStatement'].includes(parent.type)) return false;
  return true;
}

function diagnosticReference(node, ancestors, file, source) {
  const chain = [...ancestors].reverse();
  const call = chain.find(item => item.type === 'CallExpression');
  if (call) {
    const callee = calledName(call.callee) || '<call>';
    return { file, line: lineAt(source, node.start), kind: `call ${callee}`, priority: 4 };
  }
  if (chain.some(item => item.type === 'ReturnStatement')) {
    return { file, line: lineAt(source, node.start), kind: 'returned/surfaced', priority: 3 };
  }
  if (chain.some(item => ['AssignmentExpression', 'Property'].includes(item.type))) {
    return { file, line: lineAt(source, node.start), kind: 'assigned/persisted in result', priority: 2 };
  }
  return { file, line: lineAt(source, node.start), kind: 'same-scope dataflow', priority: 1 };
}

function injectedDefault(params, alias, importedAliases, names) {
  const assignments = [];
  const collect = node => {
    if (!node) return;
    if (node.type === 'AssignmentPattern') {
      assignments.push(node);
      collect(node.left);
    }
    if (node.type === 'ObjectPattern' || node.type === 'ArrayPattern') {
      for (const item of node.properties || node.elements || []) collect(item?.value || item?.argument || item);
    }
    if (node.type === 'RestElement') collect(node.argument);
  };
  for (const param of params || []) collect(param);
  const injected = assignments.find(param =>
    param.left?.type === 'Identifier'
    && param.left.name === alias
    && param.right?.type === 'Identifier'
    && names.has(importedAliases.get(param.right.name) || param.right.name));
  return injected ? (importedAliases.get(injected.right.name) || injected.right.name) : null;
}

function exportedFunctionDeclarations(ast, file, source) {
  const localFunctions = new Map();
  walk(ast, {
    FunctionDeclaration(node) {
      if (node.id?.name) localFunctions.set(node.id.name, node);
    },
    VariableDeclarator(node) {
      if (node.id?.type === 'Identifier' && ['ArrowFunctionExpression', 'FunctionExpression'].includes(node.init?.type)) {
        localFunctions.set(node.id.name, node.init);
      }
    },
  });

  const exported = [];
  for (const node of ast.body) {
    if (node.type !== 'ExportNamedDeclaration') continue;
    if (node.declaration?.type === 'FunctionDeclaration') {
      const name = node.declaration.id?.name;
      if (name && REMEDIATION_EXPORT_NAME.test(name)) exported.push({ name, node: node.declaration });
    }
    if (node.declaration?.type === 'VariableDeclaration') {
      for (const declaration of node.declaration.declarations) {
        const name = declaration.id?.type === 'Identifier' ? declaration.id.name : null;
        if (name && REMEDIATION_EXPORT_NAME.test(name)
            && ['ArrowFunctionExpression', 'FunctionExpression'].includes(declaration.init?.type)) {
          exported.push({ name, node: declaration.init });
        }
      }
    }
    for (const specifier of node.specifiers || []) {
      const exportedName = specifier.exported?.name || specifier.exported?.value;
      const localName = specifier.local?.name;
      const definition = localFunctions.get(localName);
      if (definition && REMEDIATION_EXPORT_NAME.test(String(exportedName || ''))) {
        exported.push({ name: String(exportedName), node: definition });
      }
    }
  }
  return exported.map(item => ({
    name: item.name,
    file,
    line: lineAt(source, item.node.start),
    start: item.node.start,
    end: item.node.end,
  }));
}

export function inventoryRemediationExports(root, { mutateSource = null } = {}) {
  const definitionFiles = sourceFiles(root);
  const callerFiles = ['src', 'electron', 'scripts']
    .flatMap(directory => sourceFiles(root, path.join(root, directory)));
  const parsedFiles = [];
  for (const absolute of [...new Set(callerFiles)]) {
    const relative = path.relative(root, absolute).split(path.sep).join('/');
    const originalSource = readFileSync(absolute, 'utf8');
    const source = typeof mutateSource === 'function'
      ? String(mutateSource(relative, originalSource) ?? originalSource)
      : originalSource;
    let ast;
    try {
      ast = parse(source, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        allowHashBang: true,
        allowReturnOutsideFunction: true,
      });
    } catch (error) {
      throw new Error(`Cannot audit remediation exports in ${relative}: ${error.message}`);
    }
    parsedFiles.push({ relative, source, ast });
  }

  const definitionSet = new Set(definitionFiles.map(file => path.resolve(file)));
  const exports = parsedFiles
    .filter(({ relative }) => definitionSet.has(path.resolve(root, relative)))
    .flatMap(({ relative, source, ast }) => exportedFunctionDeclarations(ast, relative, source));
  const names = new Set(exports.map(item => item.name));
  const calls = new Map([...names].map(name => [name, []]));

  for (const { relative, source, ast } of parsedFiles) {
    if (/(?:^|\/)(?:test|tests)\/|(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?js$/i.test(relative)) continue;
    const importedAliases = new Map();
    for (const statement of ast.body) {
      if (statement.type !== 'ImportDeclaration') continue;
      for (const specifier of statement.specifiers || []) {
        if (specifier.type !== 'ImportSpecifier') continue;
        const imported = specifier.imported?.name || specifier.imported?.value;
        if (names.has(imported) && specifier.local?.name) importedAliases.set(specifier.local.name, imported);
      }
    }
    walk(ast, {
      CallExpression(node, ancestors) {
        const rawName = calledName(node.callee);
        let name = importedAliases.get(rawName) || rawName;
        if (!names.has(name) && rawName) {
          const containingFunctions = [...ancestors].reverse().filter(item =>
            ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(item.type));
          for (const fn of containingFunctions) {
            const injected = injectedDefault(fn.params, rawName, importedAliases, names);
            if (injected) {
              name = injected;
              break;
            }
          }
        }
        if (!names.has(name)) return;
        const containingFunction = [...ancestors].reverse().find(item =>
          ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(item.type));
        calls.get(name).push({
          file: relative,
          line: lineAt(source, node.start),
          caller: containingFunction ? functionName(containingFunction, ancestors.slice(0, ancestors.indexOf(containingFunction) + 1)) : '<module>',
          runtimeKind: relative.startsWith('scripts/') ? 'cli' : 'service',
        });
      },
    });
  }

  return exports.map(item => ({ ...item, calls: calls.get(item.name) || [] }))
    .sort((left, right) => left.name.localeCompare(right.name) || left.file.localeCompare(right.file));
}

export function auditRemediationCallers(root, { allowlist = {}, mutateSource = null } = {}) {
  const inventory = inventoryRemediationExports(root, { mutateSource });
  const dead = inventory.filter(item => item.calls.length === 0 && !allowlist[item.name]);
  const staleAllowlist = Object.keys(allowlist).filter(name => {
    const item = inventory.find(candidate => candidate.name === name);
    return !item || item.calls.length > 0;
  });
  return { inventory, dead, staleAllowlist };
}

export function inventoryNamedDiagnosticValues(root) {
  const values = [];
  const sources = sourceFiles(root).map(absolute => ({
    absolute,
    relative: path.relative(root, absolute).split(path.sep).join('/'),
    source: readFileSync(absolute, 'utf8'),
  }));
  for (const item of sources) {
    const { relative, source } = item;
    let ast;
    try {
      ast = parse(source, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        allowHashBang: true,
        allowReturnOutsideFunction: true,
      });
    } catch (error) {
      throw new Error(`Cannot audit diagnostics in ${relative}: ${error.message}`);
    }
    item.ast = ast;
    walk(ast, {
      VariableDeclarator(node, ancestors) {
        if (node.id?.type !== 'Identifier' || !/(?:diagnostics?|evidence|reason)$/i.test(node.id.name)) return;
        const containingFunction = [...ancestors].reverse().find(item =>
          ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(item.type));
        let laterReferences = 0;
        const references = [];
        walk(containingFunction || ast, {
          Identifier(candidate, candidateAncestors) {
            if (candidate.start > node.end
                && candidate.name === node.id.name
                && isIdentifierReference(candidate, candidateAncestors)) {
              laterReferences += 1;
              references.push(diagnosticReference(candidate, candidateAncestors, relative, source));
            }
          },
        });
        values.push({
          name: node.id.name,
          file: relative,
          line: lineAt(source, node.start),
          laterReferences,
          initializer: node.init?.type || null,
          firstConsumer: references.sort((left, right) => right.priority - left.priority || left.line - right.line)[0] || null,
        });
      },
    });
  }
  for (const value of values) {
    if (value.laterReferences > 0) {
      value.externalReferences = 0;
      continue;
    }
    value.externalReferences = sources
      .filter(item => item.relative !== value.file)
      .reduce((count, item) => {
        walk(item.ast, {
          Identifier(candidate, ancestors) {
            if (candidate.name === value.name && isIdentifierReference(candidate, ancestors)) {
              count += 1;
              const reference = diagnosticReference(candidate, ancestors, item.relative, item.source);
              if (!value.firstConsumer || reference.priority > value.firstConsumer.priority) value.firstConsumer = reference;
            }
          },
        });
        return count;
      }, 0);
  }
  return values.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
}
