import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import postcss from 'postcss';

const dashboardPath = new URL('../src/dashboard.html', import.meta.url);
const dashboardCssPath = new URL('../src/dashboard.css', import.meta.url);
const tokenPath = new URL('../src/theme-tokens.css', import.meta.url);
const tailwindPath = new URL('../tailwind.config.js', import.meta.url);

const dashboard = fs.readFileSync(dashboardPath, 'utf8');
const dashboardCss = fs.readFileSync(dashboardCssPath, 'utf8');
const tokens = fs.readFileSync(tokenPath, 'utf8');
const tailwind = fs.readFileSync(tailwindPath, 'utf8');
const bootstrapScript = [...dashboard.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((match) => match[1])
  .find((script) => script.includes("const storageKey = 'orbit-theme'"));

function declarationsFor(css, selector) {
  const root = postcss.parse(css, { from: undefined });
  const values = new Map();
  root.walkRules(selector, (rule) => {
    rule.walkDecls(/^--/, (decl) => values.set(decl.prop, decl.value));
  });
  return values;
}

test('theme bootstrap runs before styles and defaults invalid or missing storage to light', () => {
  const bootstrap = dashboard.indexOf("const storageKey = 'orbit-theme'");
  const firstStylesheet = dashboard.indexOf('rel="stylesheet"');
  assert.ok(bootstrap > 0);
  assert.ok(bootstrap < firstStylesheet);
  assert.match(dashboard, /validPreferences\.has\(stored\) \? stored : 'light'/);
  assert.match(dashboard, /if \(systemMedia && systemMedia\.matches\) return 'dark'/);
  assert.match(dashboard, /root\.classList\.remove\('light', 'dark'\)/);
  assert.match(dashboard, /meta\.setAttribute\('content', themeColor\[resolved\]\)/);
});

function runBootstrap(stored, systemDark = false) {
  const classes = new Set(['light']);
  const meta = { content: '', setAttribute(_name, value) { this.content = value; } };
  let mediaQueries = 0;
  const context = {
    document: {
      documentElement: {
        classList: {
          remove(...names) { names.forEach((name) => classes.delete(name)); },
          add(name) { classes.add(name); },
        },
        dataset: {},
      },
      querySelector() { return meta; },
    },
    localStorage: {
      getItem() { return stored; },
      setItem(_key, value) { stored = value; },
    },
    matchMedia() {
      mediaQueries += 1;
      return { matches: systemDark, addEventListener() {} };
    },
    Set,
  };
  context.window = context;
  vm.runInNewContext(bootstrapScript, context);
  return { classes, meta, mediaQueries, api: context.__orbitTheme };
}

test('theme resolution is light by default and consults the OS only for system', () => {
  for (const stored of [null, '', 'unexpected']) {
    const result = runBootstrap(stored, true);
    assert.deepEqual([...result.classes], ['light']);
    assert.equal(result.meta.content, '#FBF9F4');
    assert.equal(result.mediaQueries, 0);
  }
  const dark = runBootstrap('dark', false);
  assert.deepEqual([...dark.classes], ['dark']);
  assert.equal(dark.meta.content, '#1B1C19');
  assert.equal(dark.mediaQueries, 0);
  const system = runBootstrap('system', true);
  assert.deepEqual([...system.classes], ['dark']);
  assert.equal(system.mediaQueries, 1);
});

test('settings exposes exactly the three persisted theme preferences', () => {
  assert.match(dashboard, /\['light', 'Light'\]/);
  assert.match(dashboard, /\['dark', 'Dark'\]/);
  assert.match(dashboard, /\['system', 'Use device setting'\]/);
  assert.match(dashboard, /localStorage\.setItem\('orbit-theme', safePreference\)/);
  assert.match(dashboard, /function settingsSetThemePreference\(preference\)/);
});

test('Material and parchment semantic palettes have complete dark counterparts', () => {
  const light = declarationsFor(tokens, ':root');
  const dark = declarationsFor(tokens, ':root.dark');
  const themed = [...light.keys()].filter((name) => /^(?:--theme-md-|--parchment-|--semantic-)/.test(name));
  assert.ok(themed.length > 100, `expected a broad semantic palette, found ${themed.length}`);
  for (const name of themed) assert.ok(dark.has(name), `missing dark counterpart for ${name}`);
  assert.notEqual(light.get('--parchment-background'), dark.get('--parchment-background'));
  assert.notEqual(light.get('--theme-md-surface'), dark.get('--theme-md-surface'));
  const lightMdValues = new Set([...light].filter(([name]) => name.startsWith('--theme-md-')).map(([, value]) => value));
  for (const [name, value] of dark) {
    if (name.startsWith('--theme-md-')) assert.ok(lightMdValues.has(value), `${name} is not anchored to the shipped Material family`);
  }
  const darkMdHex = new Set([...dark]
    .filter(([name]) => name.startsWith('--theme-md-'))
    .map(([, value]) => '#' + value.split(',').map((channel) => Number(channel.trim()).toString(16).padStart(2, '0')).join('')));
  for (const [name, value] of dark) {
    if (name.startsWith('--parchment-') && /^#[0-9a-f]{6}$/i.test(value)) {
      assert.ok(darkMdHex.has(value.toLowerCase()), `${name} is not derived from the Material dark family`);
    }
  }
});

test('Tailwind preserves every color name and routes it through its md channel', () => {
  const entries = [...tailwind.matchAll(/"([a-z][a-z-]+)"\s*:\s*"rgba\(var\(--md-([a-z][a-z-]+)\), <alpha-value>\)"/g)];
  assert.equal(entries.length, 46);
  for (const [, colorName, variableName] of entries) assert.equal(variableName, colorName);
  assert.doesNotMatch(tailwind, /"[a-z][a-z-]+"\s*:\s*"#[0-9a-f]{6}"/i);
});

test('legacy theme namespaces alias the semantic source outside the preserved CLI palette', () => {
  const parseableCss = dashboardCss.replace(/(^|[;{]\s*)min-h-0\s*;/gm, '$1/* legacy invalid utility token */');
  const sources = [postcss.parse(parseableCss, { from: undefined })];
  for (const match of dashboard.matchAll(/<style(?:\s[^>]*)?>([\s\S]*?)<\/style>/gi)) {
    sources.push(postcss.parse(match[1], { from: undefined }));
  }
  const cliProperties = new Set([
    '--text', '--text-muted', '--text-secondary', '--surface', '--bg-secondary', '--border-subtle',
    '--error', '--danger', '--success', '--accent', '--agent-tone-text', '--agent-tone-muted',
    '--agent-tone-command', '--agent-tone-success', '--agent-tone-failure', '--agent-tone-tool',
    '--agent-tone-patch', '--agent-tone-reasoning', '--agent-tone-search', '--agent-tone-todo',
    '--agent-tone-meta', '--agent-tone-warning', '--agent-tone-error',
  ]);
  const failures = [];
  for (const source of sources) {
    source.walkDecls(/^--/, (decl) => {
      const value = decl.value.trim();
      const colorBearing = decl.prop === '--orbit-logo-green'
        || /#(?:[0-9a-f]{3,8})\b|\brgba?\(|\bhsla?\(|\btransparent\b|\bwhite\b|\bblack\b/i.test(value);
      const selector = decl.parent?.selector || '';
      const preservedCli = cliProperties.has(decl.prop) && (selector === ':root' || selector === '.dark');
      if (colorBearing && !preservedCli && !/^var\(/.test(value)) failures.push(`${selector} ${decl.prop}: ${value}`);
    });
  }
  assert.deepEqual(failures, []);
});

test('every centralized namespace alias resolves and no property aliases itself', () => {
  const tokenNames = declarationsFor(tokens, ':root');
  const sources = [dashboardCss, ...[...dashboard.matchAll(/<style(?:\s[^>]*)?>([\s\S]*?)<\/style>/gi)].map((match) => match[1])];
  const failures = [];
  for (const css of sources) {
    const parseableCss = css.replace(/(^|[;{]\s*)min-h-0\s*;/gm, '$1/* legacy invalid utility token */');
    const root = postcss.parse(parseableCss, { from: undefined });
    root.walkDecls(/^--/, (decl) => {
      const target = decl.value.trim().match(/^var\((--[\w-]+)\)(?:\s*!important)?$/)?.[1];
      if (!target) return;
      if (target === decl.prop) failures.push(`${decl.prop} aliases itself`);
      if (/^--(?:theme-|parchment-|semantic-)/.test(target) && !tokenNames.has(target)) {
        failures.push(`${decl.prop} references missing ${target}`);
      }
    });
  }
  assert.deepEqual(failures, []);
});
