import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const loadingSource = readFileSync(join(root, 'electron', 'loading.html'), 'utf8');
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function extractStyleRule(selector) {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = loadingSource.match(new RegExp(`${escapedSelector}\\{([^}]+)\\}`));
  assert.ok(match, `expected ${selector} style rule`);
  return match[1];
}

describe('startup loading splash visibility', () => {
  it('keeps readable splash copy visible without waiting for JavaScript', () => {
    assert.match(
      loadingSource,
      /<div class="quote show" id="quote"><h1 class="quote-title">[^<]+<\/h1><p class="quote-detail">[^<]+<\/p><\/div>/,
      'quote should have visible fallback copy',
    );
    assert.match(
      loadingSource,
      /<div class="status show" id="splash-status"><span class="dot"><\/span><span id="statusText">[^<]+<\/span><\/div>/,
      'status should have visible fallback copy',
    );
  });

  it('keeps the complete artwork visible beside a bounded copy layout', () => {
    const stageRule = extractStyleRule('.stage');
    const columnRule = extractStyleRule('.col');
    const artRule = extractStyleRule('.art');
    const artImageRule = extractStyleRule('.art img');

    assert.match(stageRule, /max-width:/);
    assert.match(stageRule, /grid-template-columns:.*fr/);
    assert.doesNotMatch(columnRule, /grid-column:1/);
    assert.doesNotMatch(artRule, /grid-column:2/);
    assert.match(artImageRule, /object-fit:contain/);
    assert.doesNotMatch(artImageRule, /mask-image/);
    assert.doesNotMatch(loadingSource, /object-fit:cover/);
  });

  it('packages the startup art used by the loading splash', () => {
    assert.ok(packageJson.files.includes('assets/images/startup/'));
    assert.ok(packageJson.build.files.includes('assets/images/startup/**/*'));
  });
});
