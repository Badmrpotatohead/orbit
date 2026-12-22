import assert from 'node:assert/strict';

export function matchingDelimiter(source, openIndex, open = '{', close = '}') {
  assert.equal(source[openIndex], open, `expected ${open} at index ${openIndex}`);
  let depth = 0;
  let index = openIndex;
  let state = 'code';
  let quote = null;
  const braceStack = [];
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (state === 'line-comment') {
      if (char === '\n') state = 'code';
      index += 1;
      continue;
    }
    if (state === 'block-comment') {
      if (char === '*' && next === '/') { state = 'code'; index += 2; continue; }
      index += 1;
      continue;
    }
    if (state === 'string') {
      if (char === '\\') { index += 2; continue; }
      if (char === quote) { state = 'code'; quote = null; }
      index += 1;
      continue;
    }
    if (state === 'template') {
      if (char === '\\') { index += 2; continue; }
      if (char === '`') { state = 'code'; index += 1; continue; }
      if (char === '$' && next === '{') { braceStack.push('template'); state = 'code'; index += 2; continue; }
      index += 1;
      continue;
    }
    if (char === '/' && next === '/') { state = 'line-comment'; index += 2; continue; }
    if (char === '/' && next === '*') { state = 'block-comment'; index += 2; continue; }
    if (char === '"' || char === "'") { state = 'string'; quote = char; index += 1; continue; }
    if (char === '`') { state = 'template'; index += 1; continue; }
    if (char === '{') {
      braceStack.push('block');
      if (open === '{') depth += 1;
      index += 1;
      continue;
    }
    if (char === '}') {
      const kind = braceStack.pop();
      if (open === '{' && kind === 'block') {
        depth -= 1;
        if (depth === 0) return index;
      } else if (kind === 'template') {
        state = 'template';
      }
      index += 1;
      continue;
    }
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  throw new Error(`unbalanced ${open}${close} from index ${openIndex}`);
}

export function extractFunction(source, name) {
  const match = new RegExp(`(?:^|\\n)(\\s*)((?:async\\s+)?function\\s+${name}\\s*\\()`).exec(source);
  assert.ok(match, `${name} must exist in the source under test`);
  const start = match.index + (match[0].startsWith('\n') ? 1 : 0) + match[1].length;
  const paramsOpen = source.indexOf('(', start);
  const paramsClose = matchingDelimiter(source, paramsOpen, '(', ')');
  const bodyOpen = source.indexOf('{', paramsClose);
  const bodyClose = matchingDelimiter(source, bodyOpen);
  return source.slice(start, bodyClose + 1);
}
