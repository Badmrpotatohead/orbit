import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from '../src/managed-child-process.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function scan(t, js, html = '', extra = {}) {
  const scratch = join(REPO, '.orbit', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'dangling-8263-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries({ 'app.js': js, 'index.html': html, ...extra })) {
    const path = join(root, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  const child = spawnSync(process.execPath, [join(REPO, 'scripts/qa/universal/qa-dangling-handlers.mjs')], {
    cwd: root, encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.ifError(child.error);
  const result = JSON.parse(child.stdout);
  assert.equal(child.status, result.pass ? 0 : 1, child.stderr);
  return { ...result, stderr: child.stderr };
}
function ids(result) { return result.notes.missingIds.map(item => item.id); }
function handlers(result) { return result.notes.missingHandlers.map(item => item.name); }

test('inert quoted lookups and comments versus executable template expressions and inline scripts', t => {
  const result = scan(t, `
    const prose = "document.getElementById('quoted')";
    const proseTemplate = \`document.querySelector('#templateProse')\`;
    // document.getElementById('comment')
    const expression = \`value: \${document.getElementById('expression').value}\`;
    document.getElementById('executable').textContent = 'x';
  `, `<p>document.getElementById('htmlProse')</p>
    <!-- <script>document.getElementById('commentedScript').value</script> -->
    <script>document.querySelector('#inline').textContent = 'x';</script>
    <button onclick="document.getElementById(&quot;eventLookup&quot;).remove()"></button>`);
  assert.deepEqual(ids(result), ['eventLookup', 'executable', 'expression', 'inline']);
  assert.equal(result.pass, false);
});

test('comment-only ID and handler definitions cannot mask actual missing definitions', t => {
  const result = scan(t, `
    // function commentHandler() {} document.createElement('div').id = 'commentId';
    const prose = "function quotedHandler() {}";
    function realHandler() {}
    const arrowHandler = () => {};
    window.stringHandler = 'function pretend() {}';
    window.aliasHandler = realHandler;
    document.getElementById('commentId').value;
    document.getElementById('realId').value;
  `, `<!-- <div id="commentId"></div><button onclick="commentedCall()"></button> -->
    <div id="realId"></div>
    <button onclick="commentHandler(); quotedHandler(); realHandler(); arrowHandler(); stringHandler(); aliasHandler()"></button>`);
  assert.deepEqual(ids(result), ['commentId']);
  assert.deepEqual(handlers(result), ['commentHandler', 'quotedHandler', 'stringHandler']);
});

test('generated markup retains static IDs but unrelated attribute prose and dynamic IDs do not define them', t => {
  const result = scan(t, `
    let html = '<div id="generated"></div>';
    html += \`<section id="staticPart"><span id="\${dynamicId}"></span></section>\`;
    html += '<section class="' + dynamicClass + '" id="concatenated"><span id="' + dynamicId + '"></span></section>';
    const prose = 'the id="unrelated" used to exist';
    const element = document.createElement('div');
    element.id = 'constructed';
    element.setAttribute('id', 'attribute');
    const report = {};
    report.id = 'reportOnly';
    report.setAttribute('id', 'notAnElement');
    // html += '<div id="commentMarkup"></div>';
    document.getElementById('generated').value;
    document.getElementById('staticPart').value;
    document.getElementById('concatenated').value;
    document.getElementById('unrelated').value;
    document.getElementById('dynamicId').value;
    document.getElementById('commentMarkup').value;
    document.getElementById('constructed').value;
    document.getElementById('attribute').value;
    document.getElementById('reportOnly').value;
    document.getElementById('notAnElement').value;
  `);
  assert.deepEqual(ids(result), ['commentMarkup', 'dynamicId', 'notAnElement', 'reportOnly', 'unrelated']);
});

test('all uses must be guarded; nearby, inverted, later and unrelated guards prove nothing', t => {
  const result = scan(t, `
    const optional = document.getElementById('optional');
    if (optional) optional.textContent = 'x';
    optional?.remove();
    function early() {
      const el = document.querySelector('#early');
      if (!el) return;
      el.remove();
    }
    const mixed = document.getElementById('mixed');
    if (mixed) mixed.remove();
    mixed.textContent = 'unguarded';
    const other = document.getElementById('other');
    if (optional) other.remove();
    const backwards = document.getElementById('backwards');
    if (backwards.value && backwards) console.log('bad order');
    const late = document.getElementById('late');
    late.value;
    if (!late) throw new Error();
    const shadowed = document.getElementById('shadowed');
    if (shadowed) { const shadowed = null; shadowed.remove(); }
    let changed = document.getElementById('changed');
    if (changed) { changed = null; changed.remove(); }
    const deferred = document.getElementById('deferred');
    if (deferred) setTimeout(() => deferred.remove(), 1);
    document.getElementById('direct')?.remove();
    const nullChecked = document.getElementById('nullChecked');
    if (nullChecked !== null) nullChecked.remove();
    const shortCircuit = document.getElementById('shortCircuit');
    shortCircuit && shortCircuit.remove();
    const conditional = document.getElementById('conditional');
    conditional ? conditional.remove() : null;
    function legacyOptional() {
      var section = document.getElementById('legacySection');
      if (!section) return;
      section.style.display = 'block';
      var badge = document.getElementById('legacyBadge');
      if (badge) badge.textContent = '1';
      var list = document.getElementById('legacyList');
      if (section) list.innerHTML = 'unguarded';
    }
    function otherScope() { var section = null; return section; }
  `);
  assert.deepEqual(ids(result), ['backwards', 'changed', 'deferred', 'late', 'legacyList', 'mixed', 'other', 'shadowed']);
});

test('static helper arguments define generated IDs; unresolved values, arbitrary calls and rebound helpers do not', t => {
  const result = scan(t, `
    function button(id) { return \`<button id="\${id}"></button>\`; }
    button('staticHelper');
    button(dynamicId);
    function concatenatedButton(id) { return '<button id="' + id + '"></button>'; }
    concatenatedButton('staticConcatHelper');
    unrelated('unrelatedCall');
    function replaced(id) { return \`<div id="\${id}"></div>\`; }
    replaced = anotherFunction;
    replaced('rebound');
    document.getElementById('staticHelper').value;
    document.getElementById('staticConcatHelper').value;
    document.getElementById('dynamicHelper').value;
    document.getElementById('unrelatedCall').value;
    document.getElementById('rebound').value;
  `);
  assert.deepEqual(ids(result), ['dynamicHelper', 'rebound', 'unrelatedCall']);
});

test('missing inline handlers still fail while script and module definitions resolve', t => {
  const result = scan(t, `export function moduleHandler() {}\nwindow.globalHandler = () => {};`, `
    <button onclick="missingHandler(); inlineHandler(); moduleHandler(); globalHandler(); const text = \`\${templateHandler()}\`;"></button>
    <script>function inlineHandler() {}</script>`);
  assert.deepEqual(handlers(result), ['missingHandler', 'templateHandler']);
  assert.equal(result.pass, false);
});

test('malformed executable source remains an explicit failing scan', t => {
  const result = scan(t, 'function broken( {');
  assert.equal(result.pass, false);
  assert.match(result.stderr, /app.js:/);
});

test('stress regression mixes historical text, generated markup, optional elements and seeded defects', t => {
  const js = Array.from({ length: 48 }, (_, i) => `
    const history${i} = "document.getElementById('historical${i}')";
    const markup${i} = '<div id="generated${i}"></div>';
    document.getElementById('generated${i}').remove();
    const optional${i} = document.getElementById('optional${i}');
    if (optional${i}) optional${i}.remove();
    const mixed${i} = document.getElementById('mixed${i}');
    if (mixed${i}) mixed${i}.remove();
    mixed${i}.textContent = 'seeded defect';
  `).join('\n');
  const result = scan(t, js, '<button onclick="seededMissing()"></button>', {
    '.worktrees/old/app.js': 'function seededMissing() {}',
    '.orbit/artifacts/old/index.html': '<div id="mixed0"></div>',
  });
  assert.deepEqual(ids(result), Array.from({ length: 48 }, (_, i) => `mixed${i}`).sort((a, b) => a.localeCompare(b)));
  assert.deepEqual(handlers(result), ['seededMissing']);
  assert.equal(result.failed.length, 49);
  assert.equal(result.pass, false);
});
