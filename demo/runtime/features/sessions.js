// Orbit demo mode — Sessions workspace (agent sessions: conversation, terminal, changes). Owner: sessions workstream.
//
// The dashboard's Sessions workspace (src/modules/sessions-workspace.js) is a window onto the Apollo agent-session code in
// src/dashboard.html: a rail of sessions, one session view (conversation or terminal) and a read-only Changes pane. Every byte
// of it is the real UI; this file is only the server it talks to, answered in the page:
//
//   GET  /api/agent-sessions                     the live sessions (rail)           dashboard.html _apolloAgentSessionLoadSessions
//   GET  /api/agent-sessions/history[/:id]       titles, ended sessions, "Return"   _apolloAgentSessionLoadHistory / OpenReturn
//   GET  /api/agent-sessions/changes-summary     the +/- on every card              sessions-workspace.js _sessionsSummariesLoad
//   GET  /api/agent-sessions/:id/changes[/diff]  the Changes pane and its diff      sessions-workspace.js _sessionsWsLoadChanges / LoadDiff
//   WS   /agent-sessions/terminal?session=ID     the viewer socket: attached, agent-event, permission-ask, lease, ...
//   plus the surfaces/setup/agents/admission routes behind "New chat", end, hand off and the Pipeline candidate flow.
//
// The conversation is fed with the same governed frames the server sends (audit-018 section 8), so the real conversation model
// folds them: tool cards, approval cards, notices, the Working state. Nothing is drawn by this file.
//
// Sessions (all synthetic, cast projects only):
//   s-91be07  Codex CLI    acme-web     "Stabilize the e2e suite"            needs you: a Bash permission ask is waiting
//   s-7f3a21  Claude Code  acme-web     "Extract avatar component"           working, files changing, ends in a permission ask
//   s-c40d92  Claude Code  acme-api     "Migrate auth to token refresh"      working (on the node "Studio Mac")
//   s-0b8e55  Codex CLI    pocket-notes "hi"                                 idle
//   demo-session-143 (and any other replayed run)                           a terminal session mirrored from cli-replay.js
//   s-5d2c19  Claude Code  pocket-notes "Spike: offline sync queue"          ended (Session history)
//
// Interactivity (everything simulated, nothing runs): a reply produces a short scripted turn, Allow/No settle an ask and the
// agent carries on, Stop interrupts, Hand off and End work, New chat starts a session. Scenes: sessions, sessions-live,
// sessions-question. State lives in __demo.state.agentSessions; the Apollo window (an iframe of this page) shares it, so a
// session open in both is two viewers of one session, as in the product.
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo) return;
  const S = demo.state;
  const fx = demo.fixtures;
  const U = S.util || {};
  const sleep = U.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const params = new URLSearchParams(location.search);
  const FROZEN = params.get('autoplay') === '0';
  const IS_APOLLO_FRAME = demo.frame === 'apollo';
  const MIN = 60000;

  // The engine (sessions, scripts, timers) exists once, in the page that loaded first; the Apollo window's runtime reuses it.
  let api = S.agentSessions && S.agentSessions.api;
  if (!api) { api = buildApi(); S.agentSessions = { api }; }
  register(api);
  if (!IS_APOLLO_FRAME) registerScenes(api);

  // ════════════════════════════════════════════════════════════════════════
  // The engine
  // ════════════════════════════════════════════════════════════════════════
  function buildApi() {
    const hexOf = (seed, n) => (U.hex ? U.hex(seed, n) : String(seed).padEnd(n, '0').slice(0, n));
    let counter = 0;
    const nextToolId = () => `toolu_${hexOf(`tool${++counter}`, 22)}`;
    const nextMsgId = () => `msg_${hexOf(`msg${++counter}`, 24)}`;
    const nextAskId = () => `req_${hexOf(`ask${++counter}`, 20)}`;
    const iso = (ms) => new Date(ms).toISOString();
    const clip = (text, n) => { const t = String(text || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
    const cast = S.cast || { projects: [], bySlug: {} };
    const workspaceOf = (slug) => `C:\\Projects\\${slug}`;
    const T0 = Date.now();

    const sessions = new Map();        // id -> session record (scripted, launched here, or mirrored from the CLI replay)
    const sidebarSections = {};        // project section collapse state
    const candidatesBySession = new Map();

    // ── unified diffs, authored as +/-/space lines and parsed the way the server parses `git diff` ──
    const hunk = (oldStart, newStart, section, lines) => ({ oldStart, newStart, section, lines });
    function parseHunks(raw) {
      let previousOldEnd = 1;
      return raw.map((h) => {
        let oldNo = h.oldStart; let newNo = h.newStart; let oldLines = 0; let newLines = 0;
        const lines = h.lines.map((line) => {
          const marker = line.charAt(0); const text = line.slice(1);
          if (marker === '+') { newLines += 1; return { kind: 'add', oldNo: null, newNo: newNo++, text }; }
          if (marker === '-') { oldLines += 1; return { kind: 'del', oldNo: oldNo++, newNo: null, text }; }
          oldLines += 1; newLines += 1;
          return { kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text };
        });
        const hiddenBefore = h.oldStart > 0 ? Math.max(0, h.oldStart - previousOldEnd) : 0;
        previousOldEnd = h.oldStart + oldLines;
        return { header: `@@ -${h.oldStart},${oldLines} +${h.newStart},${newLines} @@${h.section ? ` ${h.section}` : ''}`,
          oldStart: h.oldStart, oldLines, newStart: h.newStart, newLines, section: h.section || '', hiddenBefore, lines };
      });
    }
    const splitContent = (content) => String(content || '').replace(/\n$/, '').split('\n');
    const addedHunks = (content) => {
      const lines = splitContent(content);
      return [{ header: `@@ -0,0 +1,${lines.length} @@`, oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, section: '', hiddenBefore: 0,
        lines: lines.map((text, i) => ({ kind: 'add', oldNo: null, newNo: i + 1, text })) }];
    };
    const deletedHunks = (content) => {
      const lines = splitContent(content);
      return [{ header: `@@ -1,${lines.length} +0,0 @@`, oldStart: 1, oldLines: lines.length, newStart: 0, newLines: 0, section: '', hiddenBefore: 0,
        lines: lines.map((text, i) => ({ kind: 'del', oldNo: i + 1, newNo: null, text })) }];
    };
    const hunksOf = (f) => (f.status === 'M' ? parseHunks(f.raw) : f.status === 'D' ? deletedHunks(f.content) : addedHunks(f.content));
    const GROUPS = { M: 'modified', A: 'added', D: 'deleted', '?': 'untracked' };
    function rowOf(f) {
      const hunks = hunksOf(f);
      let additions = 0; let deletions = 0;
      for (const h of hunks) for (const l of h.lines) { if (l.kind === 'add') additions += 1; else if (l.kind === 'del') deletions += 1; }
      const slash = f.path.lastIndexOf('/');
      return { path: f.path, name: slash >= 0 ? f.path.slice(slash + 1) : f.path, dir: slash >= 0 ? f.path.slice(0, slash) : '',
        status: f.status, group: GROUPS[f.status] || 'modified', additions, deletions, binary: false };
    }
    function changesOf(s) {
      const base = { workspacePath: s.workspacePath, baseCommit: s.baseCommit, baseBranch: s.baseBranch };
      if (!s.files.length) return { ...base, state: 'no-changes', reason: null, files: [], fileCount: 0, additions: 0, deletions: 0 };
      const files = s.files.map(rowOf).sort((a, b) => a.path.localeCompare(b.path));
      return { ...base, state: 'changes', reason: null, files, fileCount: files.length,
        additions: files.reduce((n, f) => n + f.additions, 0), deletions: files.reduce((n, f) => n + f.deletions, 0) };
    }
    function applyChange(s, change) {
      if (!change) return;
      const at = s.files.findIndex((f) => f.path === change.path);
      if (change.edit) {
        const file = s.files[at];
        if (file && file.content != null && file.content.includes(change.edit[0])) file.content = file.content.replace(change.edit[0], change.edit[1]);
        return;
      }
      const record = { path: change.path, status: change.status, content: change.content, raw: change.raw };
      if (at >= 0) s.files[at] = record; else s.files.push(record);
    }

    // ── file contents the scripts write (synthetic code for the cast projects) ──
    const AVATAR_TSX = [
      "import type { CSSProperties } from 'react';",
      '',
      "type AvatarSize = 'sm' | 'md' | 'lg';",
      '',
      'export interface AvatarProps {',
      '  name: string;',
      '  src?: string | null;',
      '  size?: AvatarSize;',
      '}',
      '',
      'const PX: Record<AvatarSize, number> = { sm: 24, md: 32, lg: 48 };',
      '',
      'function initialsOf(name: string): string {',
      '  return name',
      "    .split(' ')",
      '    .filter(Boolean)',
      '    .map((part) => part[0])',
      "    .join('')",
      '    .slice(0, 2)',
      '    .toUpperCase();',
      '}',
      '',
      "export function Avatar({ name, src, size = 'md' }: AvatarProps) {",
      '  const px = PX[size];',
      '  const box: CSSProperties = { width: px, height: px, fontSize: Math.round(px * 0.4) };',
      '',
      '  if (src) {',
      '    return (',
      '      <img',
      '        className="avatar"',
      '        src={src}',
      '        width={px}',
      '        height={px}',
      '        alt=""',
      '        style={box}',
      '      />',
      '    );',
      '  }',
      '',
      '  return (',
      '    <span className="avatar avatar--initials" style={box} aria-hidden="true">',
      '      {initialsOf(name)}',
      '    </span>',
      '  );',
      '}',
      '',
    ].join('\n');
    const AVATAR_TEST = [
      "import { render, screen } from '@testing-library/react';",
      "import { Avatar } from './Avatar';",
      '',
      "describe('Avatar', () => {",
      "  it('shows up to two initials when there is no photo', () => {",
      "    render(<Avatar name=\"Maria del Carmen Ortega\" />);",
      "    expect(screen.getByText('MD')).toBeInTheDocument();",
      '  });',
      '',
      "  it('uses the photo when one is given', () => {",
      "    const { container } = render(<Avatar name=\"Sam Lee\" src=\"/photos/sam.png\" />);",
      "    expect(container.querySelector('img')).toHaveAttribute('src', '/photos/sam.png');",
      '  });',
      '',
      "  it.each([['sm', 24], ['md', 32], ['lg', 48]])('renders the %s size at %ipx', (size, px) => {",
      "    const { container } = render(<Avatar name=\"Sam Lee\" size={size as 'sm' | 'md' | 'lg'} />);",
      "    expect(container.firstElementChild).toHaveStyle({ width: `${px}px`, height: `${px}px` });",
      '  });',
      '',
      "  it('falls back to a single initial for a one-word name', () => {",
      "    render(<Avatar name=\"Prince\" />);",
      "    expect(screen.getByText('P')).toBeInTheDocument();",
      '  });',
      '});',
      '',
    ].join('\n');
    const USERLIST_SNAP = [
      '// Jest Snapshot v1, https://goo.gl/fbAQLP',
      '',
      'exports[`UserList renders a photo avatar and an initials avatar 1`] = `',
      '<ul>',
      '  <li class="user-row">',
      '    <img class="avatar" src="/photos/ana.png" width="32" height="32" alt="" style="width: 32px; height: 32px; font-size: 13px;" />',
      '    <span class="user-row__name">Ana Ruiz</span>',
      '  </li>',
      '  <li class="user-row">',
      '    <span class="avatar avatar--initials" aria-hidden="true">SL</span>',
      '    <span class="user-row__name">Sam Lee</span>',
      '  </li>',
      '</ul>',
      '`;',
      '',
    ].join('\n');
    const TOKENS_TS = [
      "import { sign, verify } from './jwt';",
      "import { db } from '../db';",
      '',
      'const ACCESS_TTL_S = 15 * 60;',
      'const REFRESH_TTL_S = 14 * 24 * 60 * 60;',
      '',
      'export interface TokenPair { access: string; refresh: string; expiresIn: number }',
      '',
      'export async function issueTokens(userId: string, familyId = crypto.randomUUID()): Promise<TokenPair> {',
      "  const access = sign({ sub: userId, typ: 'access' }, ACCESS_TTL_S);",
      "  const refresh = sign({ sub: userId, typ: 'refresh', fam: familyId }, REFRESH_TTL_S);",
      '  await db.refreshTokens.insert({ userId, familyId, hash: hash(refresh), expiresAt: Date.now() + REFRESH_TTL_S * 1000 });',
      '  return { access, refresh, expiresIn: ACCESS_TTL_S };',
      '}',
      '',
      'export async function rotate(refresh: string): Promise<TokenPair | null> {',
      "  const claims = verify(refresh, 'refresh');",
      '  if (!claims) return null;',
      '  const row = await db.refreshTokens.consume(hash(refresh));',
      '  if (!row) {',
      '    await db.refreshTokens.revokeFamily(claims.fam); // a reused token means the family leaked',
      '    return null;',
      '  }',
      '  return issueTokens(claims.sub, claims.fam);',
      '}',
      '',
    ].join('\n');
    const SESSION_TS = [
      "import { randomBytes } from 'node:crypto';",
      "import { db } from '../db';",
      '',
      'const COOKIE = "acme.sid";',
      'const TTL_MS = 30 * 24 * 60 * 60 * 1000;',
      '',
      'export async function createSession(userId: string): Promise<string> {',
      "  const id = randomBytes(24).toString('hex');",
      '  await db.sessions.insert({ id, userId, expiresAt: Date.now() + TTL_MS });',
      '  return id;',
      '}',
      '',
      'export async function readSession(cookies: Record<string, string>) {',
      '  const id = cookies[COOKIE];',
      '  if (!id) return null;',
      '  const row = await db.sessions.find(id);',
      '  if (!row || row.expiresAt < Date.now()) return null;',
      '  return row;',
      '}',
      '',
      'export async function destroySession(id: string): Promise<void> {',
      '  await db.sessions.delete(id);',
      '}',
      '',
      'export function sessionCookie(id: string): string {',
      '  return `${COOKIE}=${id}; HttpOnly; SameSite=Lax; Max-Age=${TTL_MS / 1000}; Path=/`;',
      '}',
      '',
    ].join('\n');

    const userListRaw = [
      hunk(1, 1, '', [
        " import { useUsers } from '../api/client';",
        "+import { Avatar } from './Avatar';",
        ' import { Badge } from "./Badge";',
      ]),
      hunk(38, 39, 'export function UserList({ onSelect }: UserListProps) {', [
        '       {users.map((u) => (',
        '         <li key={u.id} className="user-row">',
        '-          {u.photo ? (',
        '-            <img className="avatar" src={u.photo} width={32} height={32} alt="" />',
        '-          ) : (',
        '-            <span className="avatar avatar--initials">',
        "-              {u.name.split(' ').map((p) => p[0]).join('').slice(0, 2)}",
        '-            </span>',
        '-          )}',
        '+          <Avatar name={u.name} src={u.photo} />',
        '           <span className="user-row__name">{u.name}</span>',
        '           <span className="user-row__role">{u.role}</span>',
        '           {u.pending && <Badge>pending</Badge>}',
        '         </li>',
        '       ))}',
      ]),
    ];
    const teamRowRaw = [
      hunk(1, 1, '', [
        " import { Badge } from './Badge';",
        "+import { Avatar } from './Avatar';",
        " import type { Member } from '../api/types';",
        ' ',
      ]),
      hunk(17, 18, 'export function TeamRow({ member }: { member: Member }) {', [
        '   return (',
        '     <div className="team-row">',
        '-      <span className="avatar">{member.name.slice(0, 2)}</span>',
        '+      <Avatar name={member.name} src={member.photo} size="sm" />',
        '       <span className="team-row__name">{member.name}</span>',
        '       <Badge>{member.role}</Badge>',
        '     </div>',
        '   );',
      ]),
    ];
    const headerRaw = [
      hunk(2, 2, '', [
        " import { useProfile } from './useProfile';",
        "-import { initials } from '../../lib/initials';",
        "+import { Avatar } from '../../components/Avatar';",
        ' ',
      ]),
      hunk(28, 28, 'export function ProfileHeader() {', [
        '     <header className="profile-header">',
        '-      <div className="profile-header__badge">{initials(profile.name)}</div>',
        '+      <Avatar name={profile.name} src={profile.photo} size="lg" />',
        '       <h1>{profile.name}</h1>',
      ]),
    ];
    const cssRaw = [
      hunk(4, 4, '.avatar {', [
        ' .avatar {',
        '-  width: 32px;',
        '-  height: 32px;',
        '+  flex: none;',
        '   border-radius: 50%;',
        '   object-fit: cover;',
        ' }',
        ' ',
        ' .avatar--initials {',
        '+  display: inline-grid;',
        '+  place-items: center;',
        '   background: var(--surface-variant);',
      ]),
    ];
    const specRaw = [
      hunk(18, 18, "test('guest checkout completes', async ({ page }) => {", [
        "   await page.goto('/cart');",
        "   await page.getByRole('button', { name: 'Checkout' }).click();",
        '-  await page.waitForTimeout(500);',
        '-  await expect(page.getByTestId("cart-badge")).toHaveText("1");',
        '+  await waitForCartCount(page, 1);',
        "   await page.getByLabel('Email').fill('guest@example.com');",
        '-  await page.waitForTimeout(500);',
        "   await page.getByRole('button', { name: 'Pay now' }).click();",
        '+  await expect(page.getByRole(\'heading\', { name: \'Order confirmed\' })).toBeVisible();',
        '+  await expect(page).toHaveURL(/\\/orders\\/[a-z0-9-]+$/);',
      ]),
    ];
    const cartHelperRaw = [
      hunk(1, 1, '', [
        " import type { Page } from '@playwright/test';",
        '+import { expect } from "@playwright/test";',
        ' ',
        ' export async function addItem(page: Page, sku: string) {',
        ' ',
      ]),
      hunk(14, 15, '', [
        ' }',
        ' ',
        '+/** Waits on the badge itself instead of sleeping, so a slow CI runner cannot race the update. */',
        '+export async function waitForCartCount(page: Page, count: number) {',
        '+  await expect(page.getByTestId(\'cart-badge\')).toHaveText(String(count), { timeout: 10_000 });',
        '+}',
      ]),
    ];
    const loginRaw = [
      hunk(1, 1, '', [
        "-import { createSession } from '../auth/session';",
        "+import { issueTokens } from '../auth/tokens';",
        " import { verifyPassword } from '../auth/password';",
        ' ',
      ]),
      hunk(21, 21, "router.post('/login', async (req, res) => {", [
        '   const user = await verifyPassword(req.body.email, req.body.password);',
        "   if (!user) return res.status(401).json({ error: 'invalid_credentials' });",
        '-  res.setHeader("Set-Cookie", sessionCookie(await createSession(user.id)));',
        '-  res.json({ ok: true });',
        '+  const tokens = await issueTokens(user.id);',
        '+  res.json({ ok: true, ...tokens });',
        ' });',
      ]),
    ];
    const tokensCssRaw = [
      hunk(1, 1, ':root {', [
        ' :root {',
        '   --brand: #0ea5e9;',
        '-  --surface: #ffffff;',
        '-  --on-surface: #1f2937;',
        '+  --surface: light-dark(#ffffff, #15191f);',
        '+  --on-surface: light-dark(#1f2937, #e6e9ee);',
        '+  --outline: light-dark(#d6dbe3, #2c333d);',
        '+  color-scheme: light dark;',
        ' }',
      ]),
    ];
    const sheetRaw = [
      hunk(9, 9, 'export function SettingsSheet() {', [
        '   return (',
        '-    <aside className="settings-sheet" style={{ background: "#fff" }}>',
        '+    <aside className="settings-sheet">',
        '       <ThemeToggle />',
      ]),
    ];

    // ── the script DSL ──
    const user = (text, gap = 900) => ({ k: 'user', text, gap });
    const say = (text, gap = 3200) => ({ k: 'say', text, gap });
    const tool = (name, input, result, o = {}) => ({ k: 'tool', name, input, result, ms: o.ms || 420, gap: o.gap || 1700, change: o.change, key: o.key, running: o.running === true, run: o.run });
    const fin = (key, result, o = {}) => ({ k: 'result', key, result, ms: o.ms || 900, gap: o.gap || 1500, change: o.change });
    const note = (text) => ({ k: 'note', text, gap: 900 });
    const ask = (o) => ({ k: 'ask', ...o });
    const done = () => ({ k: 'done', gap: 500 });
    const readOut = (n, head) => `${head}\n… (${Math.max(0, n - head.split('\n').length)} more lines)`;

    function heroScript() {
      return {
        hist: [
          user('The avatar initials are built three different ways: in UserList, in TeamRow and in the profile header. Pull them into one Avatar component with a size prop and use it in all three.'),
          say("I'll start by finding every place that builds initials.", 1200),
          tool('Read', { file_path: 'src/components/UserList.tsx' }, readOut(118, "     1\timport { useUsers } from '../api/client';\n     2\timport { Badge } from \"./Badge\";\n     3\t\n     4\texport interface UserListProps { onSelect?: (id: string) => void }"), { ms: 180 }),
          tool('Read', { file_path: 'src/components/TeamRow.tsx' }, readOut(44, "     1\timport { Badge } from './Badge';\n     2\timport type { Member } from '../api/types';"), { ms: 140 }),
          tool('Read', { file_path: 'src/api/client.ts' }, readOut(63, "     1\texport async function api<T>(path: string): Promise<T> {"), { ms: 130 }),
          tool('Grep', { pattern: 'initials(', path: 'src/' }, 'src/components/UserList.tsx:47:  {u.name.split(\' \').map((p) => p[0]).join(\'\').slice(0, 2)}\nsrc/components/TeamRow.tsx:22:  {member.name.slice(0, 2)}\nsrc/pages/profile/Header.tsx:31:  {initials(profile.name)}\nsrc/lib/initials.ts:3:export function initials(name: string): string {', { ms: 260 }),
          say('Found it. UserList and TeamRow build initials inline, and the profile header imports a third copy from src/lib/initials.ts. They differ only in size, so one component with a size prop covers all three.'),
          tool('Write', { file_path: 'src/components/Avatar.tsx', content: AVATAR_TSX }, 'File created successfully at: src/components/Avatar.tsx', { ms: 310, change: { path: 'src/components/Avatar.tsx', status: 'A', content: AVATAR_TSX } }),
          tool('Edit', { file_path: 'src/components/UserList.tsx', old_string: '{u.photo ? (…) : (…)}', new_string: '<Avatar name={u.name} src={u.photo} />' }, 'The file src/components/UserList.tsx has been updated.', { ms: 260, change: { path: 'src/components/UserList.tsx', status: 'M', raw: userListRaw } }),
          tool('Edit', { file_path: 'src/components/TeamRow.tsx', old_string: '<span className="avatar">{member.name.slice(0, 2)}</span>', new_string: '<Avatar name={member.name} src={member.photo} size="sm" />' }, 'The file src/components/TeamRow.tsx has been updated.', { ms: 220, change: { path: 'src/components/TeamRow.tsx', status: 'M', raw: teamRowRaw } }),
          tool('Edit', { file_path: 'src/pages/profile/Header.tsx', old_string: '{initials(profile.name)}', new_string: '<Avatar name={profile.name} src={profile.photo} size="lg" />' }, 'The file src/pages/profile/Header.tsx has been updated.', { ms: 240, change: { path: 'src/pages/profile/Header.tsx', status: 'M', raw: headerRaw } }),
          tool('Edit', { file_path: 'src/styles/avatar.css', old_string: 'width: 32px;\n  height: 32px;', new_string: 'flex: none;' }, 'The file src/styles/avatar.css has been updated.', { ms: 200, change: { path: 'src/styles/avatar.css', status: 'M', raw: cssRaw } }),
          note('Context compacted · 61k → 11k tokens'),
          tool('Bash', { command: 'npm run typecheck && npm test -- Avatar', description: 'Typecheck and run the Avatar tests' }, '> typecheck\n> tsc --noEmit\n\n> test\n> jest Avatar\n\n PASS  src/components/Avatar.test.tsx\n PASS  src/components/UserList.test.tsx\n\nTests:       9 passed, 9 total\nSnapshots:   1 written, 1 total\nTime:        4.2 s', { ms: 6400, gap: 2200, change: { path: 'src/components/__snapshots__/UserList.test.tsx.snap', status: '?', content: USERLIST_SNAP } }),
          say('Typecheck passes. Want me to also delete the old inline initials helper? Nothing else imports it.', 1500),
          tool('Grep', { pattern: "lib/initials", path: 'src/' }, '', { running: true, key: 'importers' }),
        ],
        live: [
          fin('importers', 'No matches found'),
          say('Confirmed: no importers left. src/lib/initials.ts is dead code now, so I will remove it and add a test for the three sizes.'),
          tool('Write', { file_path: 'src/components/Avatar.test.tsx', content: AVATAR_TEST }, 'File created successfully at: src/components/Avatar.test.tsx', { ms: 300, change: { path: 'src/components/Avatar.test.tsx', status: 'A', content: AVATAR_TEST } }),
          tool('Edit', { file_path: 'src/components/Avatar.tsx', old_string: 'const PX: Record<AvatarSize, number> = { sm: 24, md: 32, lg: 48 };', new_string: '/** Pixel width of each size; the stories read it too. */\nexport const PX: Record<AvatarSize, number> = { sm: 24, md: 32, lg: 48 };' }, 'The file src/components/Avatar.tsx has been updated.', { ms: 240, change: { path: 'src/components/Avatar.tsx', edit: [
            'const PX: Record<AvatarSize, number> = { sm: 24, md: 32, lg: 48 };', '/** Pixel width of each size; the stories read it too. */\nexport const PX: Record<AvatarSize, number> = { sm: 24, md: 32, lg: 48 };'] } }),
          ask({ toolName: 'Bash', displayName: 'Bash', description: 'Delete the unused initials helper',
            input: { command: 'git rm src/lib/initials.ts', description: 'Delete the unused initials helper' },
            after: {
              allow: [
                tool('Bash', { command: 'git rm src/lib/initials.ts', description: 'Delete the unused initials helper' }, 'Demo mode: no command was executed, so nothing was removed.', { ms: 500, gap: 1200, key: 'rm' }),
                say('That is the end of what this demo can play. In a real session the helper would be gone now and the Avatar work would be ready to review.'),
                done(),
              ],
              deny: [
                say('Understood. I will leave src/lib/initials.ts where it is. The Avatar component is in place and the three call sites use it.'),
                done(),
              ],
            } }),
        ],
      };
    }
    function codexScript() {
      return {
        hist: [
          user('e2e/checkout.spec.ts fails about one run in five on CI. Work out why and make it stable.'),
          say("I'll read the spec and the cart helper it leans on.", 1000),
          tool('Read', { file_path: 'e2e/checkout.spec.ts' }, readOut(61, "     1\timport { test, expect } from '@playwright/test';\n     2\timport { addItem } from './helpers/cart';"), { ms: 150 }),
          tool('Read', { file_path: 'e2e/helpers/cart.ts' }, readOut(22, "     1\timport type { Page } from '@playwright/test';"), { ms: 120 }),
          tool('Grep', { pattern: 'waitForTimeout', path: 'e2e/' }, 'e2e/checkout.spec.ts:21:  await page.waitForTimeout(500);\ne2e/checkout.spec.ts:24:  await page.waitForTimeout(500);\ne2e/cart.spec.ts:12:  await page.waitForTimeout(300);', { ms: 210 }),
          say('Two fixed 500 ms sleeps race the cart badge update, and CI is slower than a laptop. I will wait on the badge itself instead.'),
          tool('Edit', { file_path: 'e2e/helpers/cart.ts', old_string: '// helpers', new_string: 'export async function waitForCartCount(page, count) {…}' }, 'Updated e2e/helpers/cart.ts', { ms: 230, change: { path: 'e2e/helpers/cart.ts', status: 'M', raw: cartHelperRaw } }),
          tool('Edit', { file_path: 'e2e/checkout.spec.ts', old_string: 'await page.waitForTimeout(500);', new_string: 'await waitForCartCount(page, 1);' }, 'Updated e2e/checkout.spec.ts', { ms: 250, change: { path: 'e2e/checkout.spec.ts', status: 'M', raw: specRaw } }),
          say('Both sleeps are gone. To be sure it is stable I need to run the spec several times in a row.', 1200),
          ask({ toolName: 'Bash', displayName: 'Bash', description: 'Run the checkout spec five times to confirm it no longer flakes',
            input: { command: 'npx playwright test e2e/checkout.spec.ts --repeat-each=5', description: 'Run the checkout spec five times to confirm it no longer flakes' },
            after: {
              allow: [
                tool('Bash', { command: 'npx playwright test e2e/checkout.spec.ts --repeat-each=5', description: 'Run the checkout spec five times to confirm it no longer flakes' }, 'Demo mode: no command was executed, so there is no test result to report.', { ms: 600, gap: 1200 }),
                say('I cannot show the five runs here, because this demo never executes anything. In a real session I would report the pass count now. The two sleeps are replaced with a wait on the cart badge.'),
                done(),
              ],
              deny: [
                say('Understood, I will not run it. The two fixed sleeps are replaced with a wait on the cart badge; run the spec a few times yourself when you are ready.'),
                done(),
              ],
            } }),
        ],
        live: [],
      };
    }
    function authScript() {
      return {
        hist: [
          user('Replace the cookie-session auth in the API with short-lived access tokens and refresh rotation. Keep the login route working.'),
          say("I'll read the current session code and every place the cookie is used.", 1000),
          tool('Read', { file_path: 'src/auth/session.ts' }, readOut(57, "     1\timport { randomBytes } from 'node:crypto';"), { ms: 140 }),
          tool('Read', { file_path: 'src/routes/login.ts' }, readOut(38, "     1\timport { createSession } from '../auth/session';"), { ms: 130 }),
          tool('Grep', { pattern: 'readSession|createSession', path: 'src/' }, 'src/routes/login.ts:1:import { createSession } from \'../auth/session\';\nsrc/middleware/authenticate.ts:7:  const session = await readSession(req.cookies);', { ms: 240 }),
          say('Two call sites. I will add a tokens module with refresh rotation (a reused refresh token revokes its whole family), then switch the login route and the middleware over.'),
          tool('Write', { file_path: 'src/auth/tokens.ts', content: TOKENS_TS }, 'File created successfully at: src/auth/tokens.ts', { ms: 280, change: { path: 'src/auth/tokens.ts', status: 'A', content: TOKENS_TS } }),
          tool('Edit', { file_path: 'src/routes/login.ts', old_string: 'res.setHeader("Set-Cookie", sessionCookie(await createSession(user.id)));', new_string: 'const tokens = await issueTokens(user.id);' }, 'The file src/routes/login.ts has been updated.', { ms: 230, change: { path: 'src/routes/login.ts', status: 'M', raw: loginRaw } }),
          tool('Bash', { command: 'git rm src/auth/session.ts', description: 'Remove the cookie session module' }, 'rm \'src/auth/session.ts\'', { ms: 190, change: { path: 'src/auth/session.ts', status: 'D', content: SESSION_TS } }),
          say('Login now returns a token pair. Running the auth tests before I touch the middleware.', 1500),
          tool('Bash', { command: 'npm test -- auth', description: 'Run the auth tests' }, '', { running: true, key: 'authTests' }),
        ],
        live: [
          fin('authTests', ' PASS  src/auth/tokens.test.ts\n PASS  src/routes/login.test.ts\n FAIL  src/middleware/authenticate.test.ts\n  ● authenticate › rejects an expired cookie\n    Cannot find module \'../auth/session\'\n\nTests:       14 passed, 1 failed, 15 total', { ms: 1800 }),
          say('One failure, as expected: the middleware still imports the deleted session module. Switching it to verify the bearer token.'),
        ],
      };
    }
    function hiScript() {
      return { hist: [user('hi', 300), say('Hi! What would you like to work on?', 600), done()], live: [] };
    }

    // ── sessions ──
    const DEFS = [
      { id: 's-91be07', title: 'Stabilize the e2e suite', agentId: 'codex', slug: 'acme-web', startedAgo: 36 * MIN, activityAgo: 32 * MIN, script: codexScript(),
        working: true, model: 'gpt-5-codex', ctx: 18400, ctxLimit: 400000, base: 'a3f91c2', branch: 'main' },
      { id: 's-7f3a21', title: 'Extract avatar component', agentId: 'claude-code', slug: 'acme-web', startedAgo: 22 * MIN, activityAgo: 14 * MIN, script: heroScript(),
        working: true, model: 'claude-sonnet-5-5', ctx: 11200, ctxLimit: 200000, base: 'a3f91c2', branch: 'main', hero: true },
      { id: 's-c40d92', title: 'Migrate auth to token refresh', agentId: 'claude-code', slug: 'acme-api', startedAgo: 64 * MIN, activityAgo: 48 * MIN, script: authScript(),
        working: true, model: 'claude-sonnet-5-5', ctx: 47600, ctxLimit: 200000, base: '5d0e9b7', branch: 'main', node: { id: 'studio-mac', label: 'Studio Mac' } },
      { id: 's-0b8e55', title: 'hi', agentId: 'codex', slug: 'pocket-notes', startedAgo: 125 * MIN, activityAgo: 120 * MIN, script: hiScript(),
        working: false, model: 'gpt-5-codex', ctx: 2100, ctxLimit: 400000, base: '81c2f4e', branch: 'main' },
    ];
    const AGENT_LABEL = { 'claude-code': 'Claude Code', codex: 'Codex CLI', antigravity: 'AGY', opencode: 'OpenCode' };
    const AGENT_VENDOR = { 'claude-code': 'Claude', codex: 'OpenAI', antigravity: 'Google', opencode: 'OpenCode' };

    function newRecord(def) {
      const s = {
        id: def.id, title: def.title || null, agentId: def.agentId, agentLabel: AGENT_LABEL[def.agentId] || 'Agent', slug: def.slug,
        projectName: def.slug, workspacePath: workspaceOf(def.slug), channelMode: def.channelMode || 'structured',
        startedAt: def.startedAt || (T0 - (def.startedAgo || 0)), lastActivityAt: def.lastActivityAt || (T0 - (def.activityAgo || 0)), endedAt: null, alive: true,
        turnState: 'idle', lastAgentText: null, node: def.node || null, baseCommit: def.base, baseBranch: def.branch || 'main',
        model: def.model, effort: 'medium', ctx: def.ctx || 1200, ctxLimit: def.ctxLimit || 200000,
        files: [], log: [], queue: [], cursor: 0, playing: false, waiting: null, running: {}, timers: new Set(),
        viewers: [], leaseId: null, asks: new Map(), pid: 4300 + sessions.size, handoff: null,
        sidebar: { starred: false, group: null, order: null, archived: false },
        firstUserMessage: null, pty: false,
      };
      return s;
    }
    function build(def) {
      const s = newRecord(def);
      sessions.set(s.id, s);
      if (def.script) {
        s.cursor = s.startedAt + 4000;
        for (const step of def.script.hist) execHistory(s, step);
        s.queue = def.script.live.slice();
        s.turnState = def.working ? 'working' : 'idle';
        if (!def.working) s.turnState = 'idle';
      }
      return s;
    }

    // ── frames ──
    const stampFor = (s, step, hist) => {
      if (hist) { s.cursor += step.gap || 1200; return s.cursor; }
      return Date.now();
    };
    const assistantFrame = (s, ts, { text = [], toolUses = [] }) => ({
      type: 'agent-event', kind: 'assistant', event: { message: { id: nextMsgId() } },
      blocks: { text, toolUses }, timestamp: ts, context: { consumedTokens: s.ctx }, contextLimit: s.ctxLimit,
    });
    const resultBlockFrame = (id, content, ts, isError = false) => ({
      type: 'agent-event', kind: 'user', blocks: { toolResults: [{ toolUseId: id, isError, content }] }, timestamp: ts,
    });
    const deltaFrame = (inner, ts) => ({ type: 'agent-event', kind: 'delta', event: { event: inner }, timestamp: ts });
    const turnEndFrame = (ts) => ({ type: 'agent-event', kind: 'result', timestamp: ts });

    const deliver = (v, entry) => {
      try {
        if (entry.user != null) { if (v.hooks && v.hooks.user) v.hooks.user(entry.user); return; }
        if (v.socket && v.socket.readyState === 1) v.socket.serverSend(entry.frame);
      } catch { /* a closing viewer */ }
    };
    function emit(s, entry, { skip = null } = {}) {
      s.log.push(entry);
      for (const v of s.viewers) { if (v !== skip) deliver(v, entry); }
      settleSoon(s);
      if (s.viewers.length && entry.user != null) repaint(s);
    }
    // The product scrolls to the bottom and only then draws the pinned approval band, which shortens the stream by its height; a viewer who
    // was at the bottom is put back there a moment later (and one who had scrolled up to read is left alone).
    function settleSoon(s) { setTimeout(() => { for (const v of s.viewers) { try { v.hooks && v.hooks.settle && v.hooks.settle(); } catch { /* ignore */ } } }, 60); }
    const repaint = (s) => { for (const v of s.viewers) { try { v.hooks && v.hooks.repaint && v.hooks.repaint(); } catch { /* ignore */ } } };
    function live(s, frame) { for (const v of s.viewers) { try { if (v.socket.readyState === 1) v.socket.serverSend(frame); } catch { /* ignore */ } } }

    function bumpContext(s, tokens) {
      s.ctx += tokens;
    }

    // History: written into the log with past timestamps, no timers.
    function execHistory(s, step) {
      const ts = stampFor(s, step, true);
      if (step.k === 'user') { s.firstUserMessage = s.firstUserMessage || step.text; s.log.push({ user: step.text }); return; }
      if (step.k === 'say') { s.lastAgentText = clip(step.text, 200); s.log.push({ frame: assistantFrame(s, ts, { text: [step.text] }) }); return; }
      if (step.k === 'note') { s.log.push({ frame: { type: 'handoff-notice', text: step.text } }); return; }
      if (step.k === 'done') { s.log.push({ frame: turnEndFrame(ts) }); s.turnState = 'idle'; return; }
      if (step.k === 'tool') {
        const id = nextToolId();
        if (step.running) {
          // In flight right now: it started a few seconds ago, whatever the session's own history clock says.
          const startedNow = Date.now() - 4000;
          s.running[step.key] = id;
          s.log.push({ frame: deltaFrame({ type: 'content_block_start', content_block: { type: 'tool_use', id, name: step.name, input: {} } }, startedNow) });
          s.log.push({ frame: assistantFrame(s, startedNow, { toolUses: [{ toolUseId: id, name: step.name, input: step.input }] }) });
          return;
        }
        s.log.push({ frame: assistantFrame(s, ts, { toolUses: [{ toolUseId: id, name: step.name, input: step.input }] }) });
        s.log.push({ frame: resultBlockFrame(id, step.result, ts + step.ms) });
        s.cursor += step.ms;
        applyChange(s, step.change);
        return;
      }
      if (step.k === 'ask') { registerAsk(s, step, ts); }
    }

    function registerAsk(s, step, ts) {
      const toolUseId = nextToolId();
      const ask = { requestId: nextAskId(), toolName: step.toolName, displayName: step.displayName, description: step.description, input: step.input,
        toolUseId, askedAt: ts, alwaysAllowEligible: false };
      s.asks.set(ask.requestId, { ask, after: step.after });
      s.waiting = ask.requestId;
      s.log.push({ frame: { type: 'permission-ask', ask } });
      return ask;
    }

    // Live: delays, streaming prose, results arriving, asks pausing the run.
    const pace = (s, ms) => new Promise((resolve) => {
      const t = setTimeout(() => { s.timers.delete(t); resolve(); }, Math.max(30, ms / (s.speed || 1)));
      s.timers.add(t);
    });
    async function streamSay(s, text) {
      const words = String(text).split(' ');
      const chunks = []; for (let i = 0; i < words.length; i += 4) chunks.push(`${words.slice(i, i + 4).join(' ')}${i + 4 < words.length ? ' ' : ''}`);
      live(s, deltaFrame({ type: 'message_start' }, Date.now()));
      for (const c of chunks) {
        if (!s.playing) return false;
        live(s, deltaFrame({ type: 'content_block_delta', delta: { type: 'text_delta', text: c } }, Date.now()));
        await pace(s, 150);
      }
      return true;
    }
    async function execLive(s, step) {
      if (step.k === 'say') {
        if (!(await streamSay(s, step.text)) ) return;
        s.lastAgentText = clip(step.text, 200);
        bumpContext(s, 700);
        emit(s, { frame: assistantFrame(s, Date.now(), { text: [step.text] }) });
        return;
      }
      if (step.k === 'note') { emit(s, { frame: { type: 'handoff-notice', text: step.text } }); return; }
      if (step.k === 'done') { emit(s, { frame: turnEndFrame(Date.now()) }); s.turnState = 'idle'; s.playing = false; chromeAll(s); return; }
      if (step.k === 'tool') {
        const id = step.askedToolUseId || nextToolId();
        const started = Date.now();
        live(s, deltaFrame({ type: 'content_block_start', content_block: { type: 'tool_use', id, name: step.name, input: {} } }, started));
        await pace(s, 350);
        if (!s.playing) return;
        bumpContext(s, 500);
        emit(s, { frame: assistantFrame(s, Date.now(), { toolUses: [{ toolUseId: id, name: step.name, input: step.input }] }) });
        if (step.running) { s.running[step.key] = id; return; }
        // A step with `run` waits for it (e.g. a plugin tool that raises Orbit's approval card) and shows what it returned.
        let result = step.result; let isError = false;
        if (typeof step.run === 'function') { try { result = await step.run(); } catch (e) { result = String(e && e.message || e); isError = true; } }
        else await pace(s, step.ms);
        if (!s.playing) return;
        applyChange(s, step.change);
        emit(s, { frame: resultBlockFrame(id, result, Date.now(), isError) });
        if (step.change) notifyChanges(s);
        chromeAll(s);
        return;
      }
      if (step.k === 'result') {
        const id = s.running[step.key];
        delete s.running[step.key];
        await pace(s, step.ms);
        if (!s.playing || !id) return;
        applyChange(s, step.change);
        emit(s, { frame: resultBlockFrame(id, step.result, Date.now()) });
        if (step.change) notifyChanges(s);
        return;
      }
      if (step.k === 'ask') {
        const ask = registerAsk(s, step, Date.now());
        for (const v of s.viewers) deliver(v, { frame: { type: 'permission-ask', ask } });
        settleSoon(s);
        s.playing = false;
        s.turnState = 'working';
        return;
      }
    }
    function notifyChanges(s) {
      for (const v of s.viewers) { try { v.hooks && v.hooks.changes && v.hooks.changes(s.id); } catch { /* ignore */ } }
    }
    async function drive(s, speed) {
      if (s.playing || s.waiting || s.endedAt) return;
      s.speed = speed || s.speed || 1;
      s.playing = true;
      try {
        while (s.queue.length && s.playing && !s.waiting && !s.endedAt) {
          const step = s.queue.shift();
          await execLive(s, step);
          if (!s.playing) break;
          if (step.k !== 'ask') await pace(s, step.gap || 1500);
        }
      } catch (e) { demo.log.errors.push({ kind: 'sessions-engine', msg: String(e && e.message) }); }
      s.playing = false;
    }
    function startLive(id, speed) {
      const s = sessions.get(id);
      if (!s || s.pty || FROZEN) return false;
      if (s.queue.length && !s.waiting) { drive(s, speed); return true; }
      return false;
    }

    // ── chrome (the header pills) ──
    const pendingOf = (s) => {
      let count = 0; let first = null;
      for (const [id, rec] of s.asks) { if (rec.pending !== false && s.waiting === id) { count += 1; first = first || rec.ask.displayName || rec.ask.toolName; } }
      return { count, first };
    };
    function chromeOf(s, v) {
      const structured = s.channelMode === 'structured';
      const vendor = AGENT_VENDOR[s.agentId] || 'vendor';
      const holder = s.viewers.find((x) => x.id === s.leaseId);
      const cli = `${s.agentLabel} — ${structured ? 'conversation' : 'terminal session'}`;
      const rows = [
        { id: 'surface', label: 'Agent Session', value: s.projectName },
        { id: 'workspace', label: 'Live workspace', value: s.workspacePath },
        { id: 'profile', label: 'Access', value: 'Full Access', tone: 'warn' },
        { id: 'configuration', label: 'Agent configuration', value: 'Isolated Session configuration' },
        { id: 'cli', label: 'Agent', value: cli },
        { id: 'process', label: 'Process', value: s.alive ? 'running' : 'ended' },
        { id: 'transcript', label: 'Recording', value: 'Off' },
        { id: 'billing', label: 'Billing', value: `Your ${vendor} subscription`, tone: 'user' },
        { id: 'pipeline', label: 'Pipeline', value: 'Work done here is not Pipeline-verified', tone: 'muted' },
        { id: 'idle-policy', label: 'Idle sessions', value: 'Idle sessions stay open until a new launch needs the slot (cap 8).', tone: 'muted' },
      ];
      if (structured) rows.push({ id: 'model', label: 'Model', value: s.model });
      const pct = structured ? Math.min(1, s.ctx / s.ctxLimit) : null;
      return {
        projectId: s.slug,
        surface: { kind: 'agent_session', title: 'Agent Session', subtitle: s.agentLabel, badge: 'Your account', badgeTone: 'user', accountHint: null,
          billingSource: 'user_vendor_subscription', billingLine: `Runs on your own ${vendor} subscription and counts against your plan limits.`, billingNotes: [],
          impersonationGuard: structured ? `Orbit never asks for your password inside a chat. ${s.agentLabel}'s replies are its own — Orbit lays them out, it doesn't write them.`
            : 'This is your agent’s own terminal. Orbit relays your keystrokes and does not answer for it.',
          tooltips: ['This terminal is your coding agent running locally.', `Usage counts against your own ${vendor} plan, not Sivants’.`] },
        rows, channelMode: s.channelMode, rateLimit: null,
        billing: { source: 'user_vendor_subscription', measured: structured, apiKeySource: 'none' },
        permissionRules: { applies: false, silencesAsk: null, readError: null, orbitReadPreallowed: 0 },
        // model/effort stay null here: the Model pill already comes from `model.reported`, and this agent has not run /model.
        sessionControls: structured ? { model: null, effort: null, context: { consumedTokens: s.ctx }, contextLimit: s.ctxLimit, modelOptions: [], effortOptions: [] } : null,
        context: { used: structured ? s.ctx : null, window: structured ? s.ctxLimit : null, pct, measured: structured },
        handoff: s.handoff, continuation: null,
        model: { requested: null, reported: structured ? s.model : null, mismatch: false, settled: structured },
        recording: { supported: true, active: false, state: 'unrecorded', transcriptAxis: null, label: s.agentLabel },
        inputLease: holder ? { held: true, holder: holder.kind, holderLabel: 'This window' } : { held: false, holder: null, holderLabel: null },
        baseCommit: s.baseCommit,
      };
    }
    const chromeAll = (s) => live(s, { type: 'chrome', chrome: chromeOf(s) });

    // ── viewers and the input lease ──
    const leaseFor = (s, v) => {
      const holder = s.viewers.find((x) => x.id === s.leaseId);
      return { type: 'lease', hasLease: !!holder && holder.id === v.id, holder: holder ? { kind: holder.kind, label: 'This window' } : null,
        readOnly: !!holder && holder.id !== v.id, viewers: s.viewers.length };
    };
    const broadcastLease = (s) => { for (const v of s.viewers) { try { if (v.socket.readyState === 1) v.socket.serverSend(leaseFor(s, v)); } catch { /* ignore */ } } };
    let viewerSeq = 0;

    function attach(socket, hooks) {
      let id = null;
      try { id = new URL(socket.url, location.href).searchParams.get('session'); } catch { /* ignore */ }
      syncPty();
      const s = id ? sessions.get(id) : null;
      if (!s) { socket.serverSend({ type: 'ended', reason: 'user-requested' }); return; }
      const v = { id: `viewer-${++viewerSeq}`, kind: 'desktop', socket, hooks: hooks || {}, unsub: null };
      s.viewers.push(v);
      if (!s.leaseId || !s.viewers.some((x) => x.id === s.leaseId)) s.leaseId = v.id;
      const hasLease = s.leaseId === v.id;
      socket.serverSend({ type: 'attached', sessionId: s.id, viewerId: v.id, hasLease, inputMode: s.alive ? 'composer_ready' : 'ended', stale: false,
        liveness: { alive: s.alive, verified: 'os-process-identity' }, replay: '', chrome: chromeOf(s), handoff: s.handoff });
      if (!s.pty) {
        for (const entry of s.log) deliver(v, entry);
        if (hooks && hooks.repaint) { try { hooks.repaint(); } catch { /* ignore */ } }
      } else if (window.__demo.cli) {
        // The scripted screen is laid out for the width of the viewer's terminal, so it goes out when the first resize frame says how wide
        // that is (or after a moment, if it never does); bytes written from then on follow as they happen.
        v.screenSent = false;
        v.sendScreen = (cols) => {
          if (v.screenSent || socket.readyState !== 1) return;
          v.screenSent = true;
          const width = Math.max(40, Math.min(220, Math.floor(Number(cols)) || 90));
          s.lastCols = width;
          socket.serverSend({ type: 'data', data: window.__demo.cli.raw(s.cliId, width) || '\x1b[0m' });
          v.unsub = window.__demo.cli.subscribe(s.cliId, (data) => { try { if (socket.readyState === 1) socket.serverSend({ type: 'data', data }); } catch { /* ignore */ } });
        };
        setTimeout(() => v.sendScreen(hooks && hooks.cols ? hooks.cols() : 90), 900);
      }
      broadcastLease(s);
      socket.onClientMessage((raw) => onClient(s, v, raw));
      socket.addEventListener('close', () => detach(s, v));
    }
    function detach(s, v) {
      s.viewers = s.viewers.filter((x) => x !== v);
      if (v.unsub) { try { v.unsub(); } catch { /* ignore */ } }
      if (s.leaseId === v.id) s.leaseId = s.viewers.length ? s.viewers[0].id : null;
      broadcastLease(s);
    }
    function refuse(v, type, reason) { try { v.socket.serverSend({ type: `${type}-refused`, reason }); } catch { /* ignore */ } }

    function onClient(s, v, raw) {
      let f; try { f = JSON.parse(raw); } catch { return; }
      if (!f || typeof f !== 'object') return;
      if (f.type === 'take-lease') {
        if (!s.alive) return refuse(v, 'lease', 'session-not-live');
        if (s.leaseId !== v.id) { s.leaseId = v.id; broadcastLease(s); }
        return;
      }
      if (f.type === 'release-lease') { if (s.leaseId === v.id) { s.leaseId = null; broadcastLease(s); } return; }
      if (f.type === 'resize') {
        const width = Math.floor(Number(f.cols));
        if (s.pty && window.__demo.cli && width > 10) {
          if (!v.screenSent && v.sendScreen) { v.sendScreen(width); return; }
          if (Math.abs(width - (s.lastCols || 0)) >= 2) {
            s.lastCols = width;
            const again = window.__demo.cli.raw(s.cliId, width);
            for (const x of s.viewers) { try { x.socket.serverSend({ type: 'data', data: `\x1bc${again}` }); } catch { /* ignore */ } }
          }
        }
        return;
      }
      if (f.type === 'stop-recording') return;
      if (f.type === 'input') {
        if (!s.pty) { v.socket.serverSend({ type: 'input-refused', reason: 'raw-input-unavailable-on-structured-channel' }); return; }
        if (s.leaseId !== v.id) return refuse(v, 'input', 'input-lease-required');
        if (window.__demo.cli && typeof f.data === 'string') window.__demo.cli.input(s.cliId, f.data);
        return;
      }
      if (f.type === 'message') {
        if (s.pty) { v.socket.serverSend({ type: 'message-refused', reason: 'messages-unavailable-on-terminal-channel' }); return; }
        if (s.leaseId !== v.id) return refuse(v, 'message', 'input-lease-required');
        if (!s.alive) return refuse(v, 'message', 'session-not-live');
        const text = typeof f.text === 'string' ? f.text : '';
        if (!text) return;
        s.firstUserMessage = s.firstUserMessage || text;
        s.log.push({ user: text });
        for (const x of s.viewers) { if (x !== v) { deliver(x, { user: text }); try { x.hooks.repaint && x.hooks.repaint(); } catch { /* ignore */ } } }
        s.lastActivityAt = Date.now();
        replyTurn(s, text);
        return;
      }
      if (f.type === 'permission-answer' || f.type === 'permission-always-allow') {
        if (s.leaseId !== v.id) return refuse(v, 'permission-answer', 'input-lease-required');
        const rec = s.asks.get(String(f.requestId || ''));
        if (!rec || s.waiting !== f.requestId) return refuse(v, 'permission-answer', 'ask-not-pending');
        const decision = f.type === 'permission-always-allow' ? 'allow' : (f.decision === 'allow' ? 'allow' : 'deny');
        rec.pending = false;
        s.waiting = null;
        s.lastActivityAt = Date.now();
        for (const x of s.viewers) { try { x.socket.serverSend({ type: 'permission-answered', requestId: f.requestId, outcome: 'sent', reason: null, undelivered: false, grant: null }); } catch { /* ignore */ } }
        // The agent carries on after the answer. The allowed tool reuses the ask's own tool id, so the card pair settles as one row.
        const steps = (rec.after && rec.after[decision] ? rec.after[decision] : [say('Understood.'), done()]).map((st) => (st.k === 'tool' && decision === 'allow' && !st.askedToolUseId ? { ...st, askedToolUseId: rec.ask.toolUseId } : st));
        s.queue = steps.concat(s.queue);
        s.turnState = 'working';
        drive(s, s.speed || 1.4);
        return;
      }
      if (f.type === 'interrupt') {
        if (s.leaseId !== v.id) return refuse(v, 'interrupt', 'input-lease-required');
        v.socket.serverSend({ type: 'interrupt-result', outcome: 'sent', reason: null, delivered: true, acknowledged: false, note: null });
        s.playing = false; s.queue = []; for (const t of s.timers) clearTimeout(t); s.timers.clear();
        setTimeout(() => {
          live(s, { type: 'interrupt-acknowledged' });
          emit(s, { frame: turnEndFrame(Date.now()) });
          s.turnState = 'idle';
          s.waiting = null;
        }, 700);
      }
    }

    // A reply: a short scripted turn. The agent says plainly that nothing real happens.
    function replyTurn(s, text) {
      s.turnState = 'working';
      if (Array.isArray(s.replies) && s.replies.length) { s.queue = s.replies.shift(); s.playing = false; drive(s, s.speed || 1); if (s.onReply) { try { s.onReply(text); } catch { /* a scene hook */ } } return; }
      s.speed = s.speed || 1.4;
      const echo = clip(text, 80);
      const answer = `Got it: “${echo}”. This demo plays scripted turns only, so I will not change any files or run anything for that. In a real session I would start on it now.`;
      s.queue = [say(answer, 400), done()];
      s.playing = false;
      drive(s, 1.4);
    }

    // ── mirrored terminal sessions (cli-replay.js) ──
    const PTY_FILES = {
      'acme-web': [
        { path: 'src/styles/tokens.css', status: 'M', raw: tokensCssRaw },
        { path: 'src/components/SettingsSheet.tsx', status: 'M', raw: sheetRaw },
      ],
    };
    function syncPty() {
      const cli = window.__demo.cli;
      if (!cli || !cli.sessions) return;
      for (const sum of cli.sessions()) {
        let s = sessions.get(sum.sessionId);
        const running = sum.status === 'running';
        if (!s) {
          const agentId = sum.runner === 'codex' ? 'codex' : 'claude-code';
          s = newRecord({ id: sum.sessionId, title: sum.description || null, agentId, slug: sum.project || 'acme-web', channelMode: 'pty', startedAt: sum.startedAt || Date.now(),
            lastActivityAt: Date.now(), model: sum.model, base: hexOf(`${sum.sessionId}base`, 7), branch: 'main' });
          s.pty = true; s.cliId = sum.sessionId;
          s.files = (PTY_FILES[s.slug] || []).map((f) => ({ ...f }));
          sessions.set(s.id, s);
        }
        if (!s.pty) continue;
        s.endedAt = running ? null : (s.simEnded ? s.endedAt : (sum.endedAt || Date.now()));
        s.alive = running && !s.simEnded;
        if (!s.alive && !s.endedAt) s.endedAt = Date.now();
        if (running) s.lastActivityAt = Date.now();
      }
    }

    // ── lists ──
    const rowOfLive = (s) => ({
      sessionId: s.id, projectId: s.slug, projectName: s.projectName, title: s.title, workspacePath: s.workspacePath, agentId: s.agentId, agentLabel: s.agentLabel,
      pid: s.pid, startedAt: s.startedAt, lastActivityAt: s.lastActivityAt, endedAt: s.endedAt, processState: s.endedAt ? 'ended' : 'running',
      viewers: s.viewers.length, hasLease: !!s.leaseId, leaseHolder: s.leaseId ? 'desktop' : null, alive: s.alive, staleReason: null,
      channelMode: s.channelMode, baseCommit: s.baseCommit, baseBranch: s.baseBranch,
      turnState: s.channelMode === 'structured' ? s.turnState : null, lastAgentText: s.lastAgentText, pendingAsks: pendingOf(s),
      ...(s.node ? { ownerNodeId: s.node.id, nodeLabel: s.node.label } : {}), pipelineQueueRowIds: [],
    });
    function listLive() {
      syncPty();
      return { sessions: [...sessions.values()].filter((s) => s.alive && !s.endedAt).map(rowOfLive), limit: 8 };
    }
    function historyRows() {
      syncPty();
      return [...sessions.values()].map((s) => ({
        sessionId: s.id, projectId: s.slug, agentId: s.agentId, agentLabel: s.agentLabel, cliVersion: null, title: s.title, titleReadable: true,
        workspacePath: s.workspacePath, folderExists: true, firstUserMessage: s.firstUserMessage || '',
        recording: { state: 'unrecorded', label: 'Never recorded' }, process: { state: s.alive ? 'running' : 'ended', label: s.alive ? 'Running' : 'Ended' },
        deletionClaim: null, sidebar: { ...s.sidebar }, return: { grade: s.alive ? 'live_supervisor_reattach' : 'read_only' },
        createdAt: iso(s.startedAt), updatedAt: iso(s.lastActivityAt), pipelineQueueRowIds: [],
        ...(s.node ? { ownerNodeId: s.node.id, nodeLabel: s.node.label } : {}),
      })).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    }
    function summaries() {
      syncPty();
      const out = {};
      for (const s of sessions.values()) {
        if (!s.alive) continue;
        const c = changesOf(s);
        out[s.id] = { state: c.state, fileCount: c.fileCount, additions: c.additions, deletions: c.deletions };
      }
      return out;
    }
    function diffOf(s, path) {
      const f = s.files.find((x) => x.path === path);
      if (!f) return { ok: false, reason: 'file-not-in-change-list', state: 'changes' };
      return { ok: true, file: rowOf(f), binary: false, hunks: hunksOf(f), absolutePath: `${s.workspacePath}\\${f.path.replace(/\//g, '\\')}` };
    }

    // ── end, hand off, launch ──
    function endSession(s, reason = 'user-requested') {
      if (s.endedAt) return;
      s.endedAt = Date.now(); s.alive = false; s.turnState = 'idle'; s.playing = false; s.waiting = null; s.queue = [];
      for (const t of s.timers) clearTimeout(t); s.timers.clear();
      if (s.pty) s.simEnded = true;
      for (const v of s.viewers) { try { v.socket.serverSend({ type: 'ended', reason }); } catch { /* ignore */ } }
    }
    function handoff(s, body) {
      const agentId = (body && body.agentId) || s.agentId;
      const next = newRecord({ id: `s-${hexOf(`${s.id}handoff${++counter}`, 6)}`, title: `${s.title || 'Session'} (continued)`, agentId, slug: s.slug,
        startedAt: Date.now(), lastActivityAt: Date.now(), model: agentId === 'codex' ? 'gpt-5-codex' : 'claude-sonnet-5-5', base: s.baseCommit, branch: s.baseBranch, node: s.node });
      next.handoff = { pointer: `Continue "${s.title || 'the previous session'}". The summary it wrote is in context/handoffs/${s.id}.md (demo: no file was written).`,
        marker: 'Sent by Orbit from the previous session', previousSessionId: s.id, previousTitle: s.title || null, handoffPath: `context/handoffs/${s.id}.md` };
      next.files = s.files.map((f) => ({ ...f }));
      sessions.set(next.id, next);
      for (const v of s.viewers) { try { v.socket.serverSend({ type: 'handoff-notice', text: 'Handed off to a new session.', newSessionId: next.id, newTitle: next.title }); } catch { /* ignore */ } }
      setTimeout(() => endSession(s, 'handed-off'), 600);
      return { ok: true, newSessionId: next.id };
    }
    function launch(body) {
      const slug = (body.projectId && cast.bySlug && cast.bySlug[body.projectId]) ? body.projectId : null;
      const root = String(body.workspaceRoot || '');
      const leaf = root.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'project';
      const agentId = body.agentId || 'claude-code';
      const channelMode = body.channelMode === 'pty' ? 'pty' : 'structured';
      const id = `s-${hexOf(`launch${++counter}${Date.now()}`, 6)}`;
      if (channelMode === 'pty' && window.__demo.cli && window.__demo.cli.startSession) {
        window.__demo.cli.startSession({ sessionId: id, project: slug || 'acme-web', description: body.sessionName || 'Work on the project', restart: true });
        syncPty();
        const s = sessions.get(id);
        if (s) { s.title = body.sessionName || null; s.agentId = agentId; s.agentLabel = AGENT_LABEL[agentId] || s.agentLabel; return { ok: true, sessionId: id, channelMode: 'pty', agentId }; }
      }
      const s = newRecord({ id, title: body.sessionName || null, agentId, slug: slug || leaf, startedAt: Date.now(), lastActivityAt: Date.now(),
        model: body.modelId || (agentId === 'codex' ? 'gpt-5-codex' : 'claude-sonnet-5-5'), base: hexOf(`${id}base`, 7), branch: 'main', channelMode: 'structured' });
      s.projectName = body.projectName || slug || leaf;
      s.workspacePath = root || workspaceOf(slug || leaf);
      sessions.set(id, s);
      return { ok: true, sessionId: id, channelMode: 'structured', agentId };
    }

    // ── the Pipeline candidate flow (Hand off): draft -> approved -> transferred, all local ──
    const candidates = {
      list(id) { return candidatesBySession.get(id) || []; },
      create(id, body) {
        const c = { candidateId: `cand-${hexOf(`cand${++counter}`, 8)}`, state: 'draft', content: body.content, destinationProject: body.destinationProject,
          destinationBinding: { destinationProject: body.destinationProject, baseSelectionPolicy: body.baseSelectionPolicy || 'dispatch_time_policy', baseCommit: body.baseCommit || null, executionMode: 'default' },
          previewDigest: hexOf(`digest${counter}`, 16), createdAt: iso(Date.now()), updatedAt: iso(Date.now()), executionModeLabel: 'Project default',
          expiresAtLabel: 'Kept on this computer for 7 days' };
        candidatesBySession.set(id, [c, ...(candidatesBySession.get(id) || [])]);
        return c;
      },
      find(id, cid) { return (candidatesBySession.get(id) || []).find((c) => c.candidateId === cid) || null; },
    };

    // ── session setup data (New chat) ──
    const projectsList = () => (cast.projects || []).map((p) => ({ slug: p.slug, display_name: p.project, path: workspaceOf(p.slug), color: p.color, colorIndex: p.colorIndex }));

    for (const def of DEFS) build(def);
    // The ended spike lives in Session history only.
    const spike = newRecord({ id: 's-5d2c19', title: 'Spike: offline sync queue', agentId: 'claude-code', slug: 'pocket-notes', startedAgo: 26 * 60 * MIN, activityAgo: 25 * 60 * MIN, model: 'claude-sonnet-5-5', base: '81c2f4e', branch: 'main' });
    spike.alive = false; spike.endedAt = T0 - 25 * 60 * MIN; spike.firstUserMessage = 'Spike an offline queue for note edits and report what breaks.';
    sessions.set(spike.id, spike);

    return {
      sessions, sidebarSections, candidates, projectsList, AGENT_LABEL,
      get: (id) => { syncPty(); return sessions.get(id) || null; },
      attach, listLive, historyRows, summaries, changesOf, diffOf, chromeOf, endSession, handoff, launch, startLive, syncPty, rowOf, iso, hexOf, clip,
      // A scripted session defined by another feature (features/reach.js): def as in DEFS, plus `replies` (the turns that answer the
      // person's next messages, in order). Replaces a session with the same id.
      define(def) { sessions.delete(def.id); const s = build(def); s.replies = (def.replies || []).slice(); return s; },
      dsl: { user, say, tool, fin, note, ask, done, readOut, hunk },
      HERO: 's-7f3a21', NEEDS: 's-91be07',
    };
  }

  // ════════════════════════════════════════════════════════════════════════
  // The server side of every route and the viewer socket
  // ════════════════════════════════════════════════════════════════════════
  function register(a) {
    const R = (method, re, fn) => demo.route(method, re, (ctx) => fn(ctx, ctx.match));
    const idOf = (m) => decodeURIComponent(m[1]);
    const notFound = (what = 'session not found') => ({ __status: 404, __body: { error: what } });
    const sessionOr404 = (id, fn) => { const s = a.get(id); return s ? fn(s) : notFound(); };

    // The conversation model lives in this window's dashboard; user turns are not a wire frame, so each viewer paints its own.
    const hooks = {
      user(text) {
        const st = window._apolloAgentSessionState; const model = window.OrbitAgentSessionConversation;
        if (st && st.conv && model && typeof model.appendUserTurn === 'function') model.appendUserTurn(st.conv, text);
      },
      repaint() { if (typeof window._apolloAgentSessionPaintConversation === 'function') window._apolloAgentSessionPaintConversation(); },
      settle() {
        const el = document.getElementById('apollo-as-conv-stream');
        if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 220) el.scrollTop = el.scrollHeight;
      },
      changes(id) { if (typeof window._sessionsWsLoadChanges === 'function' && window._sessionsWs && window._sessionsWs.activeId === id) window._sessionsWsLoadChanges(id, { quiet: true }); },
      cols() {
        try { const el = document.getElementById('apollo-as-terminal'); if (!el) return 0; const w = el.getBoundingClientRect().width; return Math.floor((w - 18) / 7.9); } catch { return 0; }
      },
    };

    // ── the surface, setup and agents ──
    fx['GET /api/agent-sessions/surfaces'] = {
      comparison: [], apollo: { kind: 'apollo_chat', title: 'Apollo', subtitle: 'Orbit’s assistant', badge: 'Sivants account', badgeTone: 'sivants', billingSource: 'sivants_api',
        billingLine: 'Runs on Sivants’ account. Does not use your Claude plan.', impersonationGuard: 'Apollo explains Orbit. It does not run your coding agent.', tooltips: [] },
      agentSessionExample: { kind: 'agent_session', title: 'Agent Session', subtitle: 'Your coding agent', badge: 'Your account', badgeTone: 'user', accountHint: null, billingSource: 'user_vendor_subscription',
        billingLine: 'Runs on your own vendor subscription and counts against your plan limits.', billingNotes: [], impersonationGuard: 'This is your agent’s own terminal. Orbit relays your keystrokes and does not answer for it.', tooltips: [] },
    };
    fx['GET /api/agent-sessions/setup'] = () => ({
      access: { choice: { id: 'full_access', label: 'Full Access' }, unavailableExplanation: 'Project Access is not offered yet.' },
      configuration: { choice: { id: 'isolated', label: 'Isolated Session configuration' }, agentId: 'claude-code', vendor: 'Anthropic', isolated: true, reusesExistingLogin: true, expectSignIn: false,
        mode: 'isolated-own-login', reason: '', headline: '', disclosures: [], environmentNeutralised: [] },
      recording: { decidedAtLaunch: true, canStopDuringSession: true, canRestartDuringSession: false, defaultPreferenceAvailable: true, defaultPreferenceScope: 'global', explanation: '',
        launchDisclosure: { globalDefault: 'off', projectOverride: null, effectiveDefault: 'off', recordingRequested: false, source: 'global', captureAdmission: 'admitted', captureReason: '', recorded: false,
          message: 'This Session will not be recorded: recording is off for this project.', mobileViewerDisclosure: '' } },
      mobileViewer: { gate: 'REMOTE_VIEWER_PROVED', phase: 'LAN_VIEWER', disclosure: '', relayAvailable: false, rawTerminalAvailable: false },
      provenance: { directSession: 'Worked directly in Agent Session — not Pipeline-verified', preparedCandidate: 'Prepared Pipeline candidate — local and not approved',
        approvedCandidate: 'Approved for dispatch — not yet proved Pipeline-owned', transferredCandidate: 'Transferred to Pipeline', pipelineExecution: 'Pipeline execution',
        directEditsDisclosure: 'Work done directly in a session can include edits nobody reviewed. The Pipeline will verify the candidate, not these edits.' },
      deletion: { claim: 'best-effort local deletion; not forensic erasure' },
      lastUsed: { workspaceRoot: workspaceOfSlug('acme-web'), agentId: 'claude-code', models: {}, channelModes: { 'claude-code': 'structured', codex: 'structured' } },
      billing: { source: 'unknown', established: false, line: 'Billing source not established for this Session.' },
      capacity: { limit: 8 }, computedAt: Date.now(), lastUsedFolderExists: true,
    });
    const agentRecord = (runnerId, label, vendor, extra = {}) => ({
      runnerId, label, vendor, vendorPolicy: 'EMBED_ALLOWED', needs: [], launchable: true, launchReason: null, recordingSupported: true, providers: [vendor.toLowerCase()],
      supportedModels: ['*'], defaultModelId: '__agent_default', executablePresent: true, configIsolationVerified: true, authPlanMode: 'isolated-own-login',
      authPlanReason: `${label} signs in as the account already on this computer.`, reusesExistingLogin: true, expectSignIn: false, neutralisedCredentialVars: [], signedIn: true,
      structuredMode: { supported: true, measuredCliVersion: null, reason: null, structuredSurfaces: null, measuredOn: null, label: null, vendorStability: null, separateFromInteractiveCli: false, refusalNote: null, blockingGate: null },
      defaultChannelMode: 'structured', billing: `Your ${vendor} subscription`,
      permissionRules: { file: 'settings.json', filePath: '', format: 'json', section: 'permissions', availability: { editable: true, reason: null }, text: '', silencesAsk: null, seededOrbitReadRules: [], alwaysAllowRules: [] },
      deepReview: { supported: false, reason: 'Not measured for this agent.' }, ...extra,
    });
    fx['GET /api/agent-sessions/agents'] = () => ({
      agents: [
        agentRecord('claude', 'Claude Code', 'Anthropic', { structuredMode: { supported: true, measuredCliVersion: '2.1.0', separateFromInteractiveCli: false } }),
        agentRecord('codex', 'Codex CLI', 'OpenAI', { defaultChannelMode: 'pty', structuredMode: { supported: true, measuredCliVersion: '0.9.4', label: 'Codex app-server', vendorStability: 'experimental', separateFromInteractiveCli: true } }),
        agentRecord('opencode', 'OpenCode', 'OpenCode', { structuredMode: { supported: false, refusalNote: 'Orbit has not measured this agent speaking a structured protocol.' }, defaultChannelMode: 'pty' }),
      ],
      reviewAgents: [], configRoot: 'X:\\Profiles\\demo\\.orbit\\agents',
      recordingPreferences: { globalDefault: 'off', projects: (S.cast ? S.cast.projects : []).map((p) => ({ projectId: p.slug, projectName: p.project, projectOverride: null, effectiveDefault: 'off' })) },
      computedAt: Date.now(),
    });
    fx['GET /api/agent-sessions/preferences'] = { globalDefault: 'off', projects: [], launchDisclosure: { effectiveDefault: 'off', recordingRequested: false, message: 'This Session will not be recorded: recording is off for this project.' } };
    fx['GET /api/agent-sessions/preferences/handoff-protocol'] = { handoffProtocol: 'Write a summary of the work so far, what is left, and the files that matter.', handoffThresholdPct: 80, defaultThresholdPct: 80, projectOverride: { active: false } };
    fx['GET /api/agent-sessions/runner-models'] = (ctx) => {
      const agent = ctx.url && ctx.url.searchParams.get('agentId');
      const models = agent === 'codex' ? [{ id: 'gpt-5-codex', displayName: 'gpt-5-codex' }, { id: 'gpt-5-mini', displayName: 'gpt-5-mini' }]
        : [{ id: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' }, { id: 'claude-haiku-5', displayName: 'Haiku 5' }, { id: 'claude-opus-5', displayName: 'Opus 5' }];
      return { agentId: agent, models, defaultModelId: models[0].id, providersScoped: true, authenticatedProviders: [], rejectedForTools: 0 };
    };
    fx['GET /api/agent-sessions/admission'] = { admitted: true, reason: 'admitted', message: '', label: 'Raw Foundation Preview', blockers: [] };
    fx['GET /api/agent-sessions/node-projects'] = () => ({ projects: a.projectsList().map((p) => ({ projectId: p.slug, label: p.display_name, workspaceRoot: p.path, displayPath: p.path })) });
    if (fx['GET /projects'] === undefined) fx['GET /projects'] = () => ({ projects: a.projectsList() });
    R('GET', /^\/api\/agent-sessions\/agents\/([^/]+)\/permission-config$/, () => ({ ok: true, text: '', filePath: '', editable: true }));
    R('PUT', /^\/api\/agent-sessions\/preferences\/recording$/, (ctx) => ({ ok: true, launchDisclosure: { effectiveDefault: (ctx.body && ctx.body.default) || 'off', recordingRequested: false, message: 'This change applies to the next Session.' } }));
    R('PUT', /^\/api\/agent-sessions\/preferences\/handoff-protocol$/, () => ({ ok: true }));

    // ── lists and history ──
    fx['GET /api/agent-sessions'] = () => a.listLive();
    fx['GET /api/agent-sessions/history'] = () => ({ sessions: a.historyRows() });
    fx['GET /api/agent-sessions/changes-summary'] = () => ({ summaries: a.summaries() });
    fx['GET /api/agent-sessions/sidebar-sections'] = () => ({ sections: { ...a.sidebarSections } });
    R('PUT', /^\/api\/agent-sessions\/sidebar-sections\/([^/]+)$/, (ctx, m) => { a.sidebarSections[idOf(m)] = !!(ctx.body && ctx.body.collapsed); return { sectionKey: idOf(m), collapsed: a.sidebarSections[idOf(m)] }; });
    R('GET', /^\/api\/agent-sessions\/history\/([^/]+)$/, (ctx, m) => sessionOr404(idOf(m), (s) => {
      const row = a.historyRows().find((r) => r.sessionId === s.id);
      return { session: { ...row, process: row.process, return: row.return } };
    }));
    R('PUT', /^\/api\/agent-sessions\/history\/([^/]+)\/title$/, (ctx, m) => sessionOr404(idOf(m), (s) => {
      s.title = String((ctx.body && ctx.body.title) || '').trim() || null;
      for (const v of s.viewers) { try { v.socket.serverSend({ type: 'chrome', chrome: a.chromeOf(s) }); } catch { /* ignore */ } }
      return { ok: true, title: s.title };
    }));
    R('PUT', /^\/api\/agent-sessions\/history\/([^/]+)\/sidebar$/, (ctx, m) => sessionOr404(idOf(m), (s) => {
      Object.assign(s.sidebar, ctx.body || {});
      return { ok: true, sidebar: { ...s.sidebar } };
    }));
    R('GET', /^\/api\/agent-sessions\/history\/([^/]+)\/search$/, () => ({ ok: true, matches: [] }));

    // ── changes (the right pane) and chrome ──
    R('GET', /^\/api\/agent-sessions\/([^/]+)\/changes$/, (ctx, m) => sessionOr404(idOf(m), (s) => a.changesOf(s)));
    R('GET', /^\/api\/agent-sessions\/([^/]+)\/changes\/diff$/, (ctx, m) => sessionOr404(idOf(m), (s) => {
      const out = a.diffOf(s, String(ctx.url.searchParams.get('path') || ''));
      return out.ok ? out : { __status: 404, __body: out };
    }));
    R('GET', /^\/api\/agent-sessions\/([^/]+)\/chrome$/, (ctx, m) => sessionOr404(idOf(m), (s) => a.chromeOf(s)));

    // ── launch, end, hand off ──
    R('POST', /^\/api\/agent-sessions$/, (ctx) => a.launch(ctx.body || {}));
    R('POST', /^\/api\/agent-sessions\/([^/]+)\/end$/, (ctx, m) => sessionOr404(idOf(m), (s) => { a.endSession(s, (ctx.body && ctx.body.reason) || 'user-requested'); return { ok: true, sessionId: s.id, reason: 'user-requested' }; }));
    R('POST', /^\/api\/agent-sessions\/([^/]+)\/handoff\/dismiss$/, () => ({ ok: true }));
    R('POST', /^\/api\/agent-sessions\/([^/]+)\/handoff$/, (ctx, m) => sessionOr404(idOf(m), (s) => a.handoff(s, ctx.body || {})));

    // ── the Pipeline candidate (the header's Hand off): draft, approve, send; nothing is queued ──
    R('GET', /^\/api\/agent-sessions\/([^/]+)\/candidates$/, (ctx, m) => { const list = a.candidates.list(idOf(m)); return { ok: true, candidates: list, current: list[0] || null }; });
    R('POST', /^\/api\/agent-sessions\/([^/]+)\/candidates$/, (ctx, m) => ({ ok: true, candidate: a.candidates.create(idOf(m), ctx.body || {}) }));
    R('GET', /^\/api\/agent-sessions\/([^/]+)\/candidates\/([^/]+)$/, (ctx, m) => { const c = a.candidates.find(idOf(m), decodeURIComponent(m[2])); return c ? { ok: true, candidate: c } : notFound('candidate not found'); });
    R('POST', /^\/api\/agent-sessions\/([^/]+)\/candidates\/([^/]+)\/(approve|transfer|edit|discard|resolve)$/, (ctx, m) => {
      const sid = idOf(m); const c = a.candidates.find(sid, decodeURIComponent(m[2])); const action = m[3];
      if (!c) return notFound('candidate not found');
      if (action === 'approve') { c.state = 'approved'; c.updatedAt = a.iso(Date.now()); }
      else if (action === 'transfer') {
        c.state = 'pipeline_owned'; c.updatedAt = a.iso(Date.now());
        c.pipelineLabel = 'Simulated in the demo: nothing was queued, and no Pipeline row exists for this candidate.';
      } else if (action === 'edit') { Object.assign(c, { content: (ctx.body && ctx.body.content) || c.content, state: 'draft', updatedAt: a.iso(Date.now()) }); }
      else if (action === 'discard') { a.candidates.list(sid).splice(a.candidates.list(sid).indexOf(c), 1); return { ok: true }; }
      else c.state = 'proved_absent';
      return { ok: true, candidate: c };
    });

    // ── the viewer socket ──
    demo.ws.handle((u) => { try { return new URL(u, location.href).pathname === '/agent-sessions/terminal'; } catch { return false; } }, (socket) => a.attach(socket, hooks));
  }
  function workspaceOfSlug(slug) { return `C:\\Projects\\${slug}`; }

  // ════════════════════════════════════════════════════════════════════════
  // Scenes, and the first visit
  // ════════════════════════════════════════════════════════════════════════
  function registerScenes(a) {
    const ui = () => demo.ui || {};
    const waitFor = async (fn, timeout = 9000, step = 90) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) { try { const v = fn(); if (v) return v; } catch { /* keep waiting */ } await sleep(step); }
      return null;
    };
    // The Design mockup groups the rail by state; the product's own default is by project. A scene shows the mockup's arrangement
    // (stored the way the View menu stores it), and only when the visitor has not chosen one.
    function seedView() {
      try { if (!localStorage.getItem('orbit-sessions-view')) localStorage.setItem('orbit-sessions-view', JSON.stringify({ groupBy: 'state', color: 'project', rows: 'cards', density: 'regular' })); } catch { /* storage blocked */ }
    }
    async function enter(sessionId, speed, { collapseSidebar = false, startAfter = 0 } = {}) {
      a.sceneOwned = true;
      if (ui().reset) await ui().reset();
      if (ui().closePipeline) ui().closePipeline();
      if (collapseSidebar) { try { if (typeof _applySidebarCollapsed === 'function') _applySidebarCollapsed(true); } catch { /* cosmetic */ } }
      seedView();
      await waitFor(() => typeof enterSessionsMode === 'function', 12000);
      try { enterSessionsMode({ sessionId }); } catch (e) { console.warn('[demo] enterSessionsMode', e); return; }
      await waitFor(() => document.querySelector('#apollo-as-conv-stream .apollo-msg, #apollo-as-conv-stream .apollo-tool-block'), 9000);
      await sleep(1100);
      // The Changes pane opens on the file the session touched most visibly, as a person would leave it.
      const file = sessionId === a.HERO ? 'src/components/UserList.tsx' : null;
      if (file) { await waitFor(() => window._sessionsWs && window._sessionsWs.changes && window._sessionsWs.changes[sessionId] && window._sessionsWs.changes[sessionId].files, 6000); try { await _sessionsWsLoadDiff(sessionId, file); } catch { /* cosmetic */ } }
      if (speed && !startAfter) a.startLive(sessionId, speed);
      else if (speed) setTimeout(() => a.startLive(sessionId, speed), startAfter);
      await sleep(700);
    }
    a.enter = enter;
    demo.scenes.sessions = { title: 'Sessions - the agent workspace: rail, conversation and changes', async run() { await enter(a.HERO, 0.3, { startAfter: 30000 }); } };
    demo.scenes['sessions-live'] = { title: 'Sessions - a session working live: tool calls stream in and the diff grows', async run() { await enter(a.HERO, 1); } };
    demo.scenes['sessions-question'] = { title: 'Sessions - a session waiting on an approval', async run() { await enter(a.NEEDS, 1); } };
    // Hand the hero session off to a new one on Codex, from the header's ⋯ menu ("Hand off to a new session", not the
    // header's Hand off, which is the Pipeline handoff). Timings from the scene start: menu ~3 s, the modal ~4.5 s,
    // Codex CLI picked ~7 s, Hand off ~9 s -> toast "Handed off to a new session.", the new session opens in the rail and the
    // old one ends (it then shows under Ended while it is the one you left).
    demo.scenes['sessions-handoff'] = { title: 'Sessions - hand a session off to a new one on another agent', async run() {
      await enter(a.HERO, 0);
      (async () => {
        const t0 = Date.now();
        const at = async (s) => { const ms = s * 1000 - (Date.now() - t0); if (ms > 0) await sleep(ms); };
        await at(2.5);
        const more = await waitFor(() => [...document.querySelectorAll('details.apollo-as-more')].find((d) => d.offsetParent !== null), 6000);
        if (!more) return;
        more.open = true;
        await at(4);
        const item = [...more.querySelectorAll('button')].find((b) => /Hand off to a new session/.test(b.textContent));
        if (item) item.click();
        more.open = false;
        const select = await waitFor(() => { const s = document.querySelector('#apollo-as-handoff-modal-host select'); return s && [...s.options].some((o) => o.value === 'codex') ? s : null; }, 8000);
        await at(6.8);
        if (select) {
          select.value = 'codex';
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
        await at(9);
        const go = document.querySelector('#apollo-as-handoff-modal-host .apollo-as-button.primary');
        if (go) go.click();
      })().catch((e) => console.warn('[demo] sessions-handoff', e));
    } };

    // A visitor who opens Sessions on their own lands on the hero session, with a slow live run (never with ?autoplay=0).
    let wrapped = false;
    function wrapEnter() {
      if (wrapped || typeof enterSessionsMode !== 'function') return;
      wrapped = true;
      const real = enterSessionsMode;
      // eslint-disable-next-line no-global-assign
      enterSessionsMode = function demoEnterSessionsMode(options = {}) {
        let remembered = null;
        try { remembered = JSON.parse(localStorage.getItem('orbit-sessions-ws') || 'null'); } catch { /* ignore */ }
        const opts = { ...options };
        // The Pipeline panel docks over the right of the canvas; the workspace needs that width for its Changes pane.
        try { if (ui().closePipeline) ui().closePipeline(); } catch { /* cosmetic */ }
        if (!opts.sessionId && !(remembered && remembered.active) && !(typeof _sessionsModeActive !== 'undefined' && _sessionsModeActive)) opts.sessionId = a.HERO;
        const out = real.call(this, opts);
        if (opts.sessionId === a.HERO && !a.sceneOwned) setTimeout(() => a.startLive(a.HERO, 0.3), 2500);
        return out;
      };
      // "Open in Apollo": the product asks Electron for a second window; the demo opens its Apollo panel, which is the same page at #apollo.
      if (typeof _sessionsWsOpenInApollo === 'function') {
        // eslint-disable-next-line no-global-assign
        _sessionsWsOpenInApollo = function demoOpenInApollo() {
          const id = window._sessionsWs && window._sessionsWs.activeId;
          if (!id) return;
          try { localStorage.setItem('orbit-apollo-open-session', JSON.stringify({ sessionId: id, at: Date.now() })); } catch { /* storage blocked */ }
          if (ui().openApollo) ui().openApollo();
        };
      }
    }
    const t = setInterval(() => { if (typeof enterSessionsMode === 'function' && document.readyState !== 'loading') { clearInterval(t); wrapEnter(); } }, 400);
    setTimeout(() => clearInterval(t), 60000);
  }
})();
