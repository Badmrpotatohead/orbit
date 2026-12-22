import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import express from 'express';
import { JSDOM } from 'jsdom';
import { scanPageScripts } from '../scripts/eslint-classic-scripts.mjs';
import { mountIconAssetRoutes } from '../src/server.js';

const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const dashboard = source('../src/dashboard.html');

test('the dashboard favicon is served from the Orbit icon assets', async (t) => {
  const app = express();
  mountIconAssetRoutes(app);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/favicon.ico`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^image\//);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.readUInt32LE(), 0x00010000);
  assert.match(dashboard, /<link rel="icon" href="\/favicon\.ico">/);
});

test('Coordinator requests the local Mermaid bundle only when it has a diagram', async (t) => {
  const dom = new JSDOM('<main id="coord-gate1-mermaid"></main>', {
    runScripts: 'outside-only',
    url: 'http://127.0.0.1/',
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const coordinator = source('../src/modules/coordinator.js');
  const start = coordinator.indexOf('async function _coordGate1RenderMermaid(');
  window.eval(coordinator.slice(start, coordinator.indexOf('\n}', start) + 2));
  window.COORD_CK = {};
  window._coordBuildMermaidDef = ({ definition }) => definition;
  const loads = [];
  window.loadDashboardScript = async (url) => {
    loads.push(url);
    window.mermaid = {
      initialize(options) { assert.equal(options.startOnLoad, false); },
      async render(_id, definition) {
        assert.equal(definition, 'graph TD; A-->B');
        return { svg: '<svg></svg>' };
      },
    };
  };

  assert.doesNotMatch(dashboard, /<script[^>]+src="[^"]*mermaid|cdnjs[^"']*mermaid/i);
  await window._coordGate1RenderMermaid({});
  assert.deepEqual(loads, []);
  await window._coordGate1RenderMermaid({ definition: 'graph TD; A-->B' });
  await window._coordGate1RenderMermaid({ definition: 'graph TD; A-->B' });
  assert.deepEqual(loads, ['/vendor/mermaid.min.js']);
  assert.ok(window.document.querySelector('main svg'));
  assert.match(source('../src/server.js'), /app\.get\('\/vendor\/mermaid\.min\.js'/);
  assert.ok(source('../vendor/mermaid.min.js').length > 0);
  assert.match(source('../vendor/mermaid.LICENSE'), /MIT License/);
});

test('mode modules are requested on entry and the background Security bridge stays active', () => {
  assert.doesNotMatch(dashboard, /<script[^>]+src="[^"]*(?:benchmark-mode|benchmark-score|security-mode)\.js"/);
  assert.match(dashboard, /function enterBenchmarkMode\(\)[\s\S]*?import\('\/modules\/benchmark-score\.js'\)[\s\S]*?loadDashboardScript\('\/modules\/benchmark-mode\.js'\)/);
  assert.match(dashboard, /function enterSecurityMode\(\)[\s\S]*?import\('\/modules\/security-mode\.js'\)/);
  assert.match(dashboard, /<script type="module" src="modules\/security-notifications\.js">/);
  assert.doesNotMatch(dashboard, /id="conn-local-label"|['"`]\/queue\/orbit\?omitContent=true/);
  const { classic, browserModule } = scanPageScripts();
  assert.ok(classic.includes('src/modules/benchmark-mode.js'));
  assert.ok(browserModule.includes('src/modules/benchmark-score.js'));
  assert.ok(browserModule.includes('src/modules/security-mode.js'));
});
