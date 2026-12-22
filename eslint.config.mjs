/**
 * ESLint flat config — scope-correctness safety net for src/ and electron/.
 *
 * Deliberately narrow. This is not a style config: it carries the five rules
 * that catch the class of block-scope bug that reached production three times
 * in one week (_isoOwnership, isProcessAlive, sibling-scope config) — a name
 * declared in one block and read from another, a shadowed outer binding, a
 * `var` used outside the block it was declared in.
 *
 * Run it with `npm run lint`, which is report-only and never fails the build.
 * lint-baseline.json records the counts we started from; the pre-commit scope
 * guard enforces the blocking-rule delta against scope-guard-baseline.json.
 *
 * The one non-obvious bit is source type. package.json declares
 * "type": "module", so plain .js under src/ is ESM — except for the ~48 files
 * dashboard.html and the other Electron pages load with a bare <script src>.
 * Those are classic scripts sharing one script scope; scripts/eslint-classic-scripts.mjs
 * identifies them by reading the pages, and eslint.classic-globals.json declares
 * the names they share, so no source file needs a /* global *\/ comment.
 */
import fs from 'node:fs';
import globals from 'globals';
import { scanPageScripts } from './scripts/eslint-classic-scripts.mjs';

const { classic: classicScripts, browserModule: browserModules } = scanPageScripts();

const SERVICE_WORKER = 'src/public/sw.js';

/**
 * Files that run in a browser, not in Node. Flat config MERGES languageOptions.globals
 * across every block a file matches, so these have to be excluded from the Node
 * blocks rather than merely overridden — otherwise `process` and `require` would be
 * declared in renderer code and no-undef would stop catching them there.
 */
const rendererFiles = [...classicScripts, ...browserModules, SERVICE_WORKER];

const classicSharedGlobals = Object.fromEntries(
    JSON.parse(fs.readFileSync(new URL('./eslint.classic-globals.json', import.meta.url), 'utf8'))
        .globals.map((name) => [name, 'writable']),
);

/** Scope-correctness rules applied to every block below. */
const scopeRules = {
    'no-shadow': 'error',
    'no-redeclare': 'error',
    'no-undef': 'error',
    'no-use-before-define': ['error', { functions: false, classes: false, variables: true }],
    'block-scoped-var': 'error',
};

const nodeGlobals = {
    ...globals.node,
    ...globals.nodeBuiltin,
};

/**
 * Libraries the pages load from /vendor or a CDN, i.e. from outside src/, so
 * ESLint never sees where they come from. Kept in sync by hand with the
 * <script src="https://…"> and <script src="/vendor/…"> tags in src/*.html.
 */
const vendorGlobals = {
    marked: 'readonly', // cdn.jsdelivr.net/npm/marked@9
    mermaid: 'readonly', // cdnjs mermaid@10.9.0
    Diff2Html: 'readonly', // /vendor/diff2html.min.js (diff2html@3.4.48)
    hljs: 'readonly', // /vendor/highlight.min.js
    Terminal: 'readonly', // /vendor/xterm.js
    FitAddon: 'readonly', // /vendor/xterm-addon-fit.js
    WebglAddon: 'readonly', // /vendor/xterm-addon-webgl.js
};

/** Renderer pages run in Electron with nodeIntegration off — browser only. */
const rendererGlobals = {
    ...globals.browser,
    ...vendorGlobals,
    // Electron injects these into renderer pages via preload / <webview>.
    electronAPI: 'readonly',
    orbitAPI: 'readonly',
};

export default [
    {
        // Only four rules are enabled, but the tree is full of eslint-disable
        // comments for rules from other tooling. Flagging them as unused would
        // bury the findings we actually care about.
        linterOptions: { reportUnusedDisableDirectives: 'off' },
    },

    {
        // Everything outside src/ and electron/ is out of scope for this config.
        // Anything generated or vendored inside them is excluded here.
        ignores: [
            '**/node_modules/**',
            'src/dashboard.generated.css',
            'src/**/*.min.js',
            'src/glossary/data/**',
            'src/public/vendor/**',
        ],
    },

    // ---- Node/Electron-main ESM: the default for src/ and electron/ ----------
    {
        files: ['src/**/*.js', 'src/**/*.mjs', 'electron/**/*.js', 'electron/**/*.mjs'],
        ignores: rendererFiles,
        languageOptions: {
            ecmaVersion: 'latest',
            sourceType: 'module',
            globals: nodeGlobals,
        },
        rules: scopeRules,
    },

    // ---- CommonJS ------------------------------------------------------------
    {
        files: ['src/**/*.cjs', 'electron/**/*.cjs'],
        ignores: rendererFiles,
        languageOptions: {
            ecmaVersion: 'latest',
            sourceType: 'commonjs',
            globals: nodeGlobals,
        },
        rules: scopeRules,
    },

    // ---- Browser ES modules loaded by a page with <script type="module"> -----
    ...(browserModules.length
        ? [
              {
                  files: browserModules,
                  languageOptions: {
                      ecmaVersion: 'latest',
                      sourceType: 'module',
                      globals: rendererGlobals,
                  },
                  rules: scopeRules,
              },
          ]
        : []),

    // ---- Classic <script src> files: one shared script scope ----------------
    // pipeline-action-policy.cjs is in here too — a dual UMD file the page loads
    // as a classic script, so it is parsed as a script rather than as CommonJS.
    ...(classicScripts.length
        ? [
              {
                  files: classicScripts,
                  languageOptions: {
                      ecmaVersion: 'latest',
                      sourceType: 'script',
                      globals: {
                          ...rendererGlobals,
                          // UMD tail: `typeof module !== 'undefined' && module.exports = ...`
                          module: 'writable',
                          require: 'readonly',
                          ...classicSharedGlobals,
                      },
                  },
                  rules: {
                      ...scopeRules,
                      // no-redeclare defaults to builtinGlobals:true, which would
                      // report every shared name above at its own declaration site —
                      // in a shared script scope the declaration IS the global.
                      // Duplicate declarations within a file are still caught.
                      'no-redeclare': ['error', { builtinGlobals: false }],
                  },
              },
          ]
        : []),

    // ---- Preload bridges: Node and browser in the same file -----------------
    {
        files: ['electron/*preload*.cjs', 'electron/*preload*.js'],
        languageOptions: {
            globals: { ...nodeGlobals, ...globals.browser },
        },
    },

    // ---- Service worker ------------------------------------------------------
    {
        files: [SERVICE_WORKER],
        languageOptions: {
            ecmaVersion: 'latest',
            sourceType: 'script',
            globals: globals.serviceworker,
        },
        rules: scopeRules,
    },

    // ---- Tests ---------------------------------------------------------------
    // Browser globals as well as Node: several suites drive the dashboard
    // modules under jsdom, which installs document/window on the global.
    {
        files: [
            'src/**/*.test.js',
            'src/**/*.test.mjs',
            'src/**/*.smoke.test.js',
            'electron/**/*.test.js',
        ],
        languageOptions: {
            globals: { ...nodeGlobals, ...globals.browser, ...globals.mocha },
        },
    },
];
