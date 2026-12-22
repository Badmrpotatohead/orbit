import { readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { parse } from 'acorn';

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const ACCESSOR_FILE = 'src/run-truth.js';
const STORED_OUTCOME_BRANCH_CEILING = 'tests/fixtures/run-integration-outcome-branch-ceiling.json';
const STORED_OUTCOME_VALUES = new Set([
  'master_updated', 'row_recorded', 'branch_cleaned', 'pushed', 'complete', 'failed',
  'logged_master_updated', 'logged_row_recorded', 'logged_branch_cleaned',
  'logged_pushed', 'logged_complete', 'logged_failed',
]);
const STORED_OUTCOME_PROPERTIES = new Set([
  'state', 'transaction_state', 'logged_state', 'outcome_log',
]);

function walk(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    if (Array.isArray(value)) value.forEach(child => walk(child, visitor));
    else if (value?.type) walk(value, visitor);
  }
}

function bindingsFor(ast) {
  const bindings = new Map();
  walk(ast, node => {
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      bindings.set(node.id.name, node.init);
    }
  });
  return bindings;
}

function staticValue(node, bindings, seen = new Set()) {
  if (!node) return { known: false, value: undefined };
  if (node.type === 'Literal') return { known: true, value: node.value };
  if (node.type === 'Identifier' && bindings.has(node.name) && !seen.has(node.name)) {
    const next = new Set(seen);
    next.add(node.name);
    return staticValue(bindings.get(node.name), bindings, next);
  }
  if (node.type === 'TemplateLiteral') {
    let value = '';
    for (let index = 0; index < node.quasis.length; index += 1) {
      value += node.quasis[index]?.value?.cooked ?? '';
      if (index < node.expressions.length) {
        const expression = staticValue(node.expressions[index], bindings, seen);
        value += expression.known ? String(expression.value) : ' __DYNAMIC__ ';
      }
    }
    return { known: true, value };
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = staticValue(node.left, bindings, seen);
    const right = staticValue(node.right, bindings, seen);
    if (left.known && right.known) return { known: true, value: `${left.value}${right.value}` };
  }
  if (node.type === 'ArrayExpression') {
    const values = [];
    for (const element of node.elements) {
      const item = staticValue(element, bindings, seen);
      values.push(item.known ? item.value : ' __DYNAMIC__ ');
    }
    return { known: true, value: values };
  }
  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
    const property = node.callee.computed
      ? staticValue(node.callee.property, bindings, seen).value
      : node.callee.property?.name;
    if (property === 'join') {
      const target = staticValue(node.callee.object, bindings, seen);
      const separator = staticValue(node.arguments[0], bindings, seen);
      if (target.known && Array.isArray(target.value) && (node.arguments.length === 0 || separator.known)) {
        return { known: true, value: target.value.join(node.arguments.length === 0 ? ',' : separator.value) };
      }
    }
  }
  if (node.type === 'ConditionalExpression') {
    const consequent = staticValue(node.consequent, bindings, seen);
    const alternate = staticValue(node.alternate, bindings, seen);
    if (consequent.known && alternate.known) {
      return consequent.value === alternate.value
        ? consequent
        : { known: true, value: `${consequent.value} ${alternate.value}` };
    }
  }
  return { known: false, value: undefined };
}

function isDirectTransactionRead(value) {
  if (typeof value !== 'string') return false;
  const withoutComments = value.replace(/--[^\r\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  return /\bselect\b[\s\S]*?\b(?:from|join)\s+["`\[]?run_integration_transactions\b/i.test(withoutComments);
}

function inventorySource(source, file) {
  const ast = parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    locations: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
  });
  const bindings = bindingsFor(ast);
  const reads = [];
  walk(ast, node => {
    if (node.type !== 'CallExpression') return;
    for (const argument of node.arguments) {
      const value = staticValue(argument, bindings);
      if (!value.known || !isDirectTransactionRead(value.value)) continue;
      reads.push({ file, line: node.loc.start.line, sql: String(value.value).replace(/\s+/g, ' ').trim() });
      break;
    }
  });
  return reads;
}

function sourceFiles(root) {
  const files = [];
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (SOURCE_EXTENSIONS.has(extname(entry.name))) files.push(path);
    }
  };
  visit(join(root, 'src'));
  return files;
}

function memberProperty(node) {
  if (node?.type !== 'MemberExpression') return null;
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name;
  return staticValue(node.property, new Map()).known
    ? String(staticValue(node.property, new Map()).value)
    : null;
}

function callName(node) {
  if (node?.type !== 'CallExpression') return null;
  if (node.callee?.type === 'Identifier') return node.callee.name;
  return null;
}

function storedOutcomeBindings(ast) {
  const rowIdentifiers = new Set();
  const propertyIdentifiers = new Set();
  const accessorFunctions = new Set();
  const containsAccessorCall = node => {
    let found = false;
    walk(node, child => {
      if (callName(child) === 'readStoredRunIntegrationRows') found = true;
    });
    return found;
  };
  walk(ast, node => {
    if (node.type === 'FunctionDeclaration' && node.id?.name && containsAccessorCall(node.body)) {
      accessorFunctions.add(node.id.name);
    }
  });
  const expressionIsStored = node => {
    if (!node) return false;
    if (node.type === 'ChainExpression') return expressionIsStored(node.expression);
    if (node.type === 'Identifier') return rowIdentifiers.has(node.name);
    if (node.type === 'CallExpression') {
      if (callName(node) === 'readStoredRunIntegrationRows' || accessorFunctions.has(callName(node))) return true;
      return expressionIsStored(node.callee?.object);
    }
    if (node.type === 'MemberExpression') return expressionIsStored(node.object);
    return false;
  };
  let changed = true;
  while (changed) {
    changed = false;
    walk(ast, node => {
      if (node.type === 'VariableDeclarator' && expressionIsStored(node.init)) {
        if (node.id?.type === 'Identifier' && !rowIdentifiers.has(node.id.name)) {
          rowIdentifiers.add(node.id.name);
          changed = true;
        }
        if (node.id?.type === 'ObjectPattern') {
          for (const property of node.id.properties || []) {
            const sourceName = property.key?.name || property.key?.value;
            if (STORED_OUTCOME_PROPERTIES.has(sourceName) && property.value?.type === 'Identifier') {
              propertyIdentifiers.add(property.value.name);
            }
          }
        }
      }
      if (node.type === 'ForOfStatement' && expressionIsStored(node.right)) {
        const target = node.left?.type === 'VariableDeclaration'
          ? node.left.declarations?.[0]?.id
          : node.left;
        if (target?.type === 'Identifier' && !rowIdentifiers.has(target.name)) {
          rowIdentifiers.add(target.name);
          changed = true;
        }
      }
    });
  }
  return { expressionIsStored, propertyIdentifiers };
}

function branchMentionsStoredOutcome(node, bindings) {
  let property = false;
  let outcome = false;
  const visit = child => {
    if (!child || typeof child !== 'object') return;
    if (child !== node && ['FunctionExpression', 'ArrowFunctionExpression', 'FunctionDeclaration'].includes(child.type)) return;
    const propertyName = memberProperty(child);
    if (child.type === 'MemberExpression' && STORED_OUTCOME_PROPERTIES.has(propertyName)
        && (propertyName !== 'state' || bindings.expressionIsStored(child.object))) property = true;
    if (child.type === 'Identifier' && bindings.propertyIdentifiers.has(child.name)) property = true;
    if (child.type === 'Literal' && typeof child.value === 'string'
        && STORED_OUTCOME_VALUES.has(child.value.trim().toLowerCase())) outcome = true;
    if (child.type === 'TemplateLiteral' && child.expressions.length === 0) {
      const value = child.quasis[0]?.value?.cooked?.trim().toLowerCase();
      if (STORED_OUTCOME_VALUES.has(value)) outcome = true;
    }
    for (const [key, value] of Object.entries(child)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      if (Array.isArray(value)) value.forEach(visit);
      else if (value?.type) visit(value);
    }
  };
  visit(node);
  return property && outcome;
}

function inventoryStoredOutcomeBranchesInSource(source, file) {
  if (file === ACCESSOR_FILE || !/readStoredRunIntegrationRows|run_integration_transactions/.test(source)) return [];
  const ast = parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    locations: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
  });
  const bindings = storedOutcomeBindings(ast);
  const branches = [];
  walk(ast, node => {
    let expression = null;
    if (['IfStatement', 'ConditionalExpression', 'WhileStatement', 'DoWhileStatement'].includes(node.type)) {
      expression = node.test;
    } else if (node.type === 'ForStatement') {
      expression = node.test;
    } else if (node.type === 'SwitchStatement') {
      expression = {
        type: 'ArrayExpression',
        elements: [node.discriminant, ...(node.cases || []).map(entry => entry.test).filter(Boolean)],
      };
    } else if (node.type === 'ReturnStatement') {
      expression = node.argument;
    }
    if (!expression || !branchMentionsStoredOutcome(expression, bindings)) return;
    branches.push({
      file,
      line: node.loc.start.line,
      kind: node.type,
      source: source.slice(node.start, node.end).replace(/\s+/g, ' ').slice(0, 240),
    });
  });
  return branches;
}

export function inventoryRunIntegrationReadsFromSources(sources) {
  return Object.entries(sources).flatMap(([file, source]) => inventorySource(source, file));
}

export function inventoryRunIntegrationReads(projectRoot) {
  const root = resolve(projectRoot);
  return sourceFiles(root).flatMap(path => inventorySource(
    readFileSync(path, 'utf8'),
    relative(root, path).replace(/\\/g, '/'),
  ));
}

export function inventoryStoredOutcomeBranchesFromSources(sources) {
  return Object.entries(sources).flatMap(([file, source]) =>
    inventoryStoredOutcomeBranchesInSource(source, file));
}

export function inventoryStoredOutcomeBranches(projectRoot) {
  const root = resolve(projectRoot);
  return sourceFiles(root).flatMap(path => inventoryStoredOutcomeBranchesInSource(
    readFileSync(path, 'utf8'),
    relative(root, path).replace(/\\/g, '/'),
  ));
}

export function assertStoredOutcomeBranchCeiling(projectRoot) {
  const root = resolve(projectRoot);
  const ceiling = JSON.parse(readFileSync(join(root, STORED_OUTCOME_BRANCH_CEILING), 'utf8'));
  const inventory = inventoryStoredOutcomeBranches(root);
  const counts = Object.fromEntries([...new Set(inventory.map(entry => entry.file))]
    .sort()
    .map(file => [file, inventory.filter(entry => entry.file === file).length]));
  const ceilingTotal = Object.values(ceiling).reduce((total, count) => total + count, 0);
  if (inventory.length > ceilingTotal) {
    throw new Error(`stored outcome branch ceiling increased from ${ceilingTotal} to ${inventory.length}:\n${JSON.stringify({ ceiling, counts, inventory }, null, 2)}`);
  }
  if (JSON.stringify(counts) !== JSON.stringify(ceiling)) {
    throw new Error(`stored outcome branch inventory changed:\n${JSON.stringify({ ceiling, counts }, null, 2)}`);
  }
  return inventory;
}

export function assertRunIntegrationReadAuthority(projectRoot) {
  const reads = inventoryRunIntegrationReads(projectRoot);
  const violations = reads.filter(entry => entry.file !== ACCESSOR_FILE);
  if (violations.length > 0) {
    const detail = violations.map(entry => `${entry.file}:${entry.line}`).join('\n');
    throw new Error(`run_integration_transactions reads bypass readStoredRunIntegrationRows:\n${detail}`);
  }
  if (reads.length === 0) throw new Error(`expected stored transaction reads in ${ACCESSOR_FILE}`);
  return reads;
}
