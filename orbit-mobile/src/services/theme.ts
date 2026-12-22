export type MobileTheme = 'light' | 'dark' | 'auto';
export const THEME_EVENT = 'orbit:theme-changed';

export function readTheme(): MobileTheme {
  try {
    const value = localStorage.getItem('orbit-theme');
    return value === 'dark' || value === 'light' ? value : 'auto';
  } catch { return 'auto'; }
}

export function applyTheme(theme = readTheme()) {
  const dark = theme === 'dark' || (theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
}

export function watchTheme() {
  const query = window.matchMedia('(prefers-color-scheme: dark)');
  const update = () => applyTheme();
  update();
  query.addEventListener('change', update);
  window.addEventListener('storage', update);
  window.addEventListener(THEME_EVENT, update);
  return () => {
    query.removeEventListener('change', update);
    window.removeEventListener('storage', update);
    window.removeEventListener(THEME_EVENT, update);
  };
}
