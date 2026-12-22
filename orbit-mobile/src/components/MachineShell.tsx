import { useEffect, useRef, useState } from 'react';
import App from '../App';
import { api, ApiHttpError, type MobileNode } from '../services/api';
import NodeSwitcher from './NodeSwitcher';
import { orbitTokens as OB } from './mobile/tokens';

type Target = Awaited<ReturnType<typeof api.switchMachine>> & { node: MobileNode };

export default function MachineShell() {
  const [target, setTarget] = useState<Target | null>(null);
  const [status, setStatus] = useState('');
  const tab = useRef<string | undefined>(undefined);
  const frame = useRef<HTMLIFrameElement>(null);
  async function select(node: MobileNode, currentTab?: string) {
    if (currentTab) tab.current = currentTab;
    if (node.isLocal) { setTarget(null); return; }
    try {
      const grant = await api.switchMachine(node.nodeId);
      if (!node.mobileUrl || grant.origin !== new URL(node.mobileUrl).origin) throw new Error();
      setStatus('Connecting…');
      setTarget({ ...grant, node });
    } catch (err) {
      if (err instanceof ApiHttpError && [404, 409].includes(err.status)) {
        throw Object.assign(new Error('Update Orbit on both machines to switch from this phone.'), { name: 'IncompatibleMachine' });
      }
      throw new Error('Machine access unavailable. Refresh and try again.');
    }
  }
  useEffect(() => {
    if (!target) return;
    const timer = window.setTimeout(() => setStatus('Machine access unavailable. Choose another machine.'), 30000);
    function receive(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow || event.origin !== target?.origin) return;
      if (event.data?.type === 'orbit:machine-tab' && typeof event.data.tab === 'string') { tab.current = event.data.tab; return; }
      if (event.data?.type === 'orbit:machine-leave') { setTarget(null); return; }
      if (!['orbit:machine-connected', 'orbit:machine-unavailable'].includes(event.data?.type)) return;
      clearTimeout(timer);
      setStatus(event.data.type === 'orbit:machine-connected' ? '' : 'Machine access unavailable. Choose another machine.');
    }
    window.addEventListener('message', receive);
    return () => { clearTimeout(timer); window.removeEventListener('message', receive); };
  }, [target]);

  if (!target) return <App initialTab={tab.current} onSelect={select} />;
  return <div className="flex h-full flex-col bg-orbit-bg">
    <header style={{ padding: '6px 14px', paddingTop: 'calc(var(--orbit-safe-area-top, 0px) + 6px)', color: OB.text }}>
      <NodeSwitcher selected={target.node} onSelect={select} />
      {status && <span role="status">{status}</span>}
      <button type="button" style={{ color: OB.blue, minHeight: 44 }} onClick={() => setTarget(null)}>Return to paired machine</button>
    </header>
    <iframe key={target.ticket} ref={frame} className="w-full flex-1 border-0" title={target.node.nodeLabel}
      allow="camera; microphone; publickey-credentials-create; publickey-credentials-get; clipboard-write"
      style={{ visibility: status ? 'hidden' : 'visible' }}
      src={target.origin + '/mobile/?account-frame=1'} referrerPolicy="no-referrer"
      onLoad={() => frame.current?.contentWindow?.postMessage({
        type: 'orbit:machine-ticket', tab: tab.current, source: target.source, nonce: target.nonce, ticket: target.ticket,
      }, target.origin)} />
  </div>;
}
