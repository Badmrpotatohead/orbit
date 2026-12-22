// Orbit demo mode — scripted coding-agent transcripts. Owner: CLI workstream.
//
// Synthetic data only. These are *scripts*, not recordings: cli-replay.js renders
// every step in the visual style of the session's runner ('claude' | 'codex') and
// plays it back with realistic timing. Nothing here is ever executed.
//
// Step vocabulary (all optional fields have defaults):
//   { t: 'user' }                                   the prompt, as delivered to the agent (text = session description)
//   { t: 'say',  text, ms }                         assistant narration (wrapped to the pane width)
//   { t: 'tool', name, arg, result, ms }            one-line tool call (Read / Grep / Glob ...)
//   { t: 'edit', file, create?, diff, ms }          file edit with a rendered diff: diff = [[lineNo, ' '|'+'|'-', text], ...]
//   { t: 'todo', items: [[state, text], ...], ms }  plan / todo list; state = 'done' | 'active' | 'todo'
//   { t: 'bash', cmd, out: [[text, tone?], ...], ok, ms, lineMs }
//                                                   shell command, output streamed line by line; tone = 'ok' | 'bad' | 'dim'
//   { t: 'pause', ms }                              idle time (the agent is thinking)
//   { t: 'done', text, ms }                         closing message
//
// `ms` is the think-time BEFORE the step starts. The shipped line ("[orbit] Prompt #N reported
// Shipped") is appended by the engine when the session ends, never scripted here.
(() => {
  const demo = window.__demo;

  const claudeWeb = {
    key: 'acme-web',
    runner: 'claude',
    model: 'claude-sonnet-5-5',
    modelLabel: 'Sonnet 5.5',
    commit: 'a1b2c3d',
    targetMs: 54000,
    steps: [
      { t: 'user', ms: 900 },
      { t: 'say', ms: 1400, text: "I'll find where the settings sheet gets its colors, then move them onto the theme tokens so both themes render correctly." },
      { t: 'tool', ms: 900, name: 'Grep', arg: 'pattern: "#[0-9a-fA-F]{3,8}", path: "src/components/SettingsSheet.tsx"', result: 'Found 4 matches' },
      { t: 'tool', ms: 700, name: 'Read', arg: 'src/components/SettingsSheet.tsx', result: 'Read 184 lines' },
      { t: 'tool', ms: 500, name: 'Read', arg: 'src/styles/tokens.css', result: 'Read 62 lines' },
      { t: 'tool', ms: 700, name: 'Grep', arg: 'pattern: "var\\(--surface", path: "src"', result: 'Found 12 matches in 5 files', opt: true },
      { t: 'tool', ms: 500, name: 'Read', arg: 'src/components/SettingsSheet.test.tsx', result: 'Read 96 lines', opt: true },
      { t: 'say', ms: 1200, text: 'Four hard-coded colors, and the dark palette only defines page-level tokens. I need sheet surface, border and switch tokens as well.' },
      { t: 'todo', ms: 800, items: [
        ['active', 'Add dark-mode surface, border and switch tokens'],
        ['todo', 'Replace hard-coded colors in SettingsSheet'],
        ['todo', 'Run the settings tests'],
      ] },
      { t: 'edit', ms: 1300, file: 'src/styles/tokens.css', diff: [
        [38, ' ', '[data-theme="dark"] {'],
        [39, ' ', '  --surface: #14161b;'],
        [40, '+', '  --surface-sheet: #1b1e25;'],
        [41, '+', '  --surface-sheet-raised: #232731;'],
        [42, '+', '  --border-sheet: #2e3340;'],
        [43, '+', '  --text-sheet-muted: #9aa3b5;'],
        [44, '+', '  --switch-track-off: #3a4052;'],
        [45, '+', '  --switch-track-on: #4f8df5;'],
        [46, ' ', '}'],
      ] },
      { t: 'edit', ms: 1100, file: 'src/components/SettingsSheet.tsx', diff: [
        [57, ' ', '.sheet {'],
        [58, '-', '  background: #ffffff;'],
        [59, '+', '  background: var(--surface-sheet);'],
        [60, '-', '  border: 1px solid #e3e6ec;'],
        [61, '+', '  border: 1px solid var(--border-sheet);'],
        [72, '-', '  color: #6b7385;'],
        [73, '+', '  color: var(--text-sheet-muted);'],
        [96, '-', '  background: #cfd4de;'],
        [97, '+', '  background: var(--switch-track-off);'],
      ] },
      { t: 'todo', ms: 600, items: [
        ['done', 'Add dark-mode surface, border and switch tokens'],
        ['done', 'Replace hard-coded colors in SettingsSheet'],
        ['active', 'Run the settings tests'],
      ] },
      { t: 'bash', ms: 900, cmd: 'npm test -- settings', ok: false, lineMs: 140, out: [
        ['> acme-web@4.12.0 test', 'dim'],
        ['> vitest run settings', 'dim'],
        ['', null],
        [' ✓ renders every section (31ms)', 'ok'],
        [' ✓ follows the theme attribute (22ms)', 'ok'],
        [' × switch contrast in dark theme (9ms)', 'bad'],
        ['   expected 2.4 to be >= 3', 'bad'],
        ['', null],
        [' Tests  1 failed | 11 passed (12)', 'bad'],
      ] },
      { t: 'say', ms: 1500, text: 'The off-state switch track only reaches a 2.4:1 contrast ratio against the sheet in dark mode. Lightening it a little should clear the 3:1 threshold.' },
      { t: 'edit', ms: 900, file: 'src/styles/tokens.css', diff: [
        [44, '-', '  --switch-track-off: #3a4052;'],
        [44, '+', '  --switch-track-off: #4a5166;'],
      ] },
      { t: 'bash', ms: 800, cmd: 'npm test -- settings', ok: true, lineMs: 120, out: [
        ['> acme-web@4.12.0 test', 'dim'],
        ['> vitest run settings', 'dim'],
        ['', null],
        [' ✓ renders every section (29ms)', 'ok'],
        [' ✓ follows the theme attribute (21ms)', 'ok'],
        [' ✓ switch contrast in dark theme (8ms)', 'ok'],
        ['', null],
        [' Tests  12 passed (12)', 'ok'],
        [' Duration  1.84s', 'dim'],
      ] },
      { t: 'bash', ms: 700, cmd: 'npx tsc --noEmit', ok: true, lineMs: 200, out: [] },
      { t: 'bash', ms: 600, cmd: 'npm run lint -- src/styles src/components', ok: true, lineMs: 150, opt: true, out: [
        ['> acme-web@4.12.0 lint', 'dim'],
        ['> eslint src/styles src/components', 'dim'],
        ['✔ no lint problems found', 'ok'],
      ] },
      { t: 'todo', ms: 500, items: [
        ['done', 'Add dark-mode surface, border and switch tokens'],
        ['done', 'Replace hard-coded colors in SettingsSheet'],
        ['done', 'Run the settings tests'],
      ] },
      { t: 'done', ms: 1000, text: 'Done. The settings sheet now follows the theme.\n\n  • src/styles/tokens.css: six dark-mode sheet tokens\n  • src/components/SettingsSheet.tsx: 4 hard-coded colors replaced with tokens\n  • settings tests: 12 passed; type-check clean' },
    ],
  };

  const codexApi = {
    key: 'acme-api',
    runner: 'codex',
    model: 'gpt-5-codex',
    modelLabel: 'gpt-5-codex',
    commit: 'c4d5e6f',
    targetMs: 46000,
    steps: [
      { t: 'user', ms: 900 },
      { t: 'say', ms: 1600, text: "I'll look at how /v1/orders is paged today, then switch it to cursor pagination without changing the response envelope." },
      { t: 'tool', ms: 700, name: 'Search', arg: 'findMany in src/routes', result: '4 matches in 3 files' },
      { t: 'tool', ms: 500, name: 'Read', arg: 'src/routes/orders.ts', result: '212 lines' },
      { t: 'tool', ms: 500, name: 'Read', arg: 'src/routes/orders.test.ts', result: '148 lines' },
      { t: 'tool', ms: 600, name: 'Read', arg: 'src/lib/db.ts', result: '74 lines', opt: true },
      { t: 'say', ms: 1300, text: 'The handler pages by offset, which gets slow and skips rows when orders are inserted mid-scroll. I will keyset on (created_at, id) and return an opaque next_cursor.' },
      { t: 'todo', ms: 700, items: [
        ['active', 'Encode and decode an opaque cursor'],
        ['todo', 'Page /v1/orders by (created_at, id)'],
        ['todo', 'Cover first page, middle page and last page in tests'],
      ] },
      { t: 'edit', ms: 1200, file: 'src/lib/cursor.ts', create: true, diff: [
        [1, '+', "export type Cursor = { createdAt: string; id: number };"],
        [2, '+', ''],
        [3, '+', 'export function encodeCursor(c: Cursor): string {'],
        [4, '+', "  return Buffer.from(JSON.stringify(c)).toString('base64url');"],
        [5, '+', '}'],
        [6, '+', ''],
        [7, '+', 'export function decodeCursor(raw: string): Cursor | null {'],
        [8, '+', '  try {'],
        [9, '+', "    return JSON.parse(Buffer.from(raw, 'base64url').toString());"],
        [10, '+', '  } catch {'],
        [11, '+', '    return null;'],
        [12, '+', '  }'],
        [13, '+', '}'],
      ] },
      { t: 'edit', ms: 1000, file: 'src/routes/orders.ts', diff: [
        [41, '-', '  const rows = await db.orders.findMany({ skip: offset, take: limit });'],
        [41, '+', '  const after = cursor ? decodeCursor(cursor) : null;'],
        [42, '+', '  const rows = await db.orders.findMany({'],
        [43, '+', '    where: after ? { OR: [{ createdAt: { lt: after.createdAt } },'],
        [44, '+', '      { createdAt: after.createdAt, id: { lt: after.id } }] } : {},'],
        [45, '+', "    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],"],
        [46, '+', '    take: limit + 1,'],
        [47, '+', '  });'],
        [48, '+', '  const page = rows.slice(0, limit);'],
        [49, '+', '  const next = rows.length > limit ? encodeCursor(last(page)) : null;'],
        [50, '-', '  return res.json({ data: rows, offset, limit });'],
        [50, '+', '  return res.json({ data: page, next_cursor: next });'],
      ] },
      { t: 'bash', ms: 900, cmd: 'npm test -- orders', ok: true, lineMs: 130, out: [
        ['> acme-api@2.7.1 test', 'dim'],
        ['> jest orders', 'dim'],
        ['', null],
        [' PASS  src/routes/orders.test.ts', 'ok'],
        ['   ✓ first page has a next_cursor (38 ms)', 'ok'],
        ['   ✓ continues after the cursor (41 ms)', 'ok'],
        ['   ✓ last page omits next_cursor (19 ms)', 'ok'],
        ['   ✓ bad cursor returns 400 (12 ms)', 'ok'],
        ['', null],
        ['Tests:       4 passed, 4 total', 'ok'],
        ['Time:        1.92 s', 'dim'],
      ] },
      { t: 'bash', ms: 700, cmd: 'npx tsc --noEmit', ok: true, lineMs: 200, opt: true, out: [] },
      { t: 'todo', ms: 500, items: [
        ['done', 'Encode and decode an opaque cursor'],
        ['done', 'Page /v1/orders by (created_at, id)'],
        ['done', 'Cover first page, middle page and last page in tests'],
      ] },
      { t: 'done', ms: 900, text: 'Cursor pagination is in for /v1/orders.\n\n  • new src/lib/cursor.ts with an opaque, URL-safe cursor\n  • the handler keysets on (created_at, id) and returns next_cursor\n  • 4 route tests pass, including a malformed cursor returning 400' },
    ],
  };

  const claudeNotes = {
    key: 'pocket-notes',
    runner: 'claude',
    model: 'claude-sonnet-5-5',
    modelLabel: 'Sonnet 5.5',
    commit: 'e7f8091',
    targetMs: 42000,
    steps: [
      { t: 'user', ms: 900 },
      { t: 'say', ms: 1300, text: "I'll wire swipe-to-archive into the note list. First I want to see how rows render and how archiving works today." },
      { t: 'tool', ms: 800, name: 'Glob', arg: 'src/**/NoteList*', result: 'Found 3 files' },
      { t: 'tool', ms: 600, name: 'Read', arg: 'src/screens/NoteList.tsx', result: 'Read 141 lines' },
      { t: 'tool', ms: 500, name: 'Read', arg: 'src/store/notes.ts', result: 'Read 96 lines' },
      { t: 'tool', ms: 600, name: 'Grep', arg: 'pattern: "archiveNote", path: "src"', result: 'Found 6 matches in 3 files', opt: true },
      { t: 'say', ms: 1200, text: 'There is already an archiveNote action in the store, so the list only needs a swipeable row and an undo toast.' },
      { t: 'todo', ms: 700, items: [
        ['active', 'Wrap NoteRow in a Swipeable'],
        ['todo', 'Archive on full swipe, with an undo snackbar'],
        ['todo', 'Test the swipe and the undo'],
      ] },
      { t: 'edit', ms: 1200, file: 'src/screens/NoteList.tsx', diff: [
        [18, '+', "import { Swipeable } from 'react-native-gesture-handler';"],
        [19, '+', "import { ArchiveAction } from '../components/ArchiveAction';"],
        [64, ' ', '  const renderItem = ({ item }: { item: Note }) => ('],
        [65, '-', '    <NoteRow note={item} onPress={() => open(item.id)} />'],
        [66, '+', '    <Swipeable'],
        [67, '+', '      renderRightActions={() => <ArchiveAction />}'],
        [68, '+', '      onSwipeableOpen={() => archiveWithUndo(item.id)}'],
        [69, '+', '    >'],
        [70, '+', '      <NoteRow note={item} onPress={() => open(item.id)} />'],
        [71, '+', '    </Swipeable>'],
        [72, ' ', '  );'],
      ] },
      { t: 'edit', ms: 1000, file: 'src/components/ArchiveAction.tsx', create: true, diff: [
        [1, '+', "import { View, Text, StyleSheet } from 'react-native';"],
        [2, '+', ''],
        [3, '+', 'export function ArchiveAction() {'],
        [4, '+', '  return ('],
        [5, '+', '    <View style={styles.action}>'],
        [6, '+', '      <Text style={styles.label}>Archive</Text>'],
        [7, '+', '    </View>'],
        [8, '+', '  );'],
        [9, '+', '}'],
      ] },
      { t: 'bash', ms: 900, cmd: 'npx jest NoteList', ok: true, lineMs: 150, out: [
        [' PASS  src/screens/NoteList.test.tsx', 'ok'],
        ['   ✓ lists newest first (44 ms)', 'ok'],
        ['   ✓ archives on full swipe (37 ms)', 'ok'],
        ['   ✓ undo restores the note (29 ms)', 'ok'],
        ['', null],
        ['Tests:       3 passed, 3 total', 'ok'],
      ] },
      { t: 'bash', ms: 700, cmd: 'npx tsc --noEmit', ok: true, lineMs: 200, opt: true, out: [] },
      { t: 'done', ms: 900, text: 'Swipe-to-archive works on the note list.\n\n  • NoteList rows are swipeable and archive on a full swipe\n  • an undo snackbar restores the note\n  • 3 list tests pass' },
    ],
  };

  // Acme Web #144, the first prompt of the "first five minutes" scenes (features/first-run.js): a one-line title change on
  // the Low tier. The agent notices other places that say "Acme Web"; a Message Agent note ("Just the title, skip the
  // rest") keeps it to the title, and `noteReply` is what it answers to that note (cli-replay.js agentTakesNote).
  const claudeWebTitle = {
    key: 'acme-web-title',
    runner: 'claude',
    model: 'claude-haiku-4-5',
    modelLabel: 'Haiku 4.5',
    commit: 'e3f1a07',
    targetMs: 42000,
    noteReply: "Understood: only the page title. I'll leave the Open Graph tags and the product-page titles as they are.",
    steps: [
      { t: 'user', ms: 900 },
      { t: 'say', ms: 1200, text: "I'll find where the storefront sets its page title and change it to 'Hello Orbit'." },
      { t: 'tool', ms: 800, name: 'Grep', arg: 'pattern: "Acme Web", path: "src"', result: 'Found 5 matches in 4 files' },
      { t: 'say', ms: 1100, text: "'Acme Web' is in the root layout's metadata, the Open Graph tags and the product-page title template." },
      { t: 'tool', ms: 600, name: 'Read', arg: 'src/app/layout.tsx', result: 'Read 41 lines' },
      { t: 'tool', ms: 500, name: 'Read', arg: 'src/app/(shop)/p/[slug]/page.tsx', result: 'Read 126 lines' },
      { t: 'say', ms: 1000, text: "The browser tab title is the root layout's metadata title." },
      { t: 'todo', ms: 700, items: [
        ['active', 'Change the site title in the root layout'],
        ['todo', 'Update the title test'],
        ['todo', 'Run the tests'],
      ] },
      { t: 'pause', ms: 2600 },
      { t: 'edit', ms: 900, file: 'src/app/layout.tsx', diff: [
        [11, ' ', 'export const metadata: Metadata = {'],
        [12, '-', "  title: 'Acme Web',"],
        [12, '+', "  title: 'Hello Orbit',"],
        [13, ' ', "  description: 'Storefront and account area',"],
      ] },
      { t: 'edit', ms: 900, file: 'tests/title.spec.ts', diff: [
        [6, ' ', "  await page.goto('/');"],
        [7, '-', "  await expect(page).toHaveTitle('Acme Web');"],
        [7, '+', "  await expect(page).toHaveTitle('Hello Orbit');"],
      ] },
      { t: 'todo', ms: 600, items: [
        ['done', 'Change the site title in the root layout'],
        ['done', 'Update the title test'],
        ['active', 'Run the tests'],
      ] },
      { t: 'bash', ms: 900, cmd: 'npx playwright test tests/title.spec.ts', ok: true, lineMs: 180, out: [
        ['Running 2 tests using 2 workers', 'dim'],
        ['  ✓ home page has the new title (1.2s)', 'ok'],
        ['  ✓ product page keeps its own title (1.4s)', 'ok'],
        ['', null],
        ['  2 passed (3.1s)', 'ok'],
      ] },
      { t: 'todo', ms: 500, items: [
        ['done', 'Change the site title in the root layout'],
        ['done', 'Update the title test'],
        ['done', 'Run the tests'],
      ] },
      { t: 'done', ms: 900, text: 'Done. The page title is now "Hello Orbit".\n\n  • src/app/layout.tsx: the metadata title\n  • tests/title.spec.ts: expects the new title; 2 passed\n  • the Open Graph tags and product-page titles are unchanged' },
    ],
  };

  // Used for any project without its own script (the scenario may add projects).
  const generic = {
    key: 'default',
    runner: 'claude',
    model: 'claude-sonnet-5-5',
    modelLabel: 'Sonnet 5.5',
    commit: 'b7c8d9e',
    targetMs: 30000,
    steps: [
      { t: 'user', ms: 900 },
      { t: 'say', ms: 1300, text: "I'll start by reading the code this touches." },
      { t: 'tool', ms: 800, name: 'Grep', arg: 'pattern: "TODO|FIXME", path: "src"', result: 'Found 3 matches' },
      { t: 'tool', ms: 600, name: 'Read', arg: 'src/index.ts', result: 'Read 88 lines' },
      { t: 'edit', ms: 1200, file: 'src/index.ts', diff: [
        [21, '-', '  return legacyPath(input);'],
        [22, '+', '  const result = await resolvePath(input);'],
        [23, '+', '  return result;'],
      ] },
      { t: 'bash', ms: 900, cmd: 'npm test', ok: true, lineMs: 150, out: [
        [' ✓ all suites passed', 'ok'],
        [' Tests  24 passed (24)', 'ok'],
      ] },
      { t: 'done', ms: 900, text: 'Done. The change is in and the tests pass.' },
    ],
  };

  demo.cliTranscripts = {
    'acme-web': claudeWeb,
    'acme-api': codexApi,
    'pocket-notes': claudeNotes,
    'acme-web-title': claudeWebTitle,
    default: generic,
  };

  // Plain-shell drawer script (/terminal): what the Apollo shell types for itself.
  demo.state.shellDemo = {
    command: 'claude',
    note: 'This terminal is a scripted replay. Nothing you type is executed.',
  };
})();
