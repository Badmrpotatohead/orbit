import { Icon, type MobileIconName } from './Icon';
import { orbitTokens } from './tokens';

export type MobileStatus = 'pending' | 'running' | 'completed' | 'integrated' | 'failed' | 'review';

const statusMap: Record<
  MobileStatus,
  { color: string; bg: string; border: string; label: string; dot?: boolean; icon?: MobileIconName }
> = {
  pending: {
    color: orbitTokens.amber,
    bg: orbitTokens.amberDim,
    border: orbitTokens.amberLine,
    label: 'Pending',
    dot: true,
  },
  running: {
    color: orbitTokens.green,
    bg: orbitTokens.greenDim,
    border: 'rgba(58,135,88,0.30)',
    label: 'Running',
    dot: true,
  },
  completed: {
    color: orbitTokens.green,
    bg: orbitTokens.greenDim,
    border: 'rgba(58,135,88,0.30)',
    label: 'Completed',
  },
  integrated: {
    color: orbitTokens.green,
    bg: orbitTokens.greenDim,
    border: 'rgba(58,135,88,0.30)',
    label: 'Integrated · awaiting publish',
  },
  failed: {
    color: orbitTokens.red,
    bg: orbitTokens.redDim,
    border: 'rgba(178,58,58,0.30)',
    label: 'Failed',
    icon: 'x',
  },
  review: {
    color: orbitTokens.purple,
    bg: orbitTokens.purpleDim,
    border: 'rgba(124,74,142,0.30)',
    label: 'Review',
    icon: 'rate_review',
  },
};

interface StatusPillProps {
  status: MobileStatus;
}

let statusPulseInjected = false;

function ensureStatusPulseKeyframes(): void {
  if (statusPulseInjected || typeof document === 'undefined') return;
  const style = document.createElement('style');
  style.textContent = '@keyframes ob-status-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }';
  document.head.appendChild(style);
  statusPulseInjected = true;
}

export function StatusPill({ status }: StatusPillProps) {
  ensureStatusPulseKeyframes();
  const spec = statusMap[status];
  const dotAnimation = status === 'pending'
    ? 'ob-status-pulse 1.4s ease-in-out infinite'
    : status === 'running'
      ? 'ob-status-pulse 0.9s ease-in-out infinite'
      : undefined;

  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        padding: '3px 8px 3px 7px',
        borderRadius: 999,
        background: spec.bg,
        border: `1px solid ${spec.border}`,
        color: spec.color,
        fontSize: 10.5,
        fontWeight: 600,
        letterSpacing: 0.2,
        fontFamily: orbitTokens.sans,
      }}
    >
      {spec.icon && <Icon name={spec.icon} size={11} />}
      {spec.dot && (
        <span
          style={{
            width: 6,
            height: 6,
            borderRadius: 999,
            background: spec.color,
            boxShadow: `0 0 0 2.5px ${spec.bg}`,
            animation: dotAnimation,
          }}
        />
      )}
      {spec.label}
    </span>
  );
}
