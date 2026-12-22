/**
 * Regenerate eslint.classic-globals.json.
 *
 *   node scripts/derive-classic-script-globals.mjs           # check (exit 1 if stale)
 *   node scripts/derive-classic-script-globals.mjs --write   # rewrite the file
 *
 * The dashboard's classic <script> files share one script scope: a top-level
 * `function foo()` in state.js is visible to pipeline.js. ESLint lints one file
 * at a time and cannot see that, so every cross-file name looks like no-undef.
 * We close the gap by declaring the shared surface in the ESLint config instead
 * of scattering /* global *\/ comments through 48 source files.
 *
 * A name is part of the shared surface when either:
 *   - it is published onto the global object — `window.X = ...`, or the UMD
 *     shapes these files actually use, `root.X = ...` and
 *     `Object.assign(global, { a, b })` inside `(function (global) {...})(window)`
 *     — which is an explicit cross-file contract whether or not anyone reads it
 *     today, or
 *   - it is declared at the top level of one classic unit and referenced by a
 *     different one.
 *
 * Names declared and used within a single file stay out — they are not shared,
 * and declaring them would blind no-undef inside that file.
 */
import fs from 'node:fs';
import * as espree from 'espree';
import { scanPageScripts, inlineClassicBlocks } from './eslint-classic-scripts.mjs';

const OUTPUT = 'eslint.classic-globals.json';

function collectPatternNames(node, out) {
    if (!node) return;
    switch (node.type) {
        case 'Identifier':
            out.add(node.name);
            break;
        case 'ObjectPattern':
            for (const prop of node.properties) {
                collectPatternNames(prop.type === 'RestElement' ? prop.argument : prop.value, out);
            }
            break;
        case 'ArrayPattern':
            for (const el of node.elements) collectPatternNames(el, out);
            break;
        case 'AssignmentPattern':
            collectPatternNames(node.left, out);
            break;
        case 'RestElement':
            collectPatternNames(node.argument, out);
            break;
        default:
            break;
    }
}

function topLevelDeclarations(code, label, failures) {
    const names = new Set();
    let ast;
    try {
        ast = espree.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
    } catch (err) {
        failures.push(`${label}: ${err.message}`);
        return names;
    }
    for (const node of ast.body) {
        if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id) {
            names.add(node.id.name);
        } else if (node.type === 'VariableDeclaration') {
            for (const decl of node.declarations) collectPatternNames(decl.id, names);
        }
    }
    return names;
}

/**
 * Identifiers these files use to refer to the global object. `root` and `global`
 * are the IIFE parameter names the UMD wrappers in src/modules use; binding a
 * local of the same name would only over-declare a global, which is harmless.
 */
const GLOBAL_ALIASES = new Set(['window', 'globalThis', 'self', 'global', 'root']);

const isGlobalRef = (node) =>
    node && node.type === 'Identifier' && GLOBAL_ALIASES.has(node.name);

/** Walk every node, collecting names published onto the global object. */
function publishedGlobals(code, label, failures) {
    const names = new Set();
    let ast;
    try {
        ast = espree.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
    } catch {
        return names; // already reported by topLevelDeclarations
    }

    const visit = (node) => {
        if (!node || typeof node.type !== 'string') return;

        // window.foo = ... / root.foo = ...
        if (
            node.type === 'AssignmentExpression' &&
            node.left.type === 'MemberExpression' &&
            !node.left.computed &&
            isGlobalRef(node.left.object) &&
            node.left.property.type === 'Identifier'
        ) {
            names.add(node.left.property.name);
        }

        // Object.assign(global, { foo, bar })
        if (
            node.type === 'CallExpression' &&
            node.callee.type === 'MemberExpression' &&
            node.callee.object.type === 'Identifier' &&
            node.callee.object.name === 'Object' &&
            node.callee.property.type === 'Identifier' &&
            node.callee.property.name === 'assign' &&
            isGlobalRef(node.arguments[0])
        ) {
            for (const arg of node.arguments.slice(1)) {
                if (arg.type !== 'ObjectExpression') continue;
                for (const prop of arg.properties) {
                    if (prop.type !== 'Property' || prop.computed) continue;
                    if (prop.key.type === 'Identifier') names.add(prop.key.name);
                    else if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') {
                        names.add(prop.key.value);
                    }
                }
            }
        }

        for (const key of Object.keys(node)) {
            if (key === 'parent') continue;
            const child = node[key];
            if (Array.isArray(child)) child.forEach(visit);
            else if (child && typeof child.type === 'string') visit(child);
        }
    };
    visit(ast);
    return names;
}

/** Bare identifiers referenced in a unit — property accesses and string bodies excluded. */
function referencedIdentifiers(code) {
    const stripped = code
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1 ')
        .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
        .replace(/"(?:\\.|[^"\\\n])*"/g, '""');
    const names = new Set();
    for (const match of stripped.matchAll(/(^|[^.\w$])([A-Za-z_$][\w$]*)/g)) names.add(match[2]);
    return names;
}

function derive() {
    const { classic } = scanPageScripts();
    const units = [
        ...classic.map((file) => ({ label: file, code: fs.readFileSync(file, 'utf8') })),
        ...inlineClassicBlocks(),
    ];

    const failures = [];
    const declaredBy = new Map(); // name -> Set<unit label>
    const referencedBy = new Map(); // unit label -> Set<name>
    const windowAssigned = new Set();

    for (const unit of units) {
        for (const name of topLevelDeclarations(unit.code, unit.label, failures)) {
            if (!declaredBy.has(name)) declaredBy.set(name, new Set());
            declaredBy.get(name).add(unit.label);
        }
        referencedBy.set(unit.label, referencedIdentifiers(unit.code));
        for (const name of publishedGlobals(unit.code, unit.label, failures)) {
            windowAssigned.add(name);
        }
    }

    const shared = new Set(windowAssigned);
    for (const [name, owners] of declaredBy) {
        for (const [label, refs] of referencedBy) {
            if (owners.has(label)) continue;
            if (refs.has(name)) {
                shared.add(name);
                break;
            }
        }
    }

    return {
        failures,
        unitCount: units.length,
        payload: {
            _readme:
                'Generated by scripts/derive-classic-script-globals.mjs. Shared script-scope ' +
                'surface of the dashboard classic <script> files, declared as ESLint globals so ' +
                'cross-file references are not reported as no-undef. Do not edit by hand; run ' +
                '`npm run lint:globals` after adding or removing a cross-file global.',
            globals: [...shared].sort(),
        },
    };
}

const { failures, unitCount, payload } = derive();
for (const failure of failures) console.error(`parse failed — ${failure}`);

const serialized = `${JSON.stringify(payload, null, 4)}\n`;
const current = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, 'utf8') : null;

if (process.argv.includes('--write')) {
    fs.writeFileSync(OUTPUT, serialized);
    console.log(`${OUTPUT}: ${payload.globals.length} globals from ${unitCount} classic units`);
} else if (current !== serialized) {
    console.error(`${OUTPUT} is stale — run: npm run lint:globals`);
    process.exit(1);
} else {
    console.log(`${OUTPUT}: up to date (${payload.globals.length} globals)`);
}
