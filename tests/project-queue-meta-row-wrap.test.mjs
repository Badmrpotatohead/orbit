// A project queue card's meta row (time, number, effort picker, Agent review
// note) sits in a narrow floating project window. Without wrapping, the review
// note was the only shrinkable item and collapsed to a column a few characters
// wide; the timestamp wrapped onto four lines beside it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'src', 'dashboard.html'), 'utf8');
const css = readFileSync(join(root, 'src', 'dashboard.generated.css'), 'utf8');

test('the project queue meta row wraps instead of squeezing the review note', () => {
  const match = html.match(/<div class="([^"]*)" data-pd-queue-meta-row>\s*\$\{ts \? `<span class="([^"]*)">/);
  assert.ok(match, 'meta row marker not found');
  const rowClasses = match[1].split(/\s+/);
  assert.ok(rowClasses.includes('flex-wrap'), 'meta row must wrap');
  assert.ok(match[2].split(/\s+/).includes('whitespace-nowrap'), 'timestamp must stay on one line');
  for (const cls of ['flex-wrap', 'gap-x-3', 'gap-y-1', 'whitespace-nowrap']) {
    assert.ok(css.includes(`.${cls}{`), `${cls} must exist in the generated stylesheet`);
  }
});
