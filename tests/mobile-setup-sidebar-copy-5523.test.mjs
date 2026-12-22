import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dashboard = readFileSync(resolve(root, 'src/dashboard.html'), 'utf8');
const captures = readFileSync(resolve(root, 'src/routes/captures.js'), 'utf8');
const settings = readFileSync(resolve(root, 'src/modules/settings.js'), 'utf8');

test('mobile setup endpoint exposes identifier and plaintext fields to Settings', () => {
  assert.match(captures, /const uploadToken = mobileToken \? mobileToken\.prefix : '';/);
  assert.match(captures, /const mobileTokenPlaintext = mobileToken && typeof cfg\.mobileTokenPlaintext === 'string'\s*\? cfg\.mobileTokenPlaintext\s*:\s*'';/);
  assert.match(captures, /uploadToken,\s*mobileTokenPlaintext,/);
  assert.match(settings, /const uploadToken = data\.uploadToken \|\| '';/);
  assert.match(settings, /const token = _mobileSetupNormalizeData\(_mobileSetupData\)\.mobileTokenPlaintext \|\| '';/);
});

test('sidebar copy prefers the full token and fails closed without it', () => {
  const helper = dashboard.match(/function _msxTokenForCopy\(fullToken, data\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(helper, 'sidebar token selector should exist');
  assert.match(dashboard, /_msxCopyBtn\(\(\) => _msxTokenForCopy\(_msxFullToken, d\)\)/);
  assert.match(dashboard, /const display = _msxFullToken \? _msxMaskToken\(_msxFullToken\) : _msxMaskToken\(d\.uploadToken\);/);
  assert.doesNotMatch(helper, /uploadToken/);

  const toastCalls = [];
  const context = vm.createContext({ showToast: (...args) => toastCalls.push(args) });
  vm.runInContext(`${helper}; globalThis.selectToken = _msxTokenForCopy;`, context);

  assert.equal(context.selectToken('tok_generated', {
    uploadToken: 'tok_short_id',
    mobileTokenPlaintext: 'tok_from_endpoint',
  }), 'tok_generated');
  assert.equal(context.selectToken('', {
    uploadToken: 'tok_short_id',
    mobileTokenPlaintext: 'tok_from_endpoint',
  }), 'tok_from_endpoint');
  assert.equal(context.selectToken('', { uploadToken: 'tok_short_id' }), '');
  assert.deepEqual(toastCalls, [['Mobile token unavailable', 'error']]);
});
