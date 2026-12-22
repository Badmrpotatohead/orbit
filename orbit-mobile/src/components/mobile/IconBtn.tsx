import { Icon, type MobileIconName } from './Icon';
import { orbitTokens } from './tokens';

interface IconBtnProps {
  icon: MobileIconName;
  label: string;
  badge?: boolean;
  color?: string;
  size?: number;
  onClick?: () => void;
}

export function IconBtn({ icon, label, badge = false, color = orbitTokens.textHi, size = 20, onClick }: IconBtnProps) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      style={{
        width: 36,
        height: 36,
        borderRadius: 10,
        background: 'transparent',
        border: 'none',
        color,
        display: 'grid',
        placeItems: 'center',
        position: 'relative',
        cursor: 'pointer',
        padding: 0,
      }}
    >
      <Icon name={icon} size={size} />
      {badge && (
        <span
          style={{
            position: 'absolute',
            top: 4,
            right: 5,
            width: 7,
            height: 7,
            borderRadius: 999,
            background: orbitTokens.red,
            boxShadow: `0 0 0 1.5px ${orbitTokens.bgRaised}`,
          }}
        />
      )}
    </button>
  );
}
