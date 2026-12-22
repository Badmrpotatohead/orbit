export function savedPairing(storage, cookies) {
  const stored = storage.getItem('orbit-token');
  if (stored) return stored;
  const match = cookies.cookie.match(/(?:^|;\s*)orbit-token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function openPairing(urlToken, storage, cookies) {
  const token = urlToken || savedPairing(storage, cookies);
  if (token) storage.setItem('orbit-token', token);
  if (urlToken) cookies.cookie = 'orbit-token=' + encodeURIComponent(urlToken) + '; path=/; max-age=31536000; SameSite=Strict';
  return token;
}
