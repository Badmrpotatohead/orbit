import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const settingsSource = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function sourceFunction(name) {
  const start = settingsSource.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const next = settingsSource.indexOf('\nfunction ', start + 10);
  return settingsSource.slice(start, next < 0 ? settingsSource.length : next);
}

test('optimization proxy controls render only in Developer Settings with a basic state indicator', () => {
  const developerStart = settingsSource.indexOf('function renderDeveloperSettings()');
  const developerEnd = settingsSource.indexOf('\nfunction developerSettingsInit()', developerStart);
  const developerRenderer = settingsSource.slice(developerStart, developerEnd);
  assert.match(developerRenderer, /\$\{_optimizationProxySettingsSection\(\)\}/);
  assert.doesNotMatch(dashboardSource, /\$\{_optimizationProxySettingsSection\(\)\}/);
  assert.match(settingsSource, /id="developer-optimization-proxy"/);
  assert.match(settingsSource, /Optimization proxy \$\{enabled \? 'enabled' : 'disabled'\}/);
  assert.match(settingsSource, /id="settings-optimization-proxy-\$\{field\}"/);
  assert.match(settingsSource, /urlInput\('anthropicBaseUrl'/);
  assert.match(settingsSource, /urlInput\('openaiBaseUrl'/);
});

test('client validation accepts only explicit loopback HTTP(S) URLs', () => {
  const context = { URL, result: null };
  vm.createContext(context);
  vm.runInContext(`${sourceFunction('_optimizationProxyClientValidationError')}; result = _optimizationProxyClientValidationError;`, context);
  const validate = context.result;
  assert.equal(validate('http://127.0.0.1:4000'), '');
  assert.equal(validate('http://localhost:4001/v1'), '');
  assert.equal(validate('https://[::1]:4002'), '');
  assert.match(validate('https://proxy.example.com'), /Only loopback hosts/);
  assert.match(validate('ftp://localhost:4000'), /http/);
  assert.match(validate('http://user:pass@localhost:4000'), /credentials/);
  assert.match(validate('not a url'), /valid loopback URL/);
});

test('UI saves through the existing settings endpoint and leaves resolver logic untouched', () => {
  assert.match(sourceFunction('optimizationProxySave'), /fetch\('\/api\/settings'/);
  assert.match(sourceFunction('optimizationProxySave'), /JSON\.stringify\(\{ optimizationProxy: candidate \}\)/);
  assert.match(sourceFunction('optimizationProxySetUrl'), /_optimizationProxyClientValidationError/);
});
