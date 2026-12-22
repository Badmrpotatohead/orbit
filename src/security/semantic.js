import { createHash } from 'node:crypto';

import * as ts from 'typescript';

const MAX_SOURCE_CHARS = 250_000;

function normalize(value) { return String(value || '').replaceAll('\\', '/'); }
function stableHash(parts) { return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 32); }
function monotonicLineNumber(text) {
  let line = 1;
  let cursor = 0;
  return (index) => {
    const target = Math.max(cursor, Math.min(text.length, Number(index) || 0));
    while (cursor < target) {
      if (text[cursor] === '\n') line += 1;
      cursor += 1;
    }
    return line;
  };
}
function languageFor(relativePath) {
  const path = normalize(relativePath).toLowerCase();
  if (/\.(?:py|pyw)$/.test(path)) return 'python';
  if (/\.(?:rb)$/.test(path)) return 'ruby';
  if (/\.(?:go)$/.test(path)) return 'go';
  return 'javascript';
}
function scriptKindFor(relativePath) {
  const lower = normalize(relativePath).toLowerCase();
  if (/\.(?:[cm]?tsx)$/.test(lower)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(lower)) return ts.ScriptKind.JSX;
  if (/\.(?:[cm]?ts)$/.test(lower)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}
function isTypeScriptPath(relativePath) { return /\.(?:[cm]?jsx?|[cm]?tsx?)$/i.test(normalize(relativePath)); }
function routePathFromFile(relativePath) {
  const match = normalize(relativePath).match(/(?:^|\/)(?:app|pages)\/(.*?)\/route\.(?:[cm]?[jt]sx?|js)$/i);
  if (!match) return null;
  const pieces = match[1].split('/').filter(Boolean).map((piece) => piece.startsWith('[') ? `:${piece.replace(/^\[|\]$/g, '')}` : piece);
  return `/${pieces.join('/')}`;
}
function propertyName(node) {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text;
  return null;
}
function literalRouteValue(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}
function lineSpan(sourceFile, node) {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const end = sourceFile.getLineAndCharacterOfPosition(Math.max(node.getStart(sourceFile), node.end - 1));
  return { startLine: start.line + 1, endLine: end.line + 1 };
}
function declarationName(node) { return node.name ? propertyName(node.name) : null; }
function isExported(node) { return Boolean(node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)); }
function routeMethod(node) {
  if (!ts.isPropertyAccessExpression(node.expression)) return null;
  const object = propertyName(node.expression.expression); const method = propertyName(node.expression.name)?.toUpperCase();
  if (!['app', 'router'].includes(object) || !/^(?:GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|ALL)$/.test(method || '')) return null;
  return method;
}
function routeOwner(ancestors) { return ancestors.filter((item) => item.kind === 'class' || item.kind === 'function').map((item) => item.name).filter(Boolean).join('.'); }
function addContainer(containers, candidate, seen, relativePath) {
  const base = candidate.container; const count = (seen.get(base) || 0) + 1; seen.set(base, count);
  const container = count === 1 ? base : `${base}#${count}`;
  containers.push({ ...candidate, container, identity: stableHash([normalize(relativePath), candidate.kind, container]) });
}

function extractJavaScriptContainers(relativePath, sourceFile, maxContainers) {
  const containers = []; const seen = new Map(); const fileRoute = routePathFromFile(relativePath);
  const visit = (node, ancestors = []) => {
    if (containers.length >= maxContainers) return;
    const span = lineSpan(sourceFile, node);
    const className = ts.isClassDeclaration(node) || ts.isClassExpression(node) ? declarationName(node) : null;
    const nextAncestors = className ? [...ancestors, { kind: 'class', name: className }] : ancestors;
    let childAncestors = nextAncestors;
    if (ts.isFunctionDeclaration(node) && declarationName(node)) {
      const name = declarationName(node); const owner = routeOwner(ancestors);
      addContainer(containers, { kind: 'function', name, startLine: span.startLine, endLine: span.endLine, container: `function:${owner ? `${owner}.` : ''}${name}` }, seen, relativePath);
      childAncestors = [...nextAncestors, { kind: 'function', name }];
    } else if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
      const name = declarationName(node); const owner = routeOwner(ancestors);
      if (name) { addContainer(containers, { kind: 'method', name, startLine: span.startLine, endLine: span.endLine, container: `method:${owner ? `${owner}.` : ''}${name}` }, seen, relativePath); childAncestors = [...nextAncestors, { kind: 'function', name }]; }
    } else if (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      const name = declarationName(node); const owner = routeOwner(ancestors);
      if (name) { const functionSpan = lineSpan(sourceFile, node.initializer); addContainer(containers, { kind: 'function', name, startLine: functionSpan.startLine, endLine: functionSpan.endLine, container: `function:${owner ? `${owner}.` : ''}${name}` }, seen, relativePath); childAncestors = [...nextAncestors, { kind: 'function', name }]; }
    }
    if (ts.isCallExpression(node)) {
      const method = routeMethod(node); const route = literalRouteValue(node.arguments[0]);
      if (method && route !== null) {
        const owner = routeOwner(ancestors); const routeSpan = lineSpan(sourceFile, node);
        addContainer(containers, { kind: 'route', name: `${method} ${route || '/'}`, receiver: propertyName(node.expression.expression), sourceStart: node.getStart(sourceFile), method, route: route || '/', startLine: routeSpan.startLine, endLine: routeSpan.endLine, container: `route:${owner ? `${owner}.` : ''}${method} ${route || '/'}` }, seen, relativePath);
      }
    }
    if (fileRoute && ts.isFunctionDeclaration(node) && declarationName(node) && isExported(node) && /^(?:GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)$/.test(declarationName(node))) {
      const name = declarationName(node); const routeSpan = lineSpan(sourceFile, node);
      addContainer(containers, { kind: 'route', name: `${name} ${fileRoute}`, sourceStart: node.getStart(sourceFile), method: name, route: fileRoute, startLine: routeSpan.startLine, endLine: routeSpan.endLine, container: `route:${name} ${fileRoute}` }, seen, relativePath);
    }
    ts.forEachChild(node, (child) => visit(child, childAncestors));
  };
  visit(sourceFile);
  return containers;
}

function indentationEnd(lines, startLine) {
  const source = lines[startLine - 1] || ''; const base = source.match(/^\s*/)?.[0].length || 0;
  for (let index = startLine; index < lines.length; index += 1) {
    if (!lines[index].trim()) continue;
    const indent = lines[index].match(/^\s*/)?.[0].length || 0;
    if (indent <= base && /^(?:async\s+)?(?:def|class)\b/.test(lines[index].trim())) return index;
  }
  return lines.length;
}
function addTextContainers(relativePath, text, lines, containers, seen, language, maxContainers) {
  const bounded = text.slice(0, MAX_SOURCE_CHARS);
  if (language === 'python') {
    const definitionLineNumber = monotonicLineNumber(bounded);
    for (const match of bounded.matchAll(/(?:^|\n)\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/g)) {
      const prefix = match[0].lastIndexOf('\n'); const startLine = definitionLineNumber(match.index + (prefix >= 0 ? prefix + 1 : 0));
      addContainer(containers, { kind: 'function', name: match[1], startLine, endLine: indentationEnd(lines, startLine), container: `function:${match[1]}` }, seen, relativePath);
      if (containers.length > maxContainers) return;
    }
    const routeLineNumber = monotonicLineNumber(bounded);
    for (const match of bounded.matchAll(/@(?:app|router)\.(get|post|put|patch|delete|route)\s*\(\s*["']([^"']{1,240})["']/gi)) {
      const startLine = routeLineNumber(match.index); const method = match[1].toUpperCase() === 'ROUTE' ? 'ROUTE' : match[1].toUpperCase();
      addContainer(containers, { kind: 'route', name: `${method} ${match[2]}`, method, route: match[2], startLine, endLine: lines.length, container: `route:${method} ${match[2]}` }, seen, relativePath);
      if (containers.length > maxContainers) return;
    }
    return;
  }
  const expressions = language === 'ruby' ? /(?:^|\n)\s*def\s+([A-Za-z_]\w*[!?=]?)/g : /(?:^|\n)\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/g;
  const lineNumber = monotonicLineNumber(bounded);
  for (const match of bounded.matchAll(expressions)) {
    const prefix = match[0].lastIndexOf('\n'); const startLine = lineNumber(match.index + (prefix >= 0 ? prefix + 1 : 0)); const kind = language === 'ruby' ? 'method' : 'function';
    addContainer(containers, { kind, name: match[1], startLine, endLine: lines.length, container: `${kind}:${match[1]}` }, seen, relativePath);
    if (containers.length > maxContainers) return;
  }
}

export function parseSemanticSource({ relativePath = '', text = '' } = {}) {
  const bounded = String(text).slice(0, MAX_SOURCE_CHARS);
  if (!isTypeScriptPath(relativePath)) return { sourceFile: null, diagnostics: [], supported: false, text: bounded };
  const sourceFile = ts.createSourceFile(normalize(relativePath), bounded, ts.ScriptTarget.Latest, true, scriptKindFor(relativePath));
  return { sourceFile, diagnostics: Array.isArray(sourceFile.parseDiagnostics) ? sourceFile.parseDiagnostics : [], supported: true, text: bounded };
}
export function extractSemanticContainers({ relativePath = '', text = '', maxContainers = 500 } = {}) {
  const bounded = String(text).slice(0, MAX_SOURCE_CHARS); const lines = bounded.split(/\r?\n/); const containers = []; const seen = new Map(); const language = languageFor(relativePath);
  let parseGap = null;
  if (isTypeScriptPath(relativePath)) { const parsed = parseSemanticSource({ relativePath, text: bounded }); if (parsed.sourceFile && !parsed.diagnostics.length) containers.push(...extractJavaScriptContainers(relativePath, parsed.sourceFile, maxContainers + 1)); if (parsed.diagnostics.length) parseGap = 'Source parse diagnostics prevented complete semantic container analysis.'; }
  else addTextContainers(relativePath, bounded, lines, containers, seen, language, maxContainers);
  const result = containers.slice(0, maxContainers).sort((left, right) => left.startLine - right.startLine || left.container.localeCompare(right.container));
  Object.defineProperty(result, 'parseGap', { value: parseGap, enumerable: false });
  Object.defineProperty(result, 'containerGap', { value: containers.length > maxContainers ? 'Semantic container limit reached before the file was fully analyzed.' : null, enumerable: false });
  return result;
}
export function containerForLine(containers, line, fallback = 'file') {
  const lineNumber = Math.max(1, Number(line) || 1); const matches = (containers || []).filter((item) => item.startLine <= lineNumber && item.endLine >= lineNumber);
  if (!matches.length) return fallback;
  matches.sort((left, right) => (left.endLine - left.startLine) - (right.endLine - right.startLine) || left.startLine - right.startLine || left.container.localeCompare(right.container));
  return matches[0].container;
}
export function semanticContainerForLine({ relativePath, text, line, containers } = {}) { return containerForLine(containers || extractSemanticContainers({ relativePath, text }), line, `file:${normalize(relativePath)}`); }
export function semanticFingerprint({ type = 'code', ruleId, relativePath, container } = {}) { return stableHash([type, String(ruleId || ''), normalize(relativePath), String(container || '')]); }
