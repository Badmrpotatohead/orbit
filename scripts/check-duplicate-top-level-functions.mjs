#!/usr/bin/env node
// scripts/check-duplicate-top-level-functions.mjs
//
// Collision check for duplicate top-level function declarations in the
// dashboard's SHARED classic script scope.
//
// src/dashboard.html's inline <script> blocks and every non-module
// <script src="..."> it loads all execute in ONE document-wide script scope.
// Two files declaring `function foo()` at top level is not an error the
// browser reports — the later-loading one silently wins. That is how
// pipeline.js's 1-arg sandboxResolveManually came to overwrite
// dashboard.html's 3-arg version and break the conflict-resolution button.
// no-redeclare cannot see this: ESLint lints each file in isolation.
//
// Usage:
//   node scripts/check-duplicate-top-level-functions.mjs           # check
//   node scripts/check-duplicate-top-level-functions.mjs --json    # machine output
//   node scripts/check-duplicate-top-level-functions.mjs --write-allowlist
//
// Exit codes:
//   0  no collisions, or every collision is in the allowlist (reported as warnings)
//   1  at least one collision that is NOT allowlisted, or a source unit failed to parse
//      (a unit we cannot parse is a unit we cannot clear — never skipped silently)
//
// Allowlist: duplicate-function-allowlist.json at the repo root. Each entry
// records the exact set of files that may share the name today and is a TODO
// for the Series 7 de-duplication. A NEW file declaring an allowlisted name
// still fails — the allowlist pins the file set, not just the name.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as espree from 'espree';
import globals from 'globals';
import { changedFilesInRange, listPushedRanges, readCommitSources } from './git-push-source.mjs';

const REPO_ROOT = process.env.ORBIT_DUPLICATE_REPO_ROOT
    ? path.resolve(process.env.ORBIT_DUPLICATE_REPO_ROOT)
    : path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = 'src/dashboard.html';
const ALLOWLIST_FILE = 'duplicate-function-allowlist.json';

const PARSE_OPTIONS = {
    ecmaVersion: 'latest',
    sourceType: 'script',
    loc: true,
    // Inline blocks and classic scripts are browser code; JSX/TS never appear here.
    ecmaFeatures: { globalReturn: false },
};

function repoPath(rel) {
    return path.join(REPO_ROOT, rel);
}

function sourceExists(file, sourceByFile = null) {
    return sourceByFile ? sourceByFile.has(file) : fs.existsSync(repoPath(file));
}

function readSource(file, sourceByFile = null) {
    if (sourceByFile) {
        if (!sourceByFile.has(file)) throw new Error(`${file} is missing from the pushed commit`);
        return sourceByFile.get(file);
    }
    return fs.readFileSync(repoPath(file), 'utf8');
}

function resolveScriptSrc(pagePath, src, sourceByFile = null) {
    if (!src.startsWith('/')) {
        return path.posix.normalize(path.posix.join(path.posix.dirname(pagePath), src));
    }
    // Pages are served with src/ as the web root, so "/foo.js" means "src/foo.js" —
    // except for the third-party bundles under /vendor, which are served from the
    // repo-root vendor/ directory. Try the web root first, then the repo root.
    const fromWebRoot = path.posix.join('src', src.slice(1));
    if (sourceExists(fromWebRoot, sourceByFile)) return fromWebRoot;
    const fromRepoRoot = src.slice(1);
    if (sourceExists(fromRepoRoot, sourceByFile)) return fromRepoRoot;
    return fromWebRoot;
}

/**
 * Every source unit that shares dashboard.html's classic script scope.
 *
 * A "unit" is one parseable chunk of JS: an inline <script> block (labelled
 * `src/dashboard.html#inlineN`) or a classic <script src> file. Both inline
 * blocks and loaded files are included — scanning only the files, or only the
 * first inline block, is exactly how a collision goes unnoticed.
 *
 * @returns {{ units: Array<{label: string, file: string, code: string, lineOffset: number}>, skipped: string[] }}
 */
export function collectScopeUnits(page = PAGE, { sourceByFile = null } = {}) {
    const html = readSource(page, sourceByFile);
    const units = [];
    const skipped = [];
    let inlineIndex = 0;

    // Walk every <script> element in document order, so inline blocks and
    // src files are both seen and neither can be missed by a partial scan.
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const attrs = match[1];
        const body = match[2];
        const isModule = /\btype\s*=\s*["']module["']/i.test(attrs);
        const srcMatch = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i);

        if (srcMatch) {
            const src = srcMatch[1];
            if (/^(?:https?:)?\/\//.test(src)) continue; // CDN — not ours to police
            if (isModule) continue; // own scope, cannot collide
            const file = resolveScriptSrc(page, src, sourceByFile);
            if (!sourceExists(file, sourceByFile)) {
                skipped.push(`${file} (referenced by ${page} but missing on disk)`);
                continue;
            }
            units.push({
                label: file,
                file,
                code: readSource(file, sourceByFile),
                lineOffset: 0,
            });
            continue;
        }

        // Inline block. Skip non-JS payloads (application/json, x-template, ...)
        // but keep bare <script> and type="text/javascript".
        if (isModule) continue;
        const typeMatch = attrs.match(/\btype\s*=\s*["']([^"']*)["']/i);
        if (typeMatch && !/^text\/javascript$/i.test(typeMatch[1].trim())) continue;
        if (!body.trim()) continue;

        // 1-based line of the block's first line, so reported lines match the file.
        const lineOffset = html.slice(0, match.index + match[0].indexOf('>') + 1).split('\n').length - 1;
        units.push({
            label: `${page}#inline${inlineIndex++}`,
            file: page,
            code: body,
            lineOffset,
        });
    }

    return { units, skipped };
}

/**
 * Top-level `function name(...)` declarations in one unit.
 * Only Program-level declarations count: a nested function is scoped to its
 * parent and cannot overwrite anything.
 */
function topLevelFunctionNames(unit) {
    const ast = espree.parse(unit.code, PARSE_OPTIONS);
    const found = [];
    for (const node of ast.body) {
        if (node.type !== 'FunctionDeclaration' || !node.id) continue;
        found.push({ name: node.id.name, line: node.loc.start.line + unit.lineOffset });
    }
    return found;
}

function addPatternNames(pattern, names) {
    if (!pattern) return;
    if (pattern.type === 'Identifier') {
        names.add(pattern.name);
        return;
    }
    if (pattern.type === 'RestElement' || pattern.type === 'AssignmentPattern') {
        addPatternNames(pattern.argument || pattern.left, names);
        return;
    }
    if (pattern.type === 'ArrayPattern') {
        for (const element of pattern.elements) addPatternNames(element, names);
        return;
    }
    if (pattern.type === 'ObjectPattern') {
        for (const property of pattern.properties) {
            addPatternNames(property.type === 'RestElement' ? property.argument : property.value, names);
        }
    }
}

function walkAst(node, visit) {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const [key, value] of Object.entries(node)) {
        if (key === 'loc' || key === 'range' || key === 'tokens') continue;
        if (Array.isArray(value)) {
            for (const child of value) walkAst(child, visit);
        } else {
            walkAst(value, visit);
        }
    }
}

function topLevelBindingNames(ast) {
    const names = new Set();
    for (const node of ast.body) {
        if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
            if (node.id) names.add(node.id.name);
        } else if (node.type === 'VariableDeclaration') {
            for (const declarator of node.declarations) addPatternNames(declarator.id, names);
        }
    }
    return names;
}

function functionLocalNames(fn) {
    const names = new Set();
    for (const param of fn.params || []) addPatternNames(param, names);
    walkAst(fn.body, (node) => {
        if (node.type === 'VariableDeclarator') addPatternNames(node.id, names);
        if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
            if (node.id) names.add(node.id.name);
            for (const param of node.params || []) addPatternNames(param, names);
        }
        if (node.type === 'FunctionExpression' && node.id) names.add(node.id.name);
        if (node.type === 'CatchClause') addPatternNames(node.param, names);
    });
    return names;
}

const CLASSIC_SCOPE_GLOBALS = (() => {
    try {
        const parsed = JSON.parse(fs.readFileSync(repoPath('eslint.classic-globals.json'), 'utf8'));
        return new Set(parsed.globals || []);
    } catch {
        return new Set();
    }
})();

const RUNTIME_GLOBALS = new Set([
    ...Object.keys(globals.browser),
    ...Object.keys(globals.builtin),
    ...Object.keys(globals.es2025),
]);

/**
 * Check the two Apollo startup functions against the same document-wide
 * classic-script declaration map used by the duplicate-function guard.
 *
 * This deliberately checks direct identifier calls only. Member calls such
 * as `window.orbit?.foo()` are resolved by the owning object and cannot be
 * proven from a page-level declaration map.
 */
export function findApolloUndefinedCalls(page = PAGE, { sourceByFile = null } = {}) {
    const { units, skipped } = collectScopeUnits(page, { sourceByFile });
    const parsedUnits = [];
    const parseErrors = [];
    const scopeNames = new Set(CLASSIC_SCOPE_GLOBALS);

    for (const unit of units) {
        try {
            const ast = espree.parse(unit.code, PARSE_OPTIONS);
            parsedUnits.push({ unit, ast });
            for (const name of topLevelBindingNames(ast)) scopeNames.add(name);
        } catch (err) {
            parseErrors.push({ label: unit.label, file: unit.file, message: err.message });
        }
    }

    for (const name of RUNTIME_GLOBALS) scopeNames.add(name);

    const findings = [];
    for (const { unit, ast } of parsedUnits) {
        for (const node of ast.body) {
            if (node.type !== 'FunctionDeclaration' || !node.id ||
                !['initApolloAI', 'apolloLoadSidebar'].includes(node.id.name)) continue;
            const localNames = functionLocalNames(node);
            walkAst(node.body, (child) => {
                if (child.type !== 'CallExpression' || child.callee?.type !== 'Identifier') return;
                const name = child.callee.name;
                if (scopeNames.has(name) || localNames.has(name)) return;
                findings.push({
                    function: node.id.name,
                    name,
                    file: unit.file,
                    label: unit.label,
                    line: child.loc.start.line + unit.lineOffset,
                    column: child.loc.start.column + 1,
                });
            });
        }
    }

    return { findings, parseErrors, unitCount: units.length, skipped };
}

/**
 * @returns {{ collisions: Array<{name: string, sites: Array<{label: string, file: string, line: number}>}>, parseErrors: Array<{label: string, message: string}>, unitCount: number, skipped: string[] }}
 */
export function findCollisions(page = PAGE, { sourceByFile = null } = {}) {
    const { units, skipped } = collectScopeUnits(page, { sourceByFile });
    const byName = new Map();
    const parseErrors = [];

    for (const unit of units) {
        let declarations;
        try {
            declarations = topLevelFunctionNames(unit);
        } catch (err) {
            parseErrors.push({ label: unit.label, file: unit.file, message: err.message });
            continue;
        }
        for (const decl of declarations) {
            if (!byName.has(decl.name)) byName.set(decl.name, []);
            byName.get(decl.name).push({ label: unit.label, file: unit.file, line: decl.line });
        }
    }

    const collisions = [];
    for (const [name, sites] of byName) {
        // A collision needs two distinct FILES. Two declarations inside one
        // file are ordinary no-redeclare territory and ESLint already sees them.
        if (new Set(sites.map((s) => s.file)).size < 2) continue;
        collisions.push({ name, sites: sites.sort((a, b) => a.label.localeCompare(b.label) || a.line - b.line) });
    }
    collisions.sort((a, b) => a.name.localeCompare(b.name));

    return { collisions, parseErrors, unitCount: units.length, skipped };
}

function loadAllowlist(source = null) {
    const file = repoPath(ALLOWLIST_FILE);
    if (source == null && !fs.existsSync(file)) return { entries: [] };
    const parsed = JSON.parse(source == null ? fs.readFileSync(file, 'utf8') : source);
    return { entries: Array.isArray(parsed.collisions) ? parsed.collisions : [] };
}

function filesOf(collision) {
    return [...new Set(collision.sites.map((s) => s.file))].sort();
}

function sameFileSet(a, b) {
    return a.length === b.length && a.every((f, i) => f === b[i]);
}

function writeAllowlist(collisions) {
    const payload = {
        _comment:
            'Known top-level function-name collisions in src/dashboard.html\'s shared classic script scope. ' +
            'Each entry is a TODO for the Series 7 de-duplication — the later-loading declaration silently wins today. ' +
            'Do NOT add entries to make a new collision pass; fix the collision instead. ' +
            'Regenerate with: npm run lint:dup-functions -- --write-allowlist',
        generatedBy: 'scripts/check-duplicate-top-level-functions.mjs',
        collisions: collisions.map((c) => ({
            name: c.name,
            files: filesOf(c),
            todo: `Series 7: rename or de-duplicate ${c.name} — the last file to load currently wins.`,
        })),
    };
    fs.writeFileSync(repoPath(ALLOWLIST_FILE), `${JSON.stringify(payload, null, 2)}\n`);
    return payload.collisions.length;
}

function describe(collision) {
    const sites = collision.sites.map((s) => `${s.label}:${s.line}`).join(', ');
    return `${collision.name} — declared in ${sites}`;
}

function argumentValue(name) {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] || null : null;
}

function classifyCollisions(result, allowlist) {
    const allowed = [];
    const blocking = [];
    for (const collision of result.collisions) {
        const entry = allowlist.entries.find((candidate) => candidate.name === collision.name);
        if (entry && sameFileSet(filesOf(collision), [...(entry.files || [])].sort())) {
            allowed.push(collision);
        } else {
            blocking.push({
                collision,
                reason: entry ? 'allowlisted, but the set of declaring files changed' : 'new collision',
            });
        }
    }
    return { allowed, blocking };
}

function printResult(result, { allowed, blocking, asJson = false, parseErrors = result.parseErrors } = {}) {
    if (asJson) {
        console.log(
            JSON.stringify(
                {
                    unitCount: result.unitCount,
                    skipped: result.skipped,
                    parseErrors,
                    allowlisted: allowed.map((collision) => ({ name: collision.name, files: filesOf(collision) })),
                    blocking: blocking.map((item) => ({ name: item.collision.name, files: filesOf(item.collision), reason: item.reason })),
                },
                null,
                2
            )
        );
    } else {
        for (const note of result.skipped) console.error(`[dup-functions] NOTE: skipped ${note}`);
        if (allowed.length) {
            console.error(`\n[dup-functions] ${allowed.length} known collision(s) (allowlisted — TODO for Series 7):`);
            for (const collision of allowed) console.error('  ! ' + describe(collision));
        }
    }

    if (parseErrors.length) {
        console.error('\n[dup-functions] CHECK FAILED — could not parse:');
        for (const error of parseErrors) console.error(`  ✗ ${error.label}: ${error.message}`);
    }
    if (blocking.length) {
        console.error('\n[dup-functions] COMMIT BLOCKED — duplicate top-level function name(s) in the shared script scope:\n');
        for (const item of blocking) console.error(`  ✗ ${describe(item.collision)}  (${item.reason})`);
    }
}

// Judged at the TIP of each pushed ref, once — the tree that will become the remote's.
// It read every pushed commit's own snapshot until 2026-09-05; on #7184's 15-commit push
// that was 15 full parses of the shared script scope (60s of a 249s hook) to answer a
// question about trees nobody will ever check out. Only the tip lands, so only the tip is
// judged, and a collision fixed later in the range is not a collision.
function runPushedCommitMode(refsFile, { asJson = false } = {}) {
    const ranges = listPushedRanges(REPO_ROOT, refsFile);
    if (!ranges.length) {
        console.error('[dup-functions] OK — push contains no new commits to inspect');
        return 0;
    }
    let failed = false;
    for (const { tip, base } of ranges) {
        const sources = readCommitSources(REPO_ROOT, tip, ['src', 'vendor', ALLOWLIST_FILE]);
        const result = findCollisions(PAGE, { sourceByFile: sources });
        const allowlist = loadAllowlist(sources.get(ALLOWLIST_FILE) ?? '{"collisions":[]}');
        const classified = classifyCollisions(result, allowlist);
        // Everything the range changed, so a parse error the push did not touch stays
        // reported-but-not-blocking exactly as it was per commit.
        const changed = new Set(changedFilesInRange(REPO_ROOT, tip, base));
        const pushedParseErrors = result.parseErrors.filter((error) => changed.has(error.file));
        const ignoredParseErrors = result.parseErrors.filter((error) => !changed.has(error.file));
        console.error(`[dup-functions] tip=${tip} base=${base || '(new ref)'} source_basis=git pushed_parse_errors=${pushedParseErrors.length} ignored_parse_errors_outside_push=${ignoredParseErrors.length}`);
        printResult(result, { ...classified, asJson, parseErrors: pushedParseErrors });
        if (pushedParseErrors.length || classified.blocking.length) failed = true;
    }
    if (!failed) console.error('[dup-functions] OK — the pushed tip contains no unexpected top-level function-name collisions');
    return failed ? 1 : 0;
}

async function main() {
    const argv = process.argv.slice(2);
    const asJson = argv.includes('--json');
    const refsFile = argumentValue('--refs-file');

    if (refsFile) {
        if (argv.includes('--write-allowlist')) throw new Error('--write-allowlist cannot be combined with --refs-file');
        process.exitCode = runPushedCommitMode(refsFile, { asJson });
        return;
    }

    let result;
    try {
        result = findCollisions();
    } catch (err) {
        console.error(`[dup-functions] ${err.message}`);
        process.exit(1);
    }

    if (argv.includes('--write-allowlist')) {
        const count = writeAllowlist(result.collisions);
        console.error(`[dup-functions] wrote ${ALLOWLIST_FILE} with ${count} known collision(s)`);
        process.exit(0);
    }

    const { allowed, blocking } = classifyCollisions(result, loadAllowlist());
    printResult(result, { allowed, blocking, asJson });

    if (result.parseErrors.length) {
        console.error('\n[dup-functions] An unparseable unit is an unchecked unit — fix the syntax error.\n');
        process.exit(1);
    }

    if (!blocking.length) {
        console.error(
            `\n[dup-functions] OK — ${result.unitCount} script unit(s) in ${PAGE}'s shared scope, ` +
                `no unexpected top-level function-name collisions`
        );
        process.exit(0);
    }

    console.error(
        `\n[dup-functions] These files share one document scope, so the later-loading declaration silently ` +
            `overwrites the earlier one. Rename one of them. Do NOT add the name to ${ALLOWLIST_FILE} — ` +
            `that file records pre-existing collisions only.\n`
    );
    process.exit(1);
}

const invokedDirectly =
    process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('check-duplicate-top-level-functions.mjs');
if (invokedDirectly) await main();
