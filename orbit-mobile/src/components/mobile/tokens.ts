import type { CSSProperties } from 'react';

export const orbitTokens = {
  bg: 'var(--orbit-bg)',
  bgRaised: 'var(--orbit-bgRaised)',
  surface: 'var(--orbit-surface)',
  surfaceHi: 'var(--orbit-surfaceHi)',
  surfaceLo: 'var(--orbit-surfaceLo)',
  border: 'var(--orbit-border)',
  borderHi: 'var(--orbit-borderHi)',
  textHi: 'var(--orbit-textHi)',
  text: 'var(--orbit-text)',
  textMuted: 'var(--orbit-textMuted)',
  textDim: 'var(--orbit-textDim)',
  amber: 'var(--orbit-amber)',
  amberHi: 'var(--orbit-amberHi)',
  amberDim: 'var(--orbit-amberDim)',
  amberSoft: 'var(--orbit-amberSoft)',
  amberLine: 'var(--orbit-amberLine)',
  blue: 'var(--orbit-blue)',
  blueDim: 'var(--orbit-blueDim)',
  green: 'var(--orbit-green)',
  greenDim: 'var(--orbit-greenDim)',
  red: 'var(--orbit-red)',
  redDim: 'var(--orbit-redDim)',
  yellow: 'var(--orbit-yellow)',
  yellowDim: 'var(--orbit-yellowDim)',
  purple: 'var(--orbit-purple)',
  purpleDim: 'var(--orbit-purpleDim)',
  orange: 'var(--orbit-orange)',
  sans: "'Geist', ui-sans-serif, system-ui, sans-serif",
  mono: "'Geist Mono', ui-monospace, 'JetBrains Mono', monospace",
  shadowCard:
    '0 1px 0 rgba(255,255,255,0.6), 0 8px 24px rgba(60,40,15,0.10), 0 0 0 1px rgba(60,40,15,0.06)',
  shadowSheet: '0 -8px 32px rgba(60,40,15,0.18), 0 -1px 0 rgba(255,255,255,0.6) inset',
} as const;

export const mobileFontStyle: CSSProperties = {
  fontFamily: orbitTokens.sans,
};
