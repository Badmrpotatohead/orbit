import { Icon, type MobileIconName } from './Icon';
import { PipeIcon } from './PipeIcon';
import { getApolloTabAccent } from './apolloTokens';
import { orbitTokens } from './tokens';

export type TabId = 'pipeline' | 'projects' | 'captures' | 'cli' | 'apollo';

interface TabBarProps {
  active: TabId;
  onChange: (tab: TabId) => void;
  live?: boolean;
  pendingCount?: number;
}

type TabItem =
  | { id: TabId; label: string; icon: 'pipe'; apollo?: false }
  | { id: TabId; label: string; icon: MobileIconName; apollo?: boolean };

const tabs: TabItem[] = [
  { id: 'pipeline', label: 'Pipeline', icon: 'pipe' },
  { id: 'projects', label: 'Projects', icon: 'folder_open' },
  { id: 'captures', label: 'Captures', icon: 'camera' },
  { id: 'cli', label: 'CLI', icon: 'terminal' },
  { id: 'apollo', label: 'Apollo', icon: 'rocket_launch', apollo: true },
];

export function TabBar({ active, onChange, live = false, pendingCount }: TabBarProps) {
  return (
    <nav
      aria-label="Primary"
      style={{
        flexShrink: 0,
        background: 'rgba(245,240,232,0.92)',
        backdropFilter: 'blur(16px) saturate(180%)',
        WebkitBackdropFilter: 'blur(16px) saturate(180%)',
        borderTop: `1px solid ${orbitTokens.border}`,
        display: 'flex',
        padding: '6px 2px 2px',
        paddingBottom: 'calc(var(--orbit-safe-area-bottom, 0px) + 2px)',
        gap: 0,
        fontFamily: orbitTokens.sans,
      }}
    >
      {tabs.map((tab) => {
        const on = tab.id === active;
        const accent = tab.apollo ? getApolloTabAccent() : orbitTokens.amber;
        const liveDot = live && tab.id === 'pipeline' && !on;

        return (
          <button
            key={tab.id}
            type="button"
            aria-current={on ? 'page' : undefined}
            onClick={() => onChange(tab.id)}
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 2,
              padding: '6px 0 2px',
              minWidth: 44,
              minHeight: 44,
              background: 'transparent',
              border: 'none',
              cursor: 'pointer',
              position: 'relative',
              fontFamily: orbitTokens.sans,
            }}
          >
            <span
              style={{
                position: 'relative',
                width: 34,
                height: 30,
                display: 'grid',
                placeItems: 'center',
                borderRadius: 8,
                background: on ? (tab.apollo ? 'rgba(141,75,0,0.10)' : orbitTokens.amberDim) : 'transparent',
                color: on ? accent : orbitTokens.textMuted,
              }}
            >
              {tab.icon === 'pipe' ? (
                <PipeIcon size={22} on={on} badge={pendingCount && pendingCount > 0 ? pendingCount : null} />
              ) : (
                <Icon name={tab.icon} size={22} filled={on} />
              )}
              {liveDot && (
                <span
                  style={{
                    position: 'absolute',
                    top: -1,
                    right: 0,
                    width: 8,
                    height: 8,
                    borderRadius: 999,
                    background: orbitTokens.green,
                    boxShadow: `0 0 0 2px ${orbitTokens.bg}, 0 0 0 3.5px ${orbitTokens.greenDim}`,
                  }}
                />
              )}
            </span>
            <span
              style={{
                fontSize: 10,
                fontWeight: on ? 600 : 500,
                color: on ? accent : orbitTokens.textMuted,
              }}
            >
              {tab.label}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

export default TabBar;
