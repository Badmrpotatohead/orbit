import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiHttpError, type MobileAgentChoice, type MobileAgentModel, type Project } from '../services/api';
import {
  MobileAgentLaunchOutcomeError,
  createMobileAgentLaunchRequestId,
  describeMobileAgentLaunchProgress,
  waitForMobileAgentLaunch,
} from '../services/agentSessionLaunch.js';
import { MOBILE_AGENT_SESSION_DISCLOSURE_FALLBACK, mobileAgentSessionDisclosures } from '../services/agentSessionDisclosures.js';
import { orbitTokens } from './mobile/tokens';

function describeAgentSessionError(cause: unknown, fallback: string): string {
  if (cause instanceof ApiHttpError) {
    return `${cause.status}: ${cause.message || fallback}`;
  }
  return fallback;
}

export default function MobileAgentSessionSheet({
  projects,
  onClose,
  onStarted,
  onStartApollo,
}: {
  projects: Project[];
  onClose: () => void;
  onStarted: (sessionId: string) => void;
  onStartApollo: () => void;
}) {
  const [agents, setAgents] = useState<MobileAgentChoice[]>([]);
  const [agentId, setAgentId] = useState('claude-code');
  const [models, setModels] = useState<MobileAgentModel[]>([]);
  const [modelId, setModelId] = useState('');
  const [folder, setFolder] = useState(projects[0]?.path || '');
  const [name, setName] = useState('');
  const [lastUsedFolder, setLastUsedFolder] = useState('');
  const [disclosures, setDisclosures] = useState<readonly string[]>(MOBILE_AGENT_SESSION_DISCLOSURE_FALLBACK);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const [launchStatus, setLaunchStatus] = useState('');
  const launchRequestId = useRef<string | null>(null);
  const launchPollAbort = useRef<AbortController | null>(null);

  useEffect(() => () => launchPollAbort.current?.abort(), []);

  useEffect(() => { void api.getMobileAgentChoices().then((data) => {
    setAgents(data.agents || []);
    const first = data.agents.find((agent) => agent.launchable);
    if (first) setAgentId(first.runnerId === 'claude' ? 'claude-code' : first.runnerId);
  }).catch((cause) => setError(describeAgentSessionError(cause, 'Could not read the coding agents on your desktop.'))); }, []);
  useEffect(() => { void api.getMobileAgentSetup().then((data) => {
    const remembered = String(data.lastUsed?.workspace || '');
    setLastUsedFolder(remembered);
    if (remembered) setFolder(remembered);
    setDisclosures(mobileAgentSessionDisclosures(data));
  }).catch(() => undefined); }, []);

  useEffect(() => { void api.getMobileAgentModels(agentId).then((data) => {
    setModels(data.models || []);
    setModelId('');
  }).catch(() => setModels([])); }, [agentId]);

  const selectedAgent = useMemo(() => agents.find((agent) => (agent.runnerId === 'claude' ? 'claude-code' : agent.runnerId) === agentId), [agents, agentId]);
  const project = projects.find((item) => item.path === folder);
  const leaf = folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'project';

  const resetLaunchAttempt = () => {
    launchPollAbort.current?.abort();
    launchPollAbort.current = null;
    launchRequestId.current = null;
    setLaunchStatus('');
    setError('');
  };

  const start = async () => {
    if (!folder.trim() || !selectedAgent?.launchable) return;
    launchPollAbort.current?.abort();
    launchPollAbort.current = new AbortController();
    launchRequestId.current ||= createMobileAgentLaunchRequestId();
    setStarting(true); setError(''); setLaunchStatus('Waiting for Orbit to accept the launch…');
    try {
      let result = await api.launchMobileAgentSession({
        launchRequestId: launchRequestId.current,
        workspaceRoot: folder.trim(),
        projectId: project?.slug || leaf,
        projectName: project?.name || leaf,
        sessionName: name.trim() || undefined,
        agentId,
        agentLabel: selectedAgent.label,
        modelId: modelId || undefined,
      });
      // Compatibility with a desktop that predates operation polling. A successful
      // legacy response already has the stable Session identity and is safe to open.
      if (result.ok && result.sessionId && !result.state) result = { ...result, state: 'succeeded' };
      const settled = await waitForMobileAgentLaunch(result, api.getMobileAgentSessionLaunch, {
        signal: launchPollAbort.current.signal,
        onProgress: (operation) => setLaunchStatus(describeMobileAgentLaunchProgress(operation)),
      });
      setLaunchStatus(describeMobileAgentLaunchProgress(settled));
      launchRequestId.current = null;
      onStarted(settled.sessionId!);
    } catch (cause) {
      if (launchPollAbort.current?.signal.aborted) return;
      if (cause instanceof MobileAgentLaunchOutcomeError) {
        setError(cause.message);
        launchRequestId.current = null;
      } else if (cause instanceof ApiHttpError && cause.status >= 400 && cause.status < 500) {
        setError(`Launch refused: ${cause.message || 'The desktop declined this Session.'}`);
        launchRequestId.current = null;
      } else {
        const detail = cause instanceof Error ? cause.message : 'The desktop could not report this launch.';
        setError(`Launch status unavailable: ${detail} Retrying will resume the same launch.`);
      }
    } finally { setStarting(false); }
  };

  return <div style={{ position: 'absolute', inset: 0, zIndex: 40, background: 'rgba(42,33,23,.36)', display: 'flex', alignItems: 'flex-end', fontFamily: orbitTokens.sans }}>
    <div role="dialog" aria-modal="true" aria-label="New chat" style={{ width: '100%', maxHeight: '91%', overflow: 'auto', background: orbitTokens.surface, borderRadius: '20px 20px 0 0', padding: 18, boxShadow: orbitTokens.shadowSheet }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><h2 style={{ margin: 0, color: orbitTokens.textHi }}>New chat</h2><button type="button" onClick={onClose} style={closeStyle}>×</button></div>
      <Section title="What kind of chat"><button type="button" onClick={onStartApollo} style={{ ...choiceStyle, width: '100%', textAlign: 'left' }}><strong>Chat with Apollo</strong><span>Thinks, plans, writes. Reads your projects but changes nothing.</span></button><div style={{ ...choiceStyle, borderColor: orbitTokens.amberLine, background: orbitTokens.amberDim }}><strong>Agent session</strong><span>Does the work in a project directory — edits files, runs commands.</span><small>Your own subscription with the agent’s vendor</small></div></Section>
      <Section title="Project folder"><select value={project?.path === folder || folder === lastUsedFolder ? folder : ''} onChange={(event) => { resetLaunchAttempt(); setFolder(event.target.value); }} style={fieldStyle}><option value="">Choose a desktop project…</option>{lastUsedFolder && <option value={lastUsedFolder}>Last used — {lastUsedFolder}</option>}{projects.filter((item) => item.path && item.path !== lastUsedFolder).map((item) => <option key={item.slug} value={item.path}>{item.name}</option>)}</select><input value={folder} onChange={(event) => { resetLaunchAttempt(); setFolder(event.target.value); }} placeholder="Or type a folder path" style={{ ...fieldStyle, marginTop: 8 }} /><p style={helpStyle}>Last used first, then desktop projects. You may also type a folder path.</p></Section>
      <Section title="Name (optional)"><input value={name} onChange={(event) => setName(event.target.value)} maxLength={200} placeholder={`${selectedAgent?.label || 'Agent'} in ${leaf}`} style={fieldStyle} /><p style={helpStyle}>Rename it later from the session row or header.</p></Section>
      <Section title="Agent and model"><select value={agentId} onChange={(event) => { resetLaunchAttempt(); setAgentId(event.target.value); }} style={fieldStyle}>{agents.map((agent) => { const id = agent.runnerId === 'claude' ? 'claude-code' : agent.runnerId; return <option key={id} value={id} disabled={!agent.launchable}>{agent.label} — {agent.launchable ? agent.vendor : `not available yet: ${agent.needs.join(', ')}`}</option>; })}</select>{models.length > 0 && <select value={modelId} onChange={(event) => { resetLaunchAttempt(); setModelId(event.target.value); }} style={{ ...fieldStyle, marginTop: 8 }}><option value="">Choose a model…</option>{models.map((model) => <option key={model.id} value={model.id}>{model.displayName || model.id}</option>)}</select>}</Section>
      <Section title="How far it can reach"><div style={choiceStyle}><strong>Full Access</strong><span>Anything your computer account can reach.</span></div><ul aria-label="What you agree to" style={disclosureListStyle}>{disclosures.map((line) => <li key={line}>{line}</li>)}</ul><p style={helpStyle}><strong>Project Access is not offered yet</strong> because Orbit has not proved that boundary.</p></Section>
      <Section title="Agent configuration"><div style={choiceStyle}><strong>Isolated Session configuration</strong><span>Uses a dedicated Orbit configuration directory.</span></div><p style={helpStyle}>A Session can be started from your paired phone. Recording follows the desktop’s global default and project override.</p></Section>
      {launchStatus && <p role="status" aria-live="polite" style={{ color: orbitTokens.textMuted, fontSize: 13 }}>{launchStatus}</p>}
      {error && <p role="alert" style={{ color: orbitTokens.red, fontSize: 13 }}>{error}</p>}
      <div style={{ display: 'flex', gap: 10, marginTop: 18 }}><button type="button" onClick={onClose} style={secondaryStyle}>Cancel</button><button type="button" disabled={starting || !folder.trim() || !selectedAgent?.launchable} onClick={() => void start()} style={primaryStyle}>{starting ? 'Starting…' : 'Agree and start'}</button></div>
    </div>
  </div>;
}

function Section({ title, children }: { title: string; children: ReactNode }) { return <section style={{ marginTop: 18 }}><h3 style={{ fontSize: 13, margin: '0 0 8px', color: orbitTokens.textHi }}>{title}</h3>{children}</section>; }
const choiceStyle = { display: 'flex', flexDirection: 'column' as const, gap: 3, padding: 11, border: `1px solid ${orbitTokens.border}`, borderRadius: 10, color: orbitTokens.text, fontSize: 12, marginTop: 7 };
const fieldStyle = { width: '100%', boxSizing: 'border-box' as const, minHeight: 42, border: `1px solid ${orbitTokens.border}`, borderRadius: 9, padding: '8px 10px', background: '#fff', color: orbitTokens.textHi };
const helpStyle = { margin: '7px 0 0', color: orbitTokens.textMuted, fontSize: 11.5, lineHeight: 1.4 };
const disclosureListStyle = { margin: '8px 0 0', paddingLeft: 18, color: orbitTokens.text, fontSize: 11.5, lineHeight: 1.45, display: 'flex', flexDirection: 'column' as const, gap: 4 };
const closeStyle = { border: 0, background: 'transparent', fontSize: 24, color: orbitTokens.textMuted };
const secondaryStyle = { ...fieldStyle, width: 'auto', flex: 1 };
const primaryStyle = { border: 0, borderRadius: 9, padding: '10px 14px', flex: 2, background: orbitTokens.amber, color: '#fff', fontWeight: 700 };
