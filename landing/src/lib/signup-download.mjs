import { signupCopy as copyText } from '../content/start-copy.mjs';
import { captureAttribution, attachAttribution } from './start-attribution.mjs';

export function detectPlatform(navigator) {
  const ua = navigator.userAgent || '';
  const platform = navigator.userAgentData?.platform || navigator.platform || '';
  if (navigator.userAgentData?.mobile || /Android|iOS/i.test(platform) || /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
    || (/Mac/i.test(platform) && navigator.maxTouchPoints > 1)) return 'mobile';
  return /Mac/i.test(platform + ua) ? 'mac' : 'windows';
}

export function initSignupDownload(root, { window, navigator, fetch }) {
  const platform = detectPlatform(navigator);
  window.document.documentElement.dataset.orbitPlatform = platform;
  const form = root.querySelector('[data-invite-form]');
  const email = root.querySelector('[data-invite-email]');
  const button = root.querySelector('[data-invite-submit]');
  const label = root.querySelector('[data-submit-label]');
  const message = root.querySelector('[data-invite-message]');
  const result = root.querySelector('[data-invite-result]');
  const code = root.querySelector('[data-invite-code]');
  const copy = root.querySelector('[data-invite-copy]');
  const downloads = root.querySelector('[data-downloads]');
  const setMessage = (text, state = '') => {
    message.textContent = text;
    message.dataset.state = state;
    message.hidden = !text;
  };
  const attribution = captureAttribution(window);
  attachAttribution(form, attribution);
  const idleLabel = platform === 'mobile' ? copyText.mobileSubmit : copyText.submit;
  label.textContent = idleLabel;

  // Preserve the original query strings, including duplicate and custom utm_ keys.
  const utmQuery = window.location.search.slice(1).split('&').filter((entry) => {
    try { return decodeURIComponent(entry.split('=')[0]).startsWith('utm_'); }
    catch { return false; }
  }).join('&');
  window.document.querySelectorAll('a[data-preserve-utm]').forEach((link) => {
    if (utmQuery) {
      const url = new URL(link.href);
      url.search += `${url.search ? '&' : '?'}${utmQuery}`;
      link.href = url.href;
    }
  });

  root.querySelectorAll('[data-download-platform]').forEach((link) => {
    link.addEventListener('click', () => window.posthog?.capture('installer_downloaded', {
      platform: link.dataset.downloadPlatform === 'mac' ? 'macos' : 'windows',
      version: root.dataset.version || 'latest',
      source: root.dataset.downloadSource,
      ...attribution,
    }));
  });

  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
      copy.textContent = copyText.copied;
    } catch {
      copy.textContent = copyText.copyFallback;
      const selection = window.getSelection();
      const range = window.document.createRange();
      range.selectNodeContents(code);
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!email.checkValidity()) { email.reportValidity(); setMessage(copyText.invalid, 'error'); return; }
    button.disabled = true;
    label.textContent = copyText.sending;
    setMessage('');
    try {
      const response = await fetch(`https://api.sivants.com/api/orbit/waitlist/join${utmQuery ? `?${utmQuery}` : ''}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email: email.value.trim(), ...attribution }),
      });
      const text = await response.text();
      let payload;
      try { payload = text ? JSON.parse(text) : {}; } catch { payload = {}; }
      if (!response.ok) {
        if (response.status === 400 || payload.error === 'invalid_email') {
          setMessage(copyText.invalid, 'error'); email.focus();
        } else if (response.status === 429) {
          setMessage(copyText.limited, 'error');
        } else setMessage(copyText.sendError, 'error');
        return;
      }
      window.posthog?.capture('invite_requested', {
        outcome: payload.alreadyActive ? 'already_active' : payload.resent ? 'resent' : 'sent',
        source: root.dataset.downloadSource || 'homepage_invite',
        ...attribution,
      });
      // The invite service owns code issuance and the backup email. Never mint a
      // local code or put a code into a public installer URL or analytics event.
      const inviteCode = payload.inviteCode;
      if (typeof inviteCode === 'string' && inviteCode.trim()) {
        code.textContent = inviteCode;
        result.hidden = false;
        setMessage(copyText.ready, 'success');
      } else if (payload.alreadyActive) {
        setMessage(copyText.active, 'success');
      } else {
        setMessage(copyText.requested, 'success');
      }
      downloads.dataset.signupComplete = 'true';
      if (platform === 'mobile') {
        setMessage(payload.alreadyActive
          ? copyText.mobileActive
          : copyText.mobileRequested, 'success');
      }
      form.hidden = true;
      message.focus();
    } catch (error) {
      window.posthog?.captureException(error, { source: 'homepage_invite' });
      setMessage(copyText.networkError, 'error');
    } finally {
      button.disabled = false;
      label.textContent = idleLabel;
    }
  });
}
