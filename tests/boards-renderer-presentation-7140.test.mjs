import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BoardStore } from '../src/boards/store.js';

const author = {
  role: 'author',
  identity: { kind: 'author', id: 'board-presentation-author', label: 'Board author' },
};

test('renderer owns cards while retaining item content, narrative, state, and evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-board-presentation-'));
  try {
    const store = new BoardStore({ boardsDir: join(root, 'boards') });
    const created = await store.create({
      title: 'Presentation',
      html: '<h1>Narrative before</h1><article class="author-card" style="color: red" data-board-item="open-item"><h2>Open title</h2><p>Open body</p></article><h2>Narrative between</h2><article data-board-item="active-item"><h2>Active title</h2><p>Active body</p></article><article data-board-item="claimed-item"><h2>Claimed title</h2><p>Claimed body</p></article>',
    }, author);
    await store.setStatus(created.meta.id, 'active-item', { status: 'active' }, author);
    await store.claim(created.meta.id, 'claimed-item', { prompt: '#7140' }, author);

    const rendered = await store.render(created.meta.id);
    assert.match(rendered.html, /orbit-board-card-title">Open title/);
    assert.match(rendered.html, /orbit-board-card-title">Active title/);
    assert.match(rendered.html, /orbit-board-card-title">Claimed title/);
    assert.match(rendered.html, /☐[\s\S]*>Open<\/span>/);
    assert.match(rendered.html, /●[\s\S]*>Active<\/span>/);
    assert.match(rendered.html, /⚠[\s\S]*>Couldn&#39;t verify yet<\/span>/);
    assert.match(rendered.html, /Prompt #7140/);
    // The heading prints what is left in its section: the active item is to do, the claimed one waits for the author's OK.
    assert.match(rendered.html, /<h2>Narrative between<span class="orbit-board-section-count" data-board-section-count="narrative-between">1 waiting for your OK · 1 to do<\/span><\/h2>/);
    assert.match(rendered.html, /<p>Open body<\/p>/);
    assert.doesNotMatch(rendered.html, /author-card|color: red/);
    assert.match(rendered.html, /id="orbit-board-item-open-item"/);
    assert.equal((await store.get(created.meta.id)).html.includes('orbit-board-card'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('checklist rail source groups states, labels glyphs, and jumps to rendered card anchors', async () => {
  const { readFile } = await import('node:fs/promises');
  const panel = await readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8');
  const source = await readFile(join(process.cwd(), 'src', 'modules', 'boards-checklist.js'), 'utf8');
  const css = await readFile(join(process.cwd(), 'src', 'boards-panel.css'), 'utf8');
  assert.match(source, /\['blocked', 'Blocked'\][\s\S]*\['needs-verification', 'Needs verification'\][\s\S]*\['active', 'In progress'\][\s\S]*\['open', 'Open'\][\s\S]*\['verified', 'Verified'\][\s\S]*\['dropped', 'Dropped'\]/);
  for (const glyph of ['☐', '☑', '⚠', '✕', '—', '●']) assert.match(source, new RegExp(`glyph: '${glyph}'`));
  assert.match(panel, /bindFrameControls\(frame/);
  assert.match(source, /bindCards\(frame, ui, onChange\)/);
  assert.match(css, /bc-row-dropped \.bc-title[\s\S]*text-decoration: line-through/);
});
