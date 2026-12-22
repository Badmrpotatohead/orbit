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
  const form = root.querySelector('[data-email-form]');
  const email = root.querySelector('[data-email-input]');
  const button = root.querySelector('[data-email-submit]');
  const label = root.querySelector('[data-submit-label]');
  const message = root.querySelector('[data-email-message]');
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

  root.querySelector('[data-source-link]')?.addEventListener('click', () => window.posthog?.capture('source_viewed', {
    source: root.dataset.downloadSource,
    ...attribution,
  }));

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
      // Event name kept from the invite era so signup history stays one series.
      window.posthog?.capture('invite_requested', {
        outcome: payload.alreadyActive ? 'already_active' : payload.resent ? 'resent' : 'sent',
        source: root.dataset.downloadSource || 'homepage',
        ...attribution,
      });
      setMessage(payload.alreadyActive ? copyText.active : copyText.requested, 'success');
      downloads.dataset.signupComplete = 'true';
      if (platform === 'mobile') {
        setMessage(payload.alreadyActive
          ? copyText.mobileActive
          : copyText.mobileRequested, 'success');
      }
      form.hidden = true;
      message.focus();
    } catch (error) {
      window.posthog?.captureException(error, { source: 'homepage' });
      setMessage(copyText.networkError, 'error');
    } finally {
      button.disabled = false;
      label.textContent = idleLabel;
    }
  });
}
