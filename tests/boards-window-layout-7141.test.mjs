import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  clampBoundsToDisplays,
  displayConfigurationKey,
  layoutRegions,
  restoreBoardsLayout,
  upsertBoardPane,
} from '../electron/boards-window-layout.js';
import { boardsWindowHtml } from '../src/routes/boards-window.js';

const displays = [
  { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 } },
  { id: 2, workArea: { x: 1920, y: 0, width: 2560, height: 1440 }, size: { width: 2560, height: 1440 } },
];

test('boards window computes expected two, three, and four pane regions', () => {
  assert.deepEqual(layoutRegions(['a', 'b'], { width: 1000, height: 600 }), {
    a: { x: 0, y: 0, width: 500, height: 600 },
    b: { x: 500, y: 0, width: 500, height: 600 },
  });
  assert.deepEqual(layoutRegions(['a', 'b', 'c'], { width: 1000, height: 600 }), {
    a: { x: 0, y: 0, width: 500, height: 300 },
    b: { x: 0, y: 300, width: 500, height: 300 },
    c: { x: 500, y: 0, width: 500, height: 600 },
  });
  assert.deepEqual(layoutRegions(['a', 'b', 'c', 'd'], { width: 1000, height: 600 }), {
    a: { x: 0, y: 0, width: 500, height: 300 }, b: { x: 500, y: 0, width: 500, height: 300 },
    c: { x: 0, y: 300, width: 500, height: 300 }, d: { x: 500, y: 300, width: 500, height: 300 },
  });
});

test('matching display configuration restores persisted panes and mismatched displays fall back', () => {
  const key = displayConfigurationKey(displays);
  const saved = { byDisplay: { [key]: { boardIds: ['one', 'two'], collapsed: ['two'], dividers: { primary: 0.42 }, bounds: { x: 100, y: 100, width: 1200, height: 800 } } } };
  assert.deepEqual(restoreBoardsLayout(saved, displays), {
    ...saved.byDisplay[key],
    activeBoardId: 'one',
    dividers: { primary: 0.42, secondary: 0.5 },
  });
  const fallback = restoreBoardsLayout(saved, [displays[0]]);
  assert.deepEqual(fallback.boardIds, []);
  assert.equal(fallback.bounds.width, 1200);
});

test('off-screen saved bounds are clamped to an available display', () => {
  assert.deepEqual(clampBoundsToDisplays({ x: -6000, y: -6000, width: 2200, height: 1200 }, displays), { x: 0, y: 0, width: 1920, height: 1080 });
});

test('adding an already-open board focuses it without creating a duplicate pane', () => {
  assert.deepEqual(upsertBoardPane({ boardIds: ['one', 'two'], activeBoardId: 'one' }, 'two'), {
    boardIds: ['one', 'two'], activeBoardId: 'two', added: false,
  });
});

test('shared Boards surface has accessible pane controls, live refresh, and no board-status mutation on close', () => {
  const html = boardsWindowHtml('one');
  assert.match(html, /<title>Boards<\/title>/);
  assert.match(html, /id="boards-window-picker"/);
  assert.match(html, /aria-label="Resize board columns"/);
  assert.match(html, /aria-label="Close /);
  assert.match(html, /setInterval\(refresh, 15000\)/);
  assert.match(html, /state\.boardIds = state\.boardIds\.filter\(value => value !== id\)/);
  assert.doesNotMatch(html, /\/activate|\/items\/[^']+\/(?:status|verify|claim)/);
});

test('Electron reuses one Boards window, persists its display-keyed layout, and keeps modifier opens standalone', async () => {
  const main = await readFile(join(process.cwd(), 'electron', 'main.js'), 'utf8');
  assert.match(main, /ipcMain\.handle\('boards:open'/);
  assert.match(main, /if \(!boardsWindow \|\| boardsWindow\.isDestroyed\(\)\)/);
  assert.match(main, /cfg\.settings\.boardsWindowLayouts/);
  assert.match(main, /displayConfigurationKey\(displays\)/);
  assert.match(main, /if \(standalone === true\) \{ _createStandaloneBoardWindow\(id, itemSlug\)/);
});
