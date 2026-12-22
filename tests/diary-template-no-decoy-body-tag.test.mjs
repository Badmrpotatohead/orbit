// The diary template must contain exactly ONE closing body tag.
//
// Agents append entries by finding the closing body tag and inserting before it. The
// template used to carry a second, unescaped one inside an instruction comment:
//
//   <!-- Each update is one <section class="entry"> inserted immediately before </body>. -->
//   </body>
//
// That decoy appears BEFORE the real tag, so an append lands inside the comment. The
// comment then runs from its opening to the real closing tag, sealing every entry
// inside it. The file grows normally and the diary renders empty — the failure is
// completely silent.
//
// Observed on lanternwake-build-001 (2026-07-26): five entries, 12,527 bytes on disk,
// zero rendered. The served document contained the entries; the browser treated lines
// 98-195 as one comment.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const TEMPLATE = readFileSync(
  fileURLToPath(new URL('../src/assets/diary-run-template.html', import.meta.url)),
  'utf8',
);

// Built at runtime so this test file cannot itself become a decoy for a naive scanner.
const CLOSE_BODY = `</${'body'}>`;
const OPEN_COMMENT = `<!${'--'}`;
const CLOSE_COMMENT = `${'--'}>`;

describe('diary template — append target is unambiguous', () => {
  test('there is exactly one closing body tag', () => {
    const count = TEMPLATE.split(CLOSE_BODY).length - 1;
    assert.equal(count, 1, `expected 1 closing body tag, found ${count} — an agent appending before the tag could hit the wrong one`);
  });

  test('the sole closing body tag is not inside a comment', () => {
    const idx = TEMPLATE.indexOf(CLOSE_BODY);
    assert.ok(idx > 0);
    const before = TEMPLATE.slice(0, idx);
    const lastOpen = before.lastIndexOf(OPEN_COMMENT);
    const lastClose = before.lastIndexOf(CLOSE_COMMENT);
    assert.ok(lastClose > lastOpen, 'the append target sits inside an open comment');
  });

  test('every comment in the template is closed', () => {
    const opens = TEMPLATE.split(OPEN_COMMENT).length - 1;
    const closes = TEMPLATE.split(CLOSE_COMMENT).length - 1;
    assert.equal(opens, closes, `unbalanced comments: ${opens} opened, ${closes} closed`);
  });

  test('no comment spans a line break into an append region', () => {
    // A comment that opens and does not close on the same line is how the runaway
    // started. The instruction comment is allowed to wrap, so assert instead that no
    // OPEN comment is still pending when the closing body tag is reached.
    const uptoBody = TEMPLATE.slice(0, TEMPLATE.indexOf(CLOSE_BODY));
    let depth = 0;
    for (let i = 0; i < uptoBody.length; i += 1) {
      if (uptoBody.startsWith(OPEN_COMMENT, i)) { depth += 1; i += OPEN_COMMENT.length - 1; }
      else if (uptoBody.startsWith(CLOSE_COMMENT, i)) { depth -= 1; i += CLOSE_COMMENT.length - 1; }
    }
    assert.equal(depth, 0, 'a comment is still open where entries get appended');
  });

  test('the template still explains the append contract', () => {
    // Guard against "fixing" this by deleting the instructions the agent relies on.
    assert.match(TEMPLATE, /APPEND-ONLY CONTRACT/);
    assert.match(TEMPLATE, /never edit or delete/i);
    assert.match(TEMPLATE, /&lt;\/body&gt;/, 'the tag should be referenced in escaped form, not removed');
  });
});
