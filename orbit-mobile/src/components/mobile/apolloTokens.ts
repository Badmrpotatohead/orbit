export const apolloMobileTokens = {
  bg: 'var(--apollo-bg)',
  surfaceContainer: 'var(--apollo-surfaceContainer)',
  surfaceHigh: 'var(--apollo-surfaceHigh)',
  surfaceHighest: 'var(--apollo-surfaceHighest)',
  onSurface: 'var(--apollo-onSurface)',
  onSurfaceVariant: 'var(--apollo-onSurfaceVariant)',
  onSurfaceMuted: 'var(--apollo-onSurfaceMuted)',
  textDim: 'var(--apollo-textDim)',
  outline: 'var(--apollo-outline)',
  outlineVariant: 'var(--apollo-outlineVariant)',
  outlineFaint: 'var(--apollo-outlineFaint)',
  primary: 'var(--apollo-primary)',
  primaryContainer: 'var(--apollo-primaryContainer)',
  onPrimaryContainer: 'var(--apollo-onPrimaryContainer)',
  inversePrimary: 'var(--apollo-inversePrimary)',
  glow: 'var(--apollo-glow)',
  tertiary: 'var(--apollo-tertiary)',
  error: 'var(--apollo-error)',
  errorContainer: 'var(--apollo-errorContainer)',
  msgBg: 'var(--apollo-msgBg)',
  sidebarBg: 'var(--apollo-sidebarBg)',
  sans: "'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif",
  mono: "'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, monospace",
} as const;

export function getApolloTabAccent() {
  return apolloMobileTokens.primary;
}
