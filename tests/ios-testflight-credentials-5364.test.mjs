import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { generateIosFastfile } from '../src/fastfile-gen.js';

test('generated iOS TestFlight lane builds the canonical App Store Connect api key', () => {
  const projectRoot = mkdtempSync(join(process.cwd(), '.tmp-ios-testflight-'));
  try {
    const fastfile = readFileSync(generateIosFastfile(projectRoot), 'utf8');

    assert.match(fastfile, /api_key = app_store_connect_api_key\(/);
    assert.match(fastfile, /key_filepath: ENV\['ORBIT_ASC_KEY_PATH'\]/);
    assert.match(fastfile, /upload_to_testflight\(\s+api_key: api_key,/);
    assert.doesNotMatch(fastfile, /skip_build_archive/);
    assert.doesNotMatch(fastfile, /api_key:\s*\{\s*key_id:/);
    assert.match(fastfile, /lane :build_only do/);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});
