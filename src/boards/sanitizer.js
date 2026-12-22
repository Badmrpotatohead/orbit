import { posix as pathPosix } from 'node:path';

const BANNED_ELEMENTS = new Set([
  'script', 'iframe', 'object', 'embed', 'form', 'link', 'base', 'meta', 'svg',
]);
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
const URL_ATTRIBUTES = new Set([
  'href', 'src', 'srcset', 'poster', 'action', 'formaction', 'ping', 'xlink:href',
]);
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export class BoardDocumentError extends Error {
  constructor(message, code = 'invalid_board_document') {
    super(message);
    this.name = 'BoardDocumentError';
    this.code = code;
    this.status = 400;
  }
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);?/gi, (_match, digits) => String.fromCodePoint(Number.parseInt(digits, 16)))
    .replace(/&#([0-9]+);?/g, (_match, digits) => String.fromCodePoint(Number.parseInt(digits, 10)))
    .replace(/&(amp|quot|apos|lt|gt);/gi, (_match, name) => ({
      amp: '&', quot: '"', apos: "'", lt: '<', gt: '>',
    })[name.toLowerCase()]);
}

function decodeCssEscapes(value) {
  return String(value || '')
    .replace(/\\([0-9a-f]{1,6})(?:\r\n|[\t\n\f\r ])?/gi, (_match, digits) => String.fromCodePoint(Number.parseInt(digits, 16)))
    .replace(/\\([^\r\n0-9a-f])/gi, '$1');
}

function findTagEnd(source, start) {
  let quote = null;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '>') return index;
  }
  return -1;
}

function parseAttributes(raw) {
  const attributes = [];
  let index = 0;
  while (index < raw.length) {
    while (/\s/.test(raw[index] || '')) index += 1;
    if (index >= raw.length || raw[index] === '/') break;
    const nameStart = index;
    while (index < raw.length && !/[\s=/>]/.test(raw[index])) index += 1;
    const name = raw.slice(nameStart, index);
    if (!name) {
      index += 1;
      continue;
    }
    while (/\s/.test(raw[index] || '')) index += 1;
    let value = null;
    if (raw[index] === '=') {
      index += 1;
      while (/\s/.test(raw[index] || '')) index += 1;
      const quote = raw[index] === '"' || raw[index] === "'" ? raw[index++] : null;
      const valueStart = index;
      if (quote) {
        while (index < raw.length && raw[index] !== quote) index += 1;
        value = raw.slice(valueStart, index);
        if (raw[index] === quote) index += 1;
      } else {
        while (index < raw.length && !/[\s>]/.test(raw[index])) index += 1;
        value = raw.slice(valueStart, index);
      }
    }
    attributes.push({ name, value });
  }
  return attributes;
}

function normalizedAssetName(value, boardId) {
  const decoded = decodeHtmlEntities(value).trim().replaceAll('\\', '/');
  let relative = decoded;
  const absolutePrefix = `/boards/${encodeURIComponent(boardId)}/assets/`;
  if (relative.startsWith(absolutePrefix)) relative = `assets/${relative.slice(absolutePrefix.length)}`;
  if (!relative.startsWith('assets/')) return null;
  const name = relative.slice('assets/'.length);
  if (!name || name.includes('/') || name === '.' || name === '..') return null;
  if (pathPosix.basename(name) !== name) return null;
  return name;
}

function resolvedAssetUrl(value, boardId) {
  const name = normalizedAssetName(value, boardId);
  return name ? `/boards/${encodeURIComponent(boardId)}/assets/${encodeURIComponent(name)}` : null;
}

function splitDeclarations(value) {
  const parts = [];
  let start = 0;
  let quote = null;
  let parens = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === quote && value[index - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(') parens += 1;
    else if (char === ')') parens = Math.max(0, parens - 1);
    else if (char === ';' && parens === 0) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function rewriteCssUrls(value, boardId) {
  let unsafe = false;
  const rewritten = value.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (_match, _quote, rawUrl) => {
    const local = resolvedAssetUrl(rawUrl, boardId);
    if (!local) {
      unsafe = true;
      return 'none';
    }
    return `url("${local}")`;
  });
  return { value: rewritten, unsafe };
}

export function sanitizeCssDeclarations(css, { boardId }) {
  const decoded = decodeCssEscapes(decodeHtmlEntities(css));
  const safe = [];
  for (const rawDeclaration of splitDeclarations(decoded)) {
    const declaration = rawDeclaration.trim();
    if (!declaration) continue;
    const colon = declaration.indexOf(':');
    if (colon <= 0) continue;
    const property = declaration.slice(0, colon).trim();
    const value = declaration.slice(colon + 1).trim();
    if (!/^--[\w-]+$|^-?[a-z][\w-]*$/i.test(property)) continue;
    if (/image-set\s*\(/i.test(value) || /\\(?:[0-9a-f]{1,6}\s?|.)/i.test(value)) continue;
    const rewritten = rewriteCssUrls(value, boardId);
    if (rewritten.unsafe) continue;
    safe.push(`${property}: ${rewritten.value}`);
  }
  return safe.join('; ');
}

function findMatchingBrace(css, openingIndex) {
  let depth = 0;
  let quote = null;
  for (let index = openingIndex; index < css.length; index += 1) {
    const char = css[index];
    if (quote) {
      if (char === quote && css[index - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function containsTopLevelBrace(value) {
  let quote = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === quote && value[index - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '{') return true;
  }
  return false;
}

export function sanitizeStylesheet(css, { boardId }) {
  const withoutImports = decodeCssEscapes(decodeHtmlEntities(css)).replace(/@import\b[^;{}]*(?:;|$)/gi, '');
  let output = '';
  let cursor = 0;
  while (cursor < withoutImports.length) {
    const opening = withoutImports.indexOf('{', cursor);
    if (opening < 0) {
      output += withoutImports.slice(cursor).replace(/@import\b[\s\S]*$/gi, '');
      break;
    }
    const closing = findMatchingBrace(withoutImports, opening);
    if (closing < 0) throw new BoardDocumentError('CSS parse failure: unclosed block', 'board_css_parse_failure');
    const prefix = withoutImports.slice(cursor, opening);
    const body = withoutImports.slice(opening + 1, closing);
    if (!/@font-face\s*$/i.test(prefix.trim())) {
      const safeBody = containsTopLevelBrace(body)
        ? sanitizeStylesheet(body, { boardId })
        : sanitizeCssDeclarations(body, { boardId });
      output += `${prefix}{${safeBody}}`;
    } else {
      output += prefix.replace(/@font-face\s*$/i, '');
    }
    cursor = closing + 1;
  }
  return output.replace(/image-set\s*\([^)]*\)/gi, 'none');
}

function sanitizeTag(tagName, attributes, { boardId, selfClosing }) {
  const safeAttributes = [];
  let externalHref = null;
  let removedImage = false;
  for (const attribute of attributes) {
    const name = attribute.name.toLowerCase();
    if (!/^[a-z_:][a-z0-9_.:-]*$/i.test(name)) continue;
    if (name.startsWith('on') || URL_ATTRIBUTES.has(name) && !['href', 'src'].includes(name)) continue;
    if (name === 'style') {
      const safeStyle = sanitizeCssDeclarations(attribute.value || '', { boardId });
      if (safeStyle) safeAttributes.push(`style="${escapeHtml(safeStyle)}"`);
      continue;
    }
    if (name === 'href') {
      const decoded = decodeHtmlEntities(attribute.value || '').trim();
      if (decoded.startsWith('#') && /^#[A-Za-z][\w:.-]*$/.test(decoded)) {
        safeAttributes.push(`href="${escapeHtml(decoded)}"`);
      } else {
        const local = resolvedAssetUrl(decoded, boardId);
        if (local) safeAttributes.push(`href="${escapeHtml(local)}"`);
        else if (tagName === 'a' && decoded) externalHref = decoded;
      }
      continue;
    }
    if (name === 'src') {
      const local = resolvedAssetUrl(attribute.value || '', boardId);
      if (local) safeAttributes.push(`src="${escapeHtml(local)}"`);
      else if (tagName === 'img') removedImage = true;
      continue;
    }
    if (attribute.value === null) safeAttributes.push(name);
    else safeAttributes.push(`${name}="${escapeHtml(attribute.value)}"`);
  }
  if (removedImage) {
    return {
      html: '<span class="orbit-board-removed-image" role="note">Remote image removed; attach it as a board asset.</span>',
      externalHref: null,
      replacesElement: true,
    };
  }
  if (tagName === 'a' && externalHref) {
    return {
      html: '<span class="orbit-board-removed-link">',
      externalHref,
      replacesElement: false,
    };
  }
  const suffix = selfClosing && !VOID_ELEMENTS.has(tagName) ? ' /' : '';
  return {
    html: `<${tagName}${safeAttributes.length ? ` ${safeAttributes.join(' ')}` : ''}${suffix}>`,
    externalHref: null,
    replacesElement: false,
  };
}

export function extractBoardItemSlugs(source) {
  const slugs = [];
  const seen = new Set();
  const pattern = /\bdata-board-item\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const match of String(source || '').matchAll(pattern)) {
    const slug = decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!SLUG_RE.test(slug)) {
      throw new BoardDocumentError(`Invalid board item slug: ${slug || '(empty)'}`, 'invalid_board_item_slug');
    }
    if (seen.has(slug)) {
      throw new BoardDocumentError(`Duplicate board item slug: ${slug}`, 'duplicate_board_item_slug');
    }
    seen.add(slug);
    slugs.push(slug);
  }
  return slugs;
}

export function boardParseFailureCard(source, message) {
  return '<section class="orbit-board-parse-error" role="alert">'
    + '<h2>Board document could not be rendered</h2>'
    + `<p>${escapeHtml(message)}</p>`
    + `<pre>${escapeHtml(source)}</pre>`
    + '</section>';
}

export function sanitizeBoardHtml(source, { boardId }) {
  const raw = String(source ?? '');
  try {
    if (!boardId) throw new BoardDocumentError('boardId is required');
    if (raw.includes('\0')) throw new BoardDocumentError('HTML parse failure: NUL byte', 'board_html_parse_failure');
    let output = '';
    let cursor = 0;
    let suppressedElement = null;
    const anchorModes = [];
    while (cursor < raw.length) {
      const opening = raw.indexOf('<', cursor);
      if (opening < 0) {
        if (!suppressedElement) output += raw.slice(cursor);
        break;
      }
      if (!suppressedElement) output += raw.slice(cursor, opening);
      if (raw.startsWith('<!--', opening)) {
        const commentEnd = raw.indexOf('-->', opening + 4);
        if (commentEnd < 0) throw new BoardDocumentError('HTML parse failure: unclosed comment', 'board_html_parse_failure');
        cursor = commentEnd + 3;
        continue;
      }
      const tagEnd = findTagEnd(raw, opening + 1);
      if (tagEnd < 0) throw new BoardDocumentError('HTML parse failure: unclosed tag', 'board_html_parse_failure');
      const token = raw.slice(opening, tagEnd + 1);
      if (/^<!doctype\b/i.test(token)) {
        if (!suppressedElement) output += '<!doctype html>';
        cursor = tagEnd + 1;
        continue;
      }
      const tagMatch = token.match(/^<\s*(\/)?\s*([a-z][a-z0-9:-]*)\b([\s\S]*?)>$/i);
      if (!tagMatch) {
        if (!suppressedElement) output += escapeHtml(token);
        cursor = tagEnd + 1;
        continue;
      }
      const closing = Boolean(tagMatch[1]);
      const tagName = tagMatch[2].toLowerCase();
      const tail = tagMatch[3] || '';
      const selfClosing = /\/\s*$/.test(tail) || VOID_ELEMENTS.has(tagName);

      if (suppressedElement) {
        if (closing && tagName === suppressedElement) suppressedElement = null;
        cursor = tagEnd + 1;
        continue;
      }
      if (BANNED_ELEMENTS.has(tagName)) {
        if (!closing && !selfClosing) suppressedElement = tagName;
        cursor = tagEnd + 1;
        continue;
      }
      if (closing) {
        if (tagName === 'a') {
          const mode = anchorModes.pop();
          output += mode
            ? ` <span class="orbit-board-removed-url">${escapeHtml(mode)}</span></span>`
            : '</a>';
        } else {
          output += `</${tagName}>`;
        }
        cursor = tagEnd + 1;
        continue;
      }
      if (tagName === 'style') {
        const closePattern = /<\/style\s*>/gi;
        closePattern.lastIndex = tagEnd + 1;
        const closeMatch = closePattern.exec(raw);
        if (!closeMatch) throw new BoardDocumentError('HTML parse failure: unclosed style element', 'board_html_parse_failure');
        const css = raw.slice(tagEnd + 1, closeMatch.index);
        output += `<style>${sanitizeStylesheet(css, { boardId })}</style>`;
        cursor = closeMatch.index + closeMatch[0].length;
        continue;
      }
      const sanitized = sanitizeTag(tagName, parseAttributes(tail), { boardId, selfClosing });
      output += sanitized.html;
      if (tagName === 'a' && !selfClosing && !sanitized.replacesElement) anchorModes.push(sanitized.externalHref || false);
      cursor = tagEnd + 1;
    }
    if (suppressedElement) {
      throw new BoardDocumentError(`HTML parse failure: unclosed ${suppressedElement} element`, 'board_html_parse_failure');
    }
    return { ok: true, html: output, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, html: boardParseFailureCard(raw, message), error: message };
  }
}

export function boardCsp() {
  return "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; font-src 'self'; connect-src 'none'";
}

export function boardIframeSandbox() {
  return 'sandbox';
}
