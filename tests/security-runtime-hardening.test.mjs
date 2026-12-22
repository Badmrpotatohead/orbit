import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  pendingApprovals,
  settleApolloApprovalResponse,
} from '../electron/apollo-approval-registry.js';
import {
  formatCodexLoginNavigationForLog,
  isAllowedCodexLoginNavigation,
} from '../electron/codex-session-security.js';
import { resolveProjectTrashTarget } from '../electron/shell-path-security.js';

test('an Apollo approval response cannot win after its recorded expiry', () => {
  const requestId = 'expired-approval-fixture';
  let resolved = false;
  let rejection = null;
  const statuses = [];
  pendingApprovals.set(requestId, {
    requestId,
    status: 'pending',
    expiresAt: Date.now() - 1,
    resolve: () => { resolved = true; },
    reject: (reason) => { rejection = reason; },
  });

  const settled = settleApolloApprovalResponse({ requestId, decision: 'approve' }, {
    sendApprovalStatus: (status) => { statuses.push(status); return true; },
  });

  assert.equal(settled, false);
  assert.equal(resolved, false);
  assert.deepEqual(rejection, { timedOut: true, reason: 'approval_timeout' });
  assert.equal(statuses[0].status, 'expired');
  assert.equal(pendingApprovals.has(requestId), false);
});

test('Codex login navigation requires HTTPS and an exact approved host', () => {
  assert.equal(isAllowedCodexLoginNavigation('https://chatgpt.com/auth/login'), true);
  assert.equal(isAllowedCodexLoginNavigation('https://accounts.google.com/o/oauth2/auth'), true);
  assert.equal(isAllowedCodexLoginNavigation('http://chatgpt.com/auth/login'), false);
  assert.equal(isAllowedCodexLoginNavigation('https://chatgpt.com.attacker.invalid/'), false);
  assert.equal(isAllowedCodexLoginNavigation('javascript:alert(1)'), false);
});

test('Codex login navigation logs omit credentials, query strings, and fragments', async () => {
  assert.equal(
    formatCodexLoginNavigationForLog('https://user:password@chatgpt.com/auth/callback?code=secret#state'),
    'https://chatgpt.com/auth/callback',
  );
  assert.equal(formatCodexLoginNavigationForLog('javascript:secret'), '[invalid navigation URL]');

  const source = await readFile(new URL('../electron/codex-session.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /login nav: \$\{url\}/);
  assert.doesNotMatch(source, /login blocked (?:non-OpenAI navigation|new window): \$\{url\}/);
  assert.equal((source.match(/formatCodexLoginNavigationForLog\(url\)/g) || []).length, 3);
});

test('the Codex login window keeps web security and guards redirects and popups', async () => {
  const source = await readFile(new URL('../electron/codex-session.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /webSecurity\s*:\s*false/);
  assert.match(source, /\.on\('will-redirect', handleLoginNavigation\)/);
  assert.match(source, /setWindowOpenHandler/);
});

test('project trash targets reject traversal and symlinked parent escapes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-trash-root-'));
  const outside = await mkdtemp(join(tmpdir(), 'orbit-trash-outside-'));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'inside.txt'), 'inside');
  await writeFile(join(outside, 'outside.txt'), 'outside');

  assert.equal(await resolveProjectTrashTarget(root, 'src/inside.txt'), join(await realpath(root), 'src', 'inside.txt'));
  await assert.rejects(resolveProjectTrashTarget(root, '../outside.txt'), { code: 'TRASH_PATH_ESCAPE' });
  await symlink(outside, join(root, 'escape'));
  await assert.rejects(resolveProjectTrashTarget(root, 'escape/outside.txt'), { code: 'TRASH_PATH_ESCAPE' });
});

test('the trash IPC resolves a project-relative target in the main process', async () => {
  const [main, preload] = await Promise.all([
    readFile(new URL('../electron/main.js', import.meta.url), 'utf8'),
    readFile(new URL('../electron/preload.cjs', import.meta.url), 'utf8'),
  ]);
  assert.match(main, /resolveProjectTrashTarget\(project\.path, relativePath\)/);
  assert.match(preload, /trashItem:\s*\(project, relativePath\)/);
  assert.doesNotMatch(preload, /trashItem:\s*\(filePath\)/);
});

test('macOS icon generation invokes iconutil without a command shell', async () => {
  const source = await readFile(new URL('../electron/make-icon.mjs', import.meta.url), 'utf8');
  assert.match(source, /execFileSync\('iconutil', \['-c', 'icns', iconsetDir, '-o', icnsOut\]/);
  assert.doesNotMatch(source, /execSync\s*\(/);
});
