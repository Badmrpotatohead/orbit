// Renderer for the small formatting vocabulary used in src/content/site.json.
//
// Copy is edited through /admin by a human in a plain textarea, so the source
// must never be raw HTML — everything is escaped first and only three forms are
// then re-introduced:
//
//   *text*          → <em>            (accent colour, per-section via emClass)
//   **text**        → <strong>
//   [label](/path)  → <a href="/path">
//
// Links are restricted to site-relative paths, anchors, and https URLs. Anything
// else renders as inert text rather than a link.

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};

// Output is inserted as element content (set:html), never into an attribute,
// so `&`, `<`, `>` and `"` are sufficient. Do not reuse this for attributes.
function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (char) => ESCAPES[char]);
}

function isSafeHref(href: string): boolean {
  if (href.startsWith('/') || href.startsWith('#')) return true;
  return /^https:\/\/[^\s]+$/i.test(href);
}

export interface RichTextOptions {
  /** Class applied to <em> — the site tints emphasis per section (blue/green/purple). */
  emClass?: string;
}

/**
 * Render one editable string to safe HTML.
 * Order matters: ** is consumed before * so bold isn't shredded into emphasis.
 */
export function rich(input: unknown, options: RichTextOptions = {}): string {
  let out = escapeHtml(String(input ?? ''));

  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (whole, label: string, href: string) => {
    // href was escaped above; unescape the entities that can legitimately appear
    // in a URL before validating it.
    const rawHref = href.replace(/&amp;/g, '&');
    if (!isSafeHref(rawHref)) return whole;
    return `<a href="${href}">${label}</a>`;
  });

  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  const openEm = options.emClass ? `<em class="${escapeHtml(options.emClass)}">` : '<em>';
  out = out.replace(/\*([^*]+)\*/g, `${openEm}$1</em>`);

  return out;
}

/** Strip formatting markers — for <title>, meta description, and alt text. */
export function plain(input: unknown): string {
  return String(input ?? '')
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1');
}
