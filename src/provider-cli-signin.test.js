import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkProviderCliSignIn,
  frameShowsProviderSignIn,
  interpretProviderCliStatus,
  isProviderCliSignedOut,
  markProviderCliSignedIn,
  markProviderCliSignedOut,
  providerCliSignInSnapshot,
  _resetProviderCliSignInStateForTests,
} from './provider-cli-signin.js';

beforeEach(() => _resetProviderCliSignInStateForTests());

test('claude auth status JSON decides signed in or out', () => {
  const out = JSON.stringify({ loggedIn: false, authMethod: 'none' }, null, 2);
  assert.equal(interpretProviderCliStatus('claude', { code: 1, stdout: out }), 'signed_out');
  const inn = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' });
  assert.equal(interpretProviderCliStatus('claude', { code: 0, stdout: inn }), 'signed_in');
  assert.equal(interpretProviderCliStatus('claude', { code: 1, stdout: 'boom' }), 'unknown');
});

test('codex login status text decides signed in or out', () => {
  assert.equal(interpretProviderCliStatus('codex', { code: 0, stdout: 'Logged in using ChatGPT' }), 'signed_in');
  assert.equal(interpretProviderCliStatus('codex', { code: 1, stderr: 'Not logged in' }), 'signed_out');
  assert.equal(interpretProviderCliStatus('codex', { code: 2, stderr: 'unknown subcommand' }), 'unknown');
});

test('providers without a status command are unknown', () => {
  assert.equal(interpretProviderCliStatus('grok', { code: 0, stdout: 'Logged in' }), 'unknown');
  assert.equal(interpretProviderCliStatus('antigravity', { code: 0, stdout: '' }), 'unknown');
});

test('sign-in screens are recognised and empty frames are not', () => {
  assert.equal(frameShowsProviderSignIn('claude', 'Select login method:\n 1. Claude account'), true);
  assert.equal(frameShowsProviderSignIn('claude', "Browser didn't open? Use the url below"), true);
  assert.equal(frameShowsProviderSignIn('claude', '> /usage\n Current session 12% used'), false);
  assert.equal(frameShowsProviderSignIn('antigravity', 'Signing in...'), true);
  assert.equal(frameShowsProviderSignIn('grok', ''), false);
});

test('signed-out record keeps its start time and clears on sign-in', () => {
  const first = markProviderCliSignedOut('claude', { now: 1000 });
  assert.equal(first.changed, true);
  const again = markProviderCliSignedOut('claude', { now: 5000 });
  assert.equal(again.changed, false);
  assert.equal(again.since, 1000);
  assert.equal(isProviderCliSignedOut('claude'), true);
  const snap = providerCliSignInSnapshot();
  assert.equal(snap.claude.signedOut, true);
  assert.deepEqual(snap.claude.signInCommand, ['auth', 'login']);
  const back = markProviderCliSignedIn('claude', { now: 9000 });
  assert.equal(back.changed, true);
  assert.equal(isProviderCliSignedOut('claude'), false);
});

test('checkProviderCliSignIn reads a non-zero exit as signed out', async () => {
  const calls = [];
  const execFile = async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const err = new Error('exit 1');
    err.code = 1;
    err.stdout = '{"loggedIn": false}';
    err.stderr = '';
    throw err;
  };
  const result = await checkProviderCliSignIn('claude', { bin: 'claude.exe', execFile });
  assert.equal(result.state, 'signed_out');
  assert.equal(result.changed, true);
  assert.deepEqual(calls[0].args, ['auth', 'status']);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(isProviderCliSignedOut('claude'), true);
});

test('checkProviderCliSignIn treats a timeout as unknown and leaves state alone', async () => {
  const execFile = async () => {
    const err = new Error('timed out');
    err.killed = true;
    err.signal = 'SIGTERM';
    throw err;
  };
  const result = await checkProviderCliSignIn('codex', { bin: 'codex.exe', execFile, prefixArgs: [] });
  assert.equal(result.state, 'unknown');
  assert.equal(isProviderCliSignedOut('codex'), false);
});

test('checkProviderCliSignIn passes prefix args for a node entry', async () => {
  let seen;
  const execFile = async (bin, args) => { seen = { bin, args }; return { stdout: 'Logged in using ChatGPT', stderr: '' }; };
  const result = await checkProviderCliSignIn('codex', { bin: 'node.exe', prefixArgs: ['codex.js'], execFile });
  assert.equal(result.state, 'signed_in');
  assert.deepEqual(seen.args, ['codex.js', 'login', 'status']);
});
