import type { ReactNode } from 'react';
import { orbitTokens } from './tokens';

interface TopBarProps {
  title: string;
  subtitle?: string;
  leading?: ReactNode;
  actions?: ReactNode;
  raised?: boolean;
}

export function TopBar({ title, subtitle, leading, actions, raised = true }: TopBarProps) {
  return (
    <header
      style={{
        flexShrink: 0,
        padding: '8px 14px 10px',
        paddingTop: 'calc(var(--orbit-safe-area-top, 0px) + 8px)',
        background: raised ? orbitTokens.bgRaised : orbitTokens.bg,
        borderBottom: `1px solid ${orbitTokens.border}`,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        minHeight: 48,
        fontFamily: orbitTokens.sans,
      }}
    >
      {leading}
      <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 }}>
        <span
          style={{
            fontSize: 17,
            fontWeight: 700,
            color: orbitTokens.textHi,
            lineHeight: 1.15,
          }}
        >
          {title}
        </span>
        {subtitle && (
          <span
            style={{
              fontFamily: orbitTokens.mono,
              fontSize: 10.5,
              color: orbitTokens.textMuted,
              marginTop: 2,
              letterSpacing: 0.1,
            }}
          >
            {subtitle}
          </span>
        )}
      </div>
      {actions && <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>{actions}</div>}
    </header>
  );
}
