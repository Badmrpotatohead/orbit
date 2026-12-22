const LOGIN_ALLOWED_HOSTS = new Set(['openai.com', 'chatgpt.com', 'auth.openai.com', 'accounts.google.com']);

export function formatCodexLoginNavigationForLog(urlString) {
  try {
    const url = new URL(urlString);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '[invalid navigation URL]';
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return '[invalid navigation URL]';
  }
}

export function isAllowedCodexLoginNavigation(urlString) {
  try {
    const url = new URL(urlString);
    return url.protocol === 'https:' && LOGIN_ALLOWED_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}
