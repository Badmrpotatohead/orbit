import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const dashboard = fs.readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('PixelLab ledger display uses the API summary field names', () => {
  assert.match(dashboard, /dtPixelLabLedgerNumber\(data\.estimated_remaining_balance_usd,/);
  assert.match(dashboard, /dtPixelLabLedgerNumber\(data\.total_funded_to_date_usd,/);
  assert.match(dashboard, /dtPixelLabLedgerNumber\(data\.total_spent_to_date_usd,/);
  assert.match(dashboard, /const baselineDate = data\.baseline\?\.created_at;/);
  assert.match(dashboard, /const alert = String\(data\.alert\?\.level \|\| 'healthy'\)/);
  assert.match(dashboard, /dtPixelLabLedgerNumber\(event\.amount_usd,/);
  assert.match(dashboard, /_dtPixelLabLedgerData = data\.ledger \|\| data;/);
});
