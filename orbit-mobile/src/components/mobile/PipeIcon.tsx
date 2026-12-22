import { orbitTokens } from './tokens';

interface PipeIconProps {
  size?: number;
  on?: boolean;
  badge?: number | string | null;
  badgeBg?: string;
}

export function PipeIcon({ size = 22, on = false, badge, badgeBg = orbitTokens.red }: PipeIconProps) {
  const rim = on ? '#2C6940' : orbitTokens.green;
  const body = on ? orbitTokens.green : '#4FA070';
  const badgeLabel = typeof badge === 'number' && badge > 9 ? '9+' : badge;

  return (
    <span
      style={{
        position: 'relative',
        width: size,
        height: size,
        display: 'inline-grid',
        placeItems: 'center',
        flexShrink: 0,
      }}
    >
      <svg width={size} height={size} viewBox="0 0 24 24" style={{ display: 'block' }} aria-hidden="true">
        <rect x="6" y="10" width="12" height="12" rx="1.4" fill={body} />
        <rect x="3.5" y="6" width="17" height="5.4" rx="1.5" fill={rim} />
        <rect x="6" y="11" width="12" height="1" fill="rgba(0,0,0,0.10)" />
        <rect x="5" y="7.2" width="2.4" height="3" rx="0.7" fill="rgba(255,255,255,0.32)" />
        <rect x="7.5" y="12.5" width="1.6" height="5.5" rx="0.6" fill="rgba(255,255,255,0.22)" />
      </svg>
      {badgeLabel != null && (
        <span
          style={{
            position: 'absolute',
            top: -3,
            right: -4,
            minWidth: 14,
            height: 14,
            padding: '0 3.5px',
            borderRadius: 999,
            background: badgeBg,
            color: '#fff',
            fontFamily: orbitTokens.mono,
            fontSize: 9,
            fontWeight: 700,
            display: 'grid',
            placeItems: 'center',
            boxShadow: `0 0 0 2px ${orbitTokens.bg}`,
          }}
        >
          {badgeLabel}
        </span>
      )}
    </span>
  );
}
