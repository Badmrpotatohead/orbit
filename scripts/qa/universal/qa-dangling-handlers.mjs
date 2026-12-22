import {
  isQaIgnored,
  isThirdPartyPath,
  loadQaIgnore,
  printResult,
  readSources,
} from './qa-utils.mjs';
import ts from 'typescript';

const CHECK_NAMES = ['qa-dangling-handlers', 'dangling-handlers', 'dangling'];
const started = Date.now();
const sources = readSources(process.cwd(), { runtimeOnly: true }).filter(record => !record.inline).flatMap(record => {
  if (!/\.html?$/i.test(record.rel)) return [record];
  const html = record.source.replace(/<!--[\s\S]*?-->/g, '');
  const scripts = [...html.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)];
  return [record, ...scripts.map((match, index) => ({ ...record, source: match[1], inline: true, rel: `${record.rel}#inline-script-${index + 1}` }))];
});
const ignore = loadQaIgnore();
const definedIds = new Set();
let parseFailed = false;
const definedFunctions = new Set();
const functionAliases = new Map();
const handlerCalls = new Map();
const idRefs = new Map();

const globals = new Set([
  'alert', 'Array', 'Boolean', 'clearInterval', 'clearTimeout', 'console', 'Date',
  'decodeURIComponent', 'document', 'encodeURIComponent', 'Error', 'event', 'fetch',
  'history', 'JSON', 'location', 'Map', 'Math', 'Number', 'Object', 'parseFloat',
  'parseInt', 'Promise', 'prompt', 'RegExp', 'Set', 'setInterval', 'setTimeout',
  'String', 'window',
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'default', 'delete', 'do', 'else', 'finally', 'for', 'function', 'if', 'import',
  'let', 'new', 'return', 'switch', 'this', 'throw', 'try', 'typeof', 'var',
  'void', 'while', 'with', 'yield',
]);

function addRef(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

// Parse only executable JavaScript records. TypeScript is already a project
// dependency and handles JS/JSX, template expressions and inline script bodies.
function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, child => { walk(child, visit); });
}

function unwrap(node) {
  while (node && ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

function staticText(node) {
  node = unwrap(node);
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
}

function member(node) {
  node = unwrap(node);
  if (node && ts.isPropertyAccessExpression(node)) return node.name.text;
  if (node && ts.isElementAccessExpression(node)) return staticText(node.argumentExpression);
  return null;
}

function validId(id) {
  return typeof id === 'string' && !!id && !/[${}<>"'\s]/.test(id);
}

// Attribute-shaped prose is insufficient: require an actual opening HTML tag.
// Template interpolation is never flattened into a guessed static ID.
function markupIds(text) {
  const result = [];
  const html = text.replace(/<!--[\s\S]*?-->/g, '');
  for (const tag of html.matchAll(/<[A-Za-z][\w:-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/g)) {
    for (const attr of tag[0].matchAll(/\s+id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)) {
      const id = attr[1] ?? attr[2] ?? attr[3];
      if (validId(id)) result.push(id);
    }
  }
  return result;
}

function templateText(node, replacements = new Map()) {
  const plain = staticText(node);
  if (plain !== null) return plain;
  node = unwrap(node);
  if (ts.isIdentifier(node) && replacements.has(node.text)) return replacements.get(node.text);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = templateText(node.left, replacements);
    const right = templateText(node.right, replacements);
    return left === null && right === null ? null : (left ?? '${unresolved}') + (right ?? '${unresolved}');
  }
  if (!ts.isTemplateExpression(node)) return null;
  let text = node.head.text;
  for (const span of node.templateSpans) {
    const expression = unwrap(span.expression);
    const value = staticText(expression) ?? (ts.isIdentifier(expression) ? replacements.get(expression.text) : null);
    // A sentinel prevents a partial/dynamic attribute from becoming a definition,
    // while retaining other, fully static tags in the same template.
    text += (value ?? '${unresolved}') + span.literal.text;
  }
  return text;
}

function collectIdDefinitions(tree) {
  function constructed(node) {
    node = unwrap(node);
    return !!node && ts.isCallExpression(node) && member(node.expression) === 'createElement'
      && ts.isPropertyAccessExpression(node.expression) && node.expression.expression.getText(tree) === 'document';
  }
  function createdElement(node) {
    node = unwrap(node);
    if (constructed(node)) return true;
    if (!ts.isIdentifier(node)) return false;
    // A constructor must reach this assignment in the same block, with no
    // intervening write/shadowing. Do not infer through branches or helpers.
    let statement = node;
    while (statement.parent && !ts.isBlock(statement.parent) && !ts.isSourceFile(statement.parent)) statement = statement.parent;
    const siblings = statement.parent?.statements;
    if (!siblings) return false;
    for (let i = siblings.indexOf(statement) - 1; i >= 0; i--) {
      const prior = siblings[i];
      let value = null;
      if (ts.isVariableStatement(prior)) {
        const declaration = prior.declarationList.declarations.find(d => ts.isIdentifier(d.name) && d.name.text === node.text);
        if (declaration) value = declaration.initializer;
      }
      if (ts.isExpressionStatement(prior) && ts.isBinaryExpression(prior.expression)
        && isSame(prior.expression.left, node) && prior.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) value = prior.expression.right;
      if (value) return constructed(value);
      let changed = false;
      walk(prior, candidate => {
        if (!ts.isIdentifier(candidate) || candidate.text !== node.text) return;
        const parent = candidate.parent;
        if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.name === candidate) changed = true;
        if (ts.isBinaryExpression(parent) && parent.left === candidate
          && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) changed = true;
      });
      if (changed) return false;
    }
    return false;
  }
  walk(tree, node => {
    if (ts.isJsxAttribute(node) && node.name.text === 'id') {
      const id = staticText(node.initializer);
      if (validId(id)) definedIds.add(id);
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)
      || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken
        && !(ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken))) {
      const text = templateText(node);
      if (text !== null) for (const id of markupIds(text)) definedIds.add(id);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && member(node.left) === 'id'
      && createdElement(node.left.expression)) {
      const id = staticText(node.right);
      if (validId(id)) definedIds.add(id);
    }
    if (ts.isCallExpression(node) && member(node.expression) === 'setAttribute' && staticText(node.arguments[0]) === 'id'
      && createdElement(node.expression.expression)) {
      const id = staticText(node.arguments[1]);
      if (validId(id)) definedIds.add(id);
    }
  });

  // Bounded helper substitution: a unique top-level function, immutable named
  // parameters, a single returned template, and direct literal arguments. No
  // propagation through callers, aliases, dynamic values or unknown functions.
  const helpers = new Map();
  for (const statement of tree.statements) {
    if (!ts.isFunctionDeclaration(statement) || !statement.name) continue;
    const name = statement.name.text;
    helpers.set(name, helpers.has(name) ? null : statement);
  }
  for (const [name, fn] of helpers) {
    if (!fn?.body || fn.body.statements.length !== 1 || !ts.isReturnStatement(fn.body.statements[0])) continue;
    const returned = fn.body.statements[0].expression;
    if (!returned || !fn.parameters.every(p => ts.isIdentifier(p.name) && !p.initializer && !p.dotDotDotToken)) continue;
    // Refuse every competing binding, assignment, alias or non-call reference.
    let ambiguous = false;
    const calls = [];
    walk(tree, node => {
      if (!ts.isIdentifier(node) || node.text !== name || node === fn.name) return;
      if (ts.isCallExpression(node.parent) && node.parent.expression === node) calls.push(node.parent);
      else ambiguous = true;
    });
    if (ambiguous) continue;
    for (const call of calls) {
      const replacements = new Map();
      fn.parameters.forEach((p, i) => replacements.set(p.name.text, staticText(call.arguments[i])));
      const text = templateText(returned, replacements);
      if (text !== null) for (const id of markupIds(text)) definedIds.add(id);
    }
  }
}

function collectDefinitions(tree) {
  walk(tree, node => {
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) definedFunctions.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && (ts.isArrowFunction(unwrap(node.initializer)) || ts.isFunctionExpression(unwrap(node.initializer)))) definedFunctions.add(node.name.text);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(node.left) && ts.isIdentifier(node.left.expression)
      && ['window', 'globalThis'].includes(node.left.expression.text)) {
      const value = unwrap(node.right);
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isClassExpression(value)) definedFunctions.add(node.left.name.text);
      else if (ts.isIdentifier(value)) functionAliases.set(node.left.name.text, value.text);
    }
  });
}

function collectInlineHandlers(record, html) {
  for (const attr of html.matchAll(/\bon[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const entities = { quot: '"', apos: "'", amp: '&', lt: '<', gt: '>' };
    const code = (attr[1] ?? attr[2] ?? '').replace(/&(#x[\da-f]+|#\d+|quot|apos|amp|lt|gt);/gi, (raw, entity) => {
      if (entity[0] !== '#') return entities[entity.toLowerCase()];
      const value = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : raw;
    });
    const tree = parseSource({ ...record, source: `function __qaInlineHandler__(event) {\n${code}\n}` });
    walk(tree, node => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !globals.has(node.expression.text)) {
        addRef(handlerCalls, node.expression.text, record.rel);
      }
    });
    collectIdRefs(record, tree);
  }
}

function lookupId(node) {
  if (!ts.isCallExpression(node)) return null;
  const name = member(node.expression);
  const value = staticText(node.arguments[0]);
  if (name === 'getElementById') return value;
  if (['querySelector', 'querySelectorAll'].includes(name) && /^#[A-Za-z][A-Za-z0-9_-]*$/.test(value ?? '')) return value.slice(1);
  return null;
}

function isSame(node, target) {
  node = unwrap(node);
  return node === target || (ts.isIdentifier(node) && ts.isIdentifier(target) && node.text === target.text);
}

// Truth/null tests only. Proximity, other IDs and arbitrary predicates prove
// nothing about a lookup. Bindings with shadowing or writes are rejected below.
function proves(node, target, truthy) {
  node = unwrap(node);
  if (!node) return false;
  if (isSame(node, target)) return truthy;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return proves(node.operand, target, !truthy);
  if (!ts.isBinaryExpression(node)) return false;
  const op = node.operatorToken.kind;
  if (op === ts.SyntaxKind.AmpersandAmpersandToken && truthy) return proves(node.left, target, true) || proves(node.right, target, true);
  if (op === ts.SyntaxKind.BarBarToken && !truthy) return proves(node.left, target, false) || proves(node.right, target, false);
  const nullSide = node.left.kind === ts.SyntaxKind.NullKeyword ? node.right : node.right.kind === ts.SyntaxKind.NullKeyword ? node.left : null;
  if (!nullSide || !isSame(nullSide, target)) return false;
  if ([ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(op)) return truthy;
  if ([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken].includes(op)) return !truthy;
  return false;
}

function exits(node) {
  if (ts.isBlock(node)) return node.statements.length === 1 && exits(node.statements[0]);
  return ts.isReturnStatement(node) || ts.isThrowStatement(node);
}

function safeUse(node, target) {
  let child = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isFunctionLike(parent)) break; // A deferred closure does not inherit a guard.
    if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken && isSame(child, target)) return true;
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) || ts.isCallExpression(parent))
      && parent.expression === child && parent.questionDotToken) return true;
    if (ts.isIfStatement(parent)) {
      if (child === parent.expression && isSame(child, target)) return true;
      if (child === parent.thenStatement && proves(parent.expression, target, true)) return true;
      if (child === parent.elseStatement && proves(parent.expression, target, false)) return true;
    }
    if (ts.isConditionalExpression(parent)) {
      if (child === parent.condition && isSame(child, target)) return true;
      if (child === parent.whenTrue && proves(parent.condition, target, true)) return true;
      if (child === parent.whenFalse && proves(parent.condition, target, false)) return true;
    }
    if (ts.isBinaryExpression(parent)) {
      const op = parent.operatorToken.kind;
      if (child === parent.left && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(op) && isSame(child, target)) return true;
      if (child === parent.right && op === ts.SyntaxKind.AmpersandAmpersandToken && proves(parent.left, target, true)) return true;
      if (child === parent.right && op === ts.SyntaxKind.BarBarToken && proves(parent.left, target, false)) return true;
      if (proves(parent, target, true) || proves(parent, target, false)) {
        // Only the tested value itself is safe, not a dereference inside a test.
        if (isSame(child, target)) return true;
      }
    }
    if (ts.isBlock(parent)) {
      const index = parent.statements.indexOf(child);
      if (index >= 0 && parent.statements.slice(0, index).some(statement =>
        ts.isIfStatement(statement) && proves(statement.expression, target, false) && exits(statement.thenStatement))) return true;
    }
  }
  return false;
}

function guardedLookup(node) {
  if (safeUse(node, node)) return true;
  let expression = node;
  while (ts.isParenthesizedExpression(expression.parent)) expression = expression.parent;
  const declaration = expression.parent;
  if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== expression || !ts.isIdentifier(declaration.name)) return false;
  let scope = declaration.parent;
  if (declaration.parent.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) {
    while (scope.parent && !ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  } else {
    // Function-local var is bounded too, but its scope includes every block in
    // that function. Global var may be reassigned by another classic script.
    while (scope.parent && !ts.isFunctionLike(scope)) scope = scope.parent;
    if (!ts.isFunctionLike(scope)) return false;
  }
  const references = [];
  walk(scope, candidate => {
    if (ts.isIdentifier(candidate) && candidate.text === declaration.name.text && candidate !== declaration.name) {
      // Property names are not binding references.
      if (ts.isPropertyAccessExpression(candidate.parent) && candidate.parent.name === candidate) return;
      references.push(candidate);
    }
  });
  return references.every(reference => {
    const parent = reference.parent;
    if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent) || ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent)) && parent.name === reference) return false;
    if (ts.isBinaryExpression(parent) && parent.left === reference && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return false;
    if (ts.isPostfixUnaryExpression(parent) || (ts.isPrefixUnaryExpression(parent) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator))) return false;
    return safeUse(reference, declaration.name);
  });
}

function collectIdRefs(record, tree) {
  if (isThirdPartyPath(record.rel)) return;
  walk(tree, node => {
    const id = lookupId(node);
    if (id && !guardedLookup(node)) addRef(idRefs, id, record.rel);
  });
}

function parseSource(record) {
  const tree = ts.createSourceFile(record.rel, record.source, ts.ScriptTarget.Latest, true,
    /\.jsx$/i.test(record.rel) ? ts.ScriptKind.JSX : ts.ScriptKind.JS);
  // Recovery ASTs must never turn malformed source into a successful check.
  for (const diagnostic of tree.parseDiagnostics) {
    parseFailed = true;
    process.stderr.write(`${record.rel}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}\n`);
  }
  return tree;
}

for (const record of sources) {
  if (!record.inline && /\.html?$/i.test(record.rel)) {
    const html = record.source.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
    for (const id of markupIds(html)) definedIds.add(id);
    collectInlineHandlers(record, html);
    continue;
  }
  const tree = parseSource(record);
  collectIdDefinitions(tree);
  collectDefinitions(tree);
  collectIdRefs(record, tree);
}

const directFunctions = new Set(definedFunctions);
for (const [alias, target] of functionAliases) {
  if (directFunctions.has(target)) definedFunctions.add(alias);
}

const missingHandlers = Array.from(handlerCalls.entries())
  .filter(([name]) => !definedFunctions.has(name))
  .filter(([name]) => !isQaIgnored(ignore, CHECK_NAMES, name))
  .map(([name, files]) => ({ name, files: [...new Set(files)] }))
  .sort((a, b) => a.name.localeCompare(b.name));

const missingIds = Array.from(idRefs.entries())
  .filter(([id]) => !definedIds.has(id))
  .filter(([id]) => !isQaIgnored(ignore, CHECK_NAMES, id))
  .map(([id, files]) => ({ id, files: [...new Set(files)] }))
  .sort((a, b) => a.id.localeCompare(b.id));

const failed = [
  ...missingHandlers.map(item => ({ type: 'handler', ...item })),
  ...missingIds.map(item => ({ type: 'id', ...item })),
];

printResult(!parseFailed && failed.length === 0, failed, {
  script: 'qa-dangling-handlers',
  filesScanned: sources.length,
  functionsDefined: definedFunctions.size,
  handlersReferenced: handlerCalls.size,
  idsDefined: definedIds.size,
  idsReferenced: idRefs.size,
  missingHandlers,
  missingIds,
  duration_ms: Date.now() - started,
});
