import { orbitTokens } from './tokens';

export interface ChipItem {
  id: string;
  label: string;
  count?: number | string;
}

interface ChipRowProps {
  items: ChipItem[];
  active: string;
  onChange?: (id: string) => void;
}

export function ChipRow({ items, active, onChange }: ChipRowProps) {
  return (
    <div
      style={{
        display: 'flex',
        gap: 6,
        padding: '10px 14px 4px',
        overflowX: 'auto',
        scrollbarWidth: 'none',
        fontFamily: orbitTokens.sans,
      }}
    >
      {items.map((item) => {
        const on = item.id === active;

        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onChange?.(item.id)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '7px 11px',
              borderRadius: 999,
              background: on ? orbitTokens.amberDim : orbitTokens.surface,
              border: `1px solid ${on ? orbitTokens.amberLine : orbitTokens.border}`,
              color: on ? orbitTokens.amberHi : orbitTokens.text,
              fontSize: 12.5,
              fontWeight: on ? 600 : 500,
              fontFamily: orbitTokens.sans,
              whiteSpace: 'nowrap',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            {item.label}
            {item.count != null && (
              <span
                style={{
                  fontFamily: orbitTokens.mono,
                  fontSize: 10.5,
                  color: on ? orbitTokens.amberHi : orbitTokens.textMuted,
                  fontWeight: 600,
                }}
              >
                {item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
