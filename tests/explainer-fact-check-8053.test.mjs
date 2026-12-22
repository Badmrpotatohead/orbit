// #8053 - small product bugs found while fact-checking the explainer videos.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { resolveSigningEnv, signingPlatformFor } from '../src/modules/build-runner.js';
import { apolloHeaderSubtitle, apolloModelLabel } from '../orbit-mobile/src/services/apolloModelLabel.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const benchmark = read('src/modules/benchmark-mode.js');
const dashboard = read('src/dashboard.html');
const mobileChat = read('orbit-mobile/src/components/Chat.tsx');
const mobileCss = read('orbit-mobile/src/index.css');

function extractFunctionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`Could not extract ${name}`);
}

test('benchmark weights note matches the pick rule: only a confirmed secret removes a run', () => {
  assert.doesNotMatch(benchmark, /a confirmed secret or a false "done"\s+disqualifies/);
  const notes = benchmark.match(/a confirmed leaked secret removes a run from the\s+automatic pick[\s\S]{0,160}?false "done" is flagged red but the run\s+stays eligible/g) || [];
  assert.equal(notes.length, 2, 'both the builder and the viewer weight notes are corrected');
  // The scoring rule itself is unchanged: eligibility excludes only confirmed disqualifying secrets.
  assert.match(benchmark, /const eligible = VD\.models\.filter\(\(m\) => !\(m\.sec && m\.sec\.tier === 'confirmed' && m\.sec\.disqualify\)\);/);
});

test('Completions integrity tile and filter tab no longer read "Unverified"', () => {
  const context = { console };
  vm.createContext(context);
  vm.runInContext(`
    function _compParseDate(value) { return value ? new Date(value) : null; }
    function _compVerdict(entry) {
      const state = entry.terminalReason && entry.terminalReason.state;
      return { state: state === 'SHIPPED' ? 'VERIFIED' : 'UNVERIFIED' };
    }
    ${extractFunctionSource(dashboard, '_compHeroStats')}
  `, context);
  const stats = context._compHeroStats([
    { date: '2026-10-06', terminalReason: { state: 'SHIPPED' }, verificationStatus: 'pending' },
    { date: '2026-10-06', terminalReason: { state: 'COMPLETED_UNVERIFIED' }, verificationStatus: 'pending' },
  ], 'orbit');
  const labels = Array.from(stats, (stat) => stat.label);
  assert.ok(labels.includes('Integrity unconfirmed'));
  assert.ok(labels.includes('Verification pending'));
  assert.equal(labels.filter((label) => /unverified/i.test(label)).length, 0);
  assert.equal(stats.find((stat) => stat.label === 'Integrity unconfirmed').value, '1');
  assert.match(dashboard, /id="pd-vf-unverified-\$\{domId\}"\s*class="bold-completions-__chip">Integrity unconfirmed<\/button>/);
});

test('PWA Apollo header names the server-reported model, never a hard-coded one', () => {
  assert.equal(apolloModelLabel('gpt-6-luna'), 'GPT-6 Luna');
  assert.equal(apolloModelLabel('gpt-7-sol'), 'GPT-7 Sol');
  assert.equal(apolloModelLabel('claude-haiku-4-5'), 'claude-haiku-4-5');
  assert.equal(apolloModelLabel(''), null);
  assert.equal(apolloModelLabel(undefined), null);
  assert.equal(apolloHeaderSubtitle('gpt-6-luna'), 'Apollo · GPT-6 Luna · Included with Sivants');
  assert.equal(apolloHeaderSubtitle(null), 'Apollo · Included with Sivants');
  assert.doesNotMatch(mobileChat, /GPT-\d+(?:\.\d+)? Luna/);
  assert.match(mobileChat, /if \(chunk\.type === 'done'\) \{[\s\S]{0,260}?typeof chunk\.model === 'string'[\s\S]{0,120}?setReportedApolloModel\(reported\)/);
});

test('PWA "New session" / "New chat" button uses a legible on-container text colour', () => {
  const style = mobileChat.slice(mobileChat.indexOf('const drawerNewStyle = {'));
  const body = style.slice(0, style.indexOf('} as const;'));
  assert.match(body, /background: AP\.primaryContainer,/);
  assert.match(body, /color: AP\.onPrimaryContainer,/);
  assert.doesNotMatch(body, /color: AP\.primary,/);
  assert.equal((mobileCss.match(/--apollo-onPrimaryContainer:/g) || []).length, 2, 'light and dark themes both define it');
});

test('Sivants Studio naming on the workspace tooltip and docs reference page', () => {
  assert.doesNotMatch(dashboard, /title="Image Studio workspace/);
  assert.match(dashboard, /title="Sivants Studio workspace &mdash; image, video, icon, and world creation"/);
  assert.match(dashboard, /title="What is Sivants Studio\?" aria-label="What is Sivants Studio\?"/);
  assert.match(read('landing/orbit-docs/src/content/docs/reference/image-studio.md'), /^---\r?\ntitle: Sivants Studio\r?\n/);
  assert.match(read('landing/orbit-docs/astro.config.mjs'), /\{ label: 'Sivants Studio', slug: 'reference\/image-studio' \}/);
});

test('Dispatch: a mobile target selects its iOS/Android signing env, host signing stays the fallback', () => {
  const vault = (name) => ({ 'android-entry': 'android-value', 'ios-entry': 'ios-value', 'win-entry': 'win-value' }[name]);
  const config = {
    signing: {
      win: { env: { WIN_SIGNING_REF: 'win-entry' } },
      android: { env: { ANDROID_SIGNING_REF: 'android-entry' } },
      ios: { env: { IOS_SIGNING_REF: { vault: 'ios-entry' } } },
    },
  };
  // release-detect proposes Capacitor Android targets on the 'win' host and iOS on 'mac'.
  const androidOnWin = { platform: 'win', kind: 'aab' };
  const apkOnWin = { platform: 'win', kind: 'apk' };
  const iosOnMac = { platform: 'mac', kind: 'ipa' };
  const winInstaller = { platform: 'win', kind: 'exe' };

  assert.equal(signingPlatformFor(androidOnWin, config), 'android');
  assert.equal(signingPlatformFor(apkOnWin, config), 'android');
  assert.equal(signingPlatformFor(iosOnMac, config), 'ios');
  assert.equal(signingPlatformFor(winInstaller, config), 'win');

  assert.deepEqual(resolveSigningEnv({ targetConfig: androidOnWin, config, getSecretFn: vault }).env, { ANDROID_SIGNING_REF: 'android-value' });
  assert.deepEqual(resolveSigningEnv({ targetConfig: iosOnMac, config, getSecretFn: vault }).env, { IOS_SIGNING_REF: 'ios-value' });
  assert.deepEqual(resolveSigningEnv({ targetConfig: winInstaller, config, getSecretFn: vault }).env, { WIN_SIGNING_REF: 'win-value' });

  // No mobile row configured: the existing host-keyed config keeps working.
  const hostOnly = { signing: { win: { env: { WIN_SIGNING_REF: 'win-entry' } } } };
  assert.equal(signingPlatformFor(androidOnWin, hostOnly), 'win');
  assert.deepEqual(resolveSigningEnv({ targetConfig: androidOnWin, config: hostOnly, getSecretFn: vault }).env, { WIN_SIGNING_REF: 'win-value' });
  // A target already declared on the mobile platform reads that block directly.
  assert.equal(signingPlatformFor({ platform: 'android', kind: 'aab' }, config), 'android');
});
