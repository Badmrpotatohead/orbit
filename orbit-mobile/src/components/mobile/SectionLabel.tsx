import type { ReactNode } from 'react';
import { orbitTokens } from './tokens';

interface SectionLabelProps {
  children: ReactNode;
  trailing?: ReactNode;
}

export function SectionLabel({ children, trailing }: SectionLabelProps) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '14px 16px 6px',
        fontFamily: orbitTokens.sans,
      }}
    >
      <span style={{ width: 5, height: 5, borderRadius: 999, background: orbitTokens.amber, flexShrink: 0 }} />
      <span
        style={{
          fontSize: 10.5,
          fontWeight: 700,
          color: orbitTokens.textMuted,
          textTransform: 'uppercase',
          letterSpacing: 1.2,
        }}
      >
        {children}
      </span>
      {trailing && <span style={{ marginLeft: 'auto' }}>{trailing}</span>}
    </div>
  );
}
