import { useEffect, useRef, useState } from 'react';
import { api, type MobileNode } from '../services/api';
import { Icon } from './mobile/Icon';
import { orbitTokens as OB } from './mobile/tokens';

export interface MachinePickerProps {
  selected?: MobileNode;
  onSelect: (node: MobileNode, tab?: string) => Promise<void>;
}

export default function NodeSwitcher({ selected, onSelect }: MachinePickerProps) {
  const [nodes, setNodes] = useState<MobileNode[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [relayConnected, setRelayConnected] = useState(true);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [incompatible, setIncompatible] = useState<string[]>([]);
  const [switchError, setSwitchError] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const generation = useRef(0);

  async function refresh() {
    const current = ++generation.current;
    setLoading(true);
    setIncompatible([]);
    setSwitchError('');
    setError('');
    try {
      const result = await api.getMobileNodes();
      if (current !== generation.current) return;
      setNodes(result.nodes);
      setRelayConnected(result.relayConnected);
      setDiscoveryError(result.discoveryError || null);
    } catch {
      if (current === generation.current) setError('Could not load machines. Try again.');
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    return () => { generation.current += 1; };
  }, []);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  const current = selected || nodes.find((node) => node.isLocal);
  return (
    <div ref={root} style={{ position: 'relative', minWidth: 0 }} onKeyDown={(event) => {
      if (event.key === 'Escape') {
        setOpen(false);
        root.current?.querySelector('button')?.focus();
      }
    }}>
      <button
        type="button"
        aria-label={`Switch machine, current: ${current?.nodeLabel || 'this machine'}`}
        aria-expanded={open}
        aria-controls="orbit-machine-picker"
        onClick={() => { setOpen(!open); if (!open) void refresh(); }}
        style={{ display: 'flex', alignItems: 'center', gap: 5, maxWidth: 180, minHeight: 44, padding: '0 6px', color: OB.text, fontFamily: OB.sans, fontSize: 12, background: OB.surface, border: `1px solid ${OB.border}`, borderRadius: 8 }}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{current?.nodeLabel || 'Machines'}</span>
        <Icon name="chevron_right" size={14} style={{ flexShrink: 0, transform: open ? 'rotate(-90deg)' : 'rotate(90deg)' }} />
      </button>
      {open && (
        <section id="orbit-machine-picker" aria-label="Switch machine" style={{ position: 'fixed', right: 14, top: 'calc(var(--orbit-safe-area-top, 0px) + 64px)', width: 'min(320px, calc(100vw - 28px))', maxHeight: '70dvh', overflowY: 'auto', padding: 12, border: `1px solid ${OB.border}`, borderRadius: 14, background: OB.bgRaised, boxShadow: OB.shadowCard, zIndex: 80 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <strong style={{ fontSize: 14, color: OB.textHi }}>Your machines</strong>
            <button type="button" onClick={() => void refresh()} disabled={loading} style={{ minHeight: 44, color: OB.blue, fontSize: 12 }}>Refresh</button>
          </div>
          {loading && <p role="status" style={{ color: OB.textMuted, fontSize: 12 }}>Checking machines…</p>}
          {error && <p role="alert" style={{ color: OB.red, fontSize: 12 }}>{error}</p>}
          {discoveryError && !loading && !error && <p role="status" style={{ color: OB.textMuted, fontSize: 12 }}>{discoveryError}</p>}
          {switchError && <p role="alert" style={{ color: OB.red, fontSize: 12 }}>{switchError}</p>}
          {nodes.map((node) => {
            const active = node.nodeId === current?.nodeId;
            const available = !switching && !active && !incompatible.includes(node.nodeId) && (node.isLocal || (!loading && !error && node.online && !!node.mobileUrl));
            const status = active ? 'Current machine' : !node.online ? 'Offline' : incompatible.includes(node.nodeId) ? 'Orbit update required' : !node.isLocal && !node.mobileUrl ? 'Mobile access unavailable' : 'Online';
            const content = <><span style={{ display: 'block', fontSize: 14, fontWeight: 600, overflowWrap: 'anywhere' }}>{node.nodeLabel}</span><span style={{ display: 'block', marginTop: 3, fontSize: 11, color: OB.textMuted }}>{node.platform === 'darwin' ? 'Mac' : node.platform === 'win32' ? 'Windows' : node.platform} · {status}</span></>;
            const style = { display: 'block', width: '100%', textAlign: 'left' as const, padding: '12px 10px', marginTop: 6, minHeight: 58, borderRadius: 8, border: `1px solid ${active ? OB.blue : OB.border}`, background: active ? OB.blueDim : OB.surface, color: OB.text, textDecoration: 'none' };
            return available
              ? <button key={node.nodeId} data-machine={node.nodeId} type="button" style={style} onClick={async () => {
                  setSwitchError('');
                  setSwitching(true);
                  try { await onSelect(node); setOpen(false); }
                  catch (err) {
                    if (err instanceof Error && err.name === 'IncompatibleMachine') setIncompatible(ids => [...ids, node.nodeId]);
                    setSwitchError(err instanceof Error ? err.message : 'Machine access unavailable.');
                  }
                  finally { setSwitching(false); }
                }}>{content}</button>
              : <div key={node.nodeId} aria-current={active ? 'true' : undefined} style={{ ...style, opacity: active ? 1 : 0.65 }}>{content}</div>;
          })}
          {!loading && !error && nodes.length <= 1 && <p style={{ color: OB.textMuted, fontSize: 12 }}>No other machines are connected. Open Orbit on your Mac or another PC and sign in to the same account.</p>}
          {!loading && !error && !relayConnected && <p style={{ color: OB.textMuted, fontSize: 12 }}>This machine is disconnected from your other machines.</p>}
          <p style={{ color: OB.textMuted, fontSize: 11, lineHeight: 1.5, marginTop: 12 }}>Pair this phone once. Choose an online machine on your Sivants account to open it here.</p>
        </section>
      )}
    </div>
  );
}
