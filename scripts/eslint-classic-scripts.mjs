/**
 * Which files under src/ are CLASSIC scripts vs ES modules.
 *
 * package.json has "type": "module", so ESLint would otherwise treat every
 * src/**\/*.js as ESM. That is wrong for the ~48 files dashboard.html (and the
 * other Electron pages) load with a plain <script src="..."> tag: those share a
 * single script scope, have no import/export, and must be linted as scripts.
 *
 * Rather than hand-maintaining that list, derive it from the pages themselves —
 * a new <script src> added to dashboard.html is then linted correctly with no
 * config edit. Used by eslint.config.mjs and by
 * scripts/derive-classic-script-globals.mjs.
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC_ROOT = 'src';

/**
 * Renderer files no page references with a script tag or a literal loader call,
 * so the scan below cannot find them. Keep this list short and justified — if
 * a file can be discovered from the page, it should be, not listed here.
 */
const EXTRA_CLASSIC_SCRIPTS = [
    // Self-documents as "Classic script so first-launch inline code and Settings
    // can both call it"; injected at runtime, never named in a page.
    'src/modules/alpha-guide-modal.js',
];

/** Every .html page under src/, as repo-relative POSIX paths. */
export function htmlPages(root = SRC_ROOT) {
    const out = [];
    const walk = (dir) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (entry.name === 'node_modules') continue;
            const full = path.posix.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.html')) out.push(full);
        }
    };
    walk(root);
    return out.sort();
}

function resolveScriptSrc(pagePath, src) {
    // Pages are served with src/ as the web root, so "/foo.js" means "src/foo.js".
    if (src.startsWith('/')) return path.posix.join(SRC_ROOT, src.slice(1));
    return path.posix.normalize(path.posix.join(path.posix.dirname(pagePath), src));
}

/**
 * Scan the pages and bucket their local eager and lazy scripts.
 * @returns {{ classic: string[], browserModule: string[] }}
 */
export function scanPageScripts(root = SRC_ROOT) {
    const classic = new Set();
    const browserModule = new Set();

    for (const page of htmlPages(root)) {
        let html;
        try {
            html = fs.readFileSync(page, 'utf8');
        } catch {
            continue;
        }
        for (const match of html.matchAll(/<script\b([^>]*?)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>/gi)) {
            const src = match[2];
            if (/^(?:https?:)?\/\//.test(src)) continue; // CDN
            const file = resolveScriptSrc(page, src);
            if (!fs.existsSync(file)) continue;
            const attrs = `${match[1]} ${match[3]}`;
            if (/\btype\s*=\s*["']module["']/i.test(attrs)) browserModule.add(file);
            else classic.add(file);
        }

        // Renderer code the page pulls in lazily, e.g. import('/onboarding-highlight.js').
        // Always a module, and browser code either way.
        for (const match of html.matchAll(/\bimport\(\s*["']([^"']+\.m?js)["']\s*\)/g)) {
            const file = resolveScriptSrc(page, match[1]);
            if (fs.existsSync(file)) browserModule.add(file);
        }

        // The dashboard loader appends an ordinary script element. Its files
        // share the same renderer scope as the eagerly loaded classic scripts.
        for (const match of html.matchAll(/\bwindow\.loadDashboardScript\(\s*["']([^"']+\.js)["']\s*\)/g)) {
            const file = resolveScriptSrc(page, match[1]);
            if (fs.existsSync(file)) classic.add(file);
        }
    }

    for (const file of EXTRA_CLASSIC_SCRIPTS) {
        if (fs.existsSync(file)) classic.add(file);
    }

    // A file loaded as a module anywhere is a module everywhere.
    for (const file of browserModule) classic.delete(file);

    return { classic: [...classic].sort(), browserModule: [...browserModule].sort() };
}

/**
 * Inline <script> blocks (no src) that run in classic mode, as { label, code }.
 * These are part of the same shared script scope as the classic files.
 */
export function inlineClassicBlocks(root = SRC_ROOT) {
    const blocks = [];
    for (const page of htmlPages(root)) {
        let html;
        try {
            html = fs.readFileSync(page, 'utf8');
        } catch {
            continue;
        }
        let index = 0;
        for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
            const attrs = match[1];
            if (/\bsrc\s*=/.test(attrs)) continue;
            // Skip type="module", type="application/json", templates, etc.
            if (/\btype\s*=\s*["'](?!text\/javascript["'])/i.test(attrs)) continue;
            blocks.push({ label: `${page}#inline${index++}`, code: match[2] });
        }
    }
    return blocks;
}
