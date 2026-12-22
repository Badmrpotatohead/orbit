import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiHttpError,
  api,
  Project,
  QueueEntry,
  CompletionEntry,
  ContextFileEntry,
  GitStatus,
  GitCommit,
  DeployHealth,
  DispatchMobileBuildAction,
  DispatchMobileCapability,
  UnifiedMobileBuild,
  isRetryableQueueEntry,
} from '../services/api';
import { ChipRow, PipeIcon, SectionLabel, StatusPill, orbitTokens } from './mobile';
import { DiaryFrame } from './mobile/DiaryFrame';
import { resolveMobileVerdict } from './mobile/verdict';
import { CompletionEvidence } from './mobile/CompletionEvidence';
import { PromptCommitDisplay } from './mobile/PromptCommitDisplay';
import { approveOnPhone, phoneApprovalErrorMessage } from '../services/phoneApproval';

type ProjectView = 'home' | 'queue' | 'queue-detail' | 'completions' | 'completion-detail' | 'cli' | 'docs' | 'docs-detail' | 'git' | 'builds' | 'diary';
type CompletionFilter = 'all' | 'shipped' | 'failed' | 'today' | 'week';

type Loadable<T> = {
  loading: boolean;
  unavailable: boolean;
  data: T;
};

type ShipTarget = {
  target: string;
  platform: 'android' | 'ios';
  label: string;
  store: string;
  requiresMac: boolean;
};

type ActiveBuildRef = {
  key: string;
  id: string;
  engine: 'legacy' | 'dispatch';
  source: 'local' | 'remote';
  nodeId?: string;
};

interface Props {
  project: Project;
  accentColor: string;
  onBack: () => void;
}

const ACTIVE_STATUSES = new Set(['pending_approval', 'pending_review', 'pending', 'needs_input', 'waiting', 'running', 'approved', 'executing', 'stuck']);
const TERMINAL_STATUSES = new Set(['completed', 'done', 'merged', 'shipped', 'success', 'succeeded', 'integrated_not_published', 'failed', 'partial', 'cancelled', 'canceled']);

const COMPLEXITY_BADGE_STYLES = {
  low: {
    label: 'LOW',
    style: {
      color: '#15803d',
      borderColor: 'rgba(34,197,94,0.36)',
      backgroundColor: 'rgba(34,197,94,0.08)',
    },
  },
  medium: {
    label: 'MEDIUM',
    style: {
      color: '#a16207',
      borderColor: 'rgba(245,158,11,0.42)',
      backgroundColor: 'rgba(245,158,11,0.1)',
    },
  },
  high: {
    label: 'HIGH',
    style: {
      color: '#dc2626',
      borderColor: 'rgba(220,38,38,0.42)',
      backgroundColor: 'rgba(220,38,38,0.08)',
    },
  },
  unknown: {
    label: 'UNKNOWN',
    style: {
      color: '#64748b',
      borderColor: 'rgba(100,116,139,0.32)',
      backgroundColor: 'rgba(100,116,139,0.08)',
    },
  },
} as const;

function usePhase3FullscreenBack(isOpen: boolean, onPopClose: () => void) {
  const pushedRef = useRef(false);

  useEffect(() => {
    if (!isOpen || pushedRef.current) return;
    window.history.pushState({ orbitMobileFullscreen: true }, '', window.location.href);
    pushedRef.current = true;
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      pushedRef.current = false;
      return;
    }

    const onPopState = () => {
      pushedRef.current = false;
      onPopClose();
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [isOpen, onPopClose]);

  return useCallback(() => {
    if (pushedRef.current) {
      window.history.back();
      return;
    }
    onPopClose();
  }, [onPopClose]);
}

function normalizeComplexity(value: string | undefined) {
  const normalized = (value || '').trim().toLowerCase();
  return normalized === 'low' || normalized === 'medium' || normalized === 'high' ? normalized : 'unknown';
}

function getComplexityBadge(complexity: string | undefined) {
  return COMPLEXITY_BADGE_STYLES[normalizeComplexity(complexity) as keyof typeof COMPLEXITY_BADGE_STYLES];
}

function isHighComplexity(entry: QueueEntry) {
  return normalizeComplexity(entry.complexity) === 'high';
}

function hasPromptApprovePermission(): boolean {
  const w = window as unknown as {
    orbitPermissions?: string[];
    ORBIT_PERMISSIONS?: string[];
    currentUser?: { permissions?: string[] };
    orbitUser?: { permissions?: string[] };
  };
  const sources = [w.orbitPermissions, w.ORBIT_PERMISSIONS, w.currentUser?.permissions, w.orbitUser?.permissions]
    .filter(Array.isArray) as string[][];
  if (sources.length === 0) return true;
  return sources.some((permissions) => permissions.includes('PROMPT_APPROVE'));
}

function queueTitle(entry: QueueEntry): string {
  if (entry.title) return entry.title;
  const first = (entry.prompt || '').split('\n')[0] || '';
  const match = first.match(/—\s*(.+)/);
  return (match ? match[1] : first).slice(0, 96) || 'Untitled prompt';
}

function queueStatusKind(status: string): 'pending' | 'running' | 'completed' | 'integrated' | 'failed' | 'review' {
  const normalized = status.toLowerCase();
  if (normalized === 'running' || normalized === 'approved' || normalized === 'executing') return 'running';
  if (normalized === 'pending_approval' || normalized === 'pending_review' || normalized === 'needs_input') return 'review';
  if (normalized === 'integrated_not_published') return 'integrated';
  if (normalized === 'failed' || normalized === 'partial' || normalized === 'cancelled' || normalized === 'canceled') return 'failed';
  if (TERMINAL_STATUSES.has(normalized)) return 'completed';
  return 'pending';
}

function completionStatusKind(status: string): 'completed' | 'integrated' | 'failed' | 'review' {
  const normalized = status.toLowerCase();
  if (normalized === 'integrated_not_published' || normalized === 'integrated not published') return 'integrated';
  if (normalized.includes('fail') || normalized.includes('❌')) return 'failed';
  if (normalized.includes('partial') || normalized.includes('⚠')) return 'review';
  return 'completed';
}

function formatDate(dateStr: string | undefined): string {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return dateStr.slice(0, 16);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatDateTime(dateStr: string | undefined): string {
  if (!dateStr) return '';
  const normalized = dateStr.includes(' ') && !dateStr.includes('T') ? `${dateStr.replace(' ', 'T')}Z` : dateStr;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return dateStr.slice(0, 19);
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function modelTier(model: string | undefined): string {
  const normalized = String(model || '').toLowerCase();
  if (!normalized) return 'Unknown';
  if (normalized.includes('opus') || normalized.includes('gpt-5') || normalized.includes('pro')) return 'High';
  if (normalized.includes('sonnet') || normalized.includes('medium')) return 'Medium';
  if (normalized.includes('haiku') || normalized.includes('flash') || normalized.includes('mini') || normalized.includes('low')) return 'Low';
  return 'Medium';
}

function completionTitle(entry: CompletionEntry): string {
  return entry.title || `Prompt #${entry.number}`;
}

function changedFiles(status: GitStatus | undefined): string[] {
  if (!status) return [];
  return Array.from(new Set([
    ...(Array.isArray(status.staged) ? status.staged : []),
    ...(Array.isArray(status.modified) ? status.modified : []),
    ...(Array.isArray(status.untracked) ? status.untracked : []),
  ].filter(Boolean)));
}

function dirtyCount(status: GitStatus | undefined): number {
  const files = changedFiles(status);
  if (files.length > 0) return files.length;
  return status?.dirty ? 1 : 0;
}

function deployLabel(health: DeployHealth | undefined): string {
  if (!health) return 'Unavailable';
  const provider = health.provider ? String(health.provider) : 'No provider';
  const status = health.status ? String(health.status) : 'unknown';
  return `${provider} · ${status}`;
}

function buildTimestamp(build: UnifiedMobileBuild): string {
  const legacyTimestamp = build.engine === 'legacy' ? build.timestamp || build.created_at : '';
  return formatDateTime(String(build.started_at || legacyTimestamp || '')) || 'No timestamp';
}

function buildStatus(build: UnifiedMobileBuild): string {
  if (build.status) return String(build.status);
  if (build.engine === 'dispatch') return build.live?.running ? 'running' : 'unknown';
  if (build.ended_at == null && build.started_at) return 'running';
  if (build.exit_code === 0) return 'success';
  if (typeof build.exit_code === 'number') return 'failed';
  return 'unknown';
}

function buildResult(build: UnifiedMobileBuild): string {
  if (typeof build.status_message === 'string' && build.status_message.trim()) return build.status_message.trim();
  if (typeof build.result === 'string' && build.result.trim()) return build.result;
  const failureDetail = typeof build.error_message === 'string' && build.error_message.trim()
    ? build.error_message.trim()
    : (typeof build.verify_output === 'string' && build.verify_output.trim() ? build.verify_output.trim() : '');
  if (!isBuildRunning(build) && !isBuildSuccess(build) && failureDetail) return failureDetail;
  if (build.artifact_path) return String(build.artifact_path).replace(/\\/g, '/').split('/').pop() || 'artifact';
  if (build.engine === 'dispatch') {
    if (build.upload_message) return build.upload_message;
    if (build.upload_outcome) return `Upload ${build.upload_outcome}`;
    if (build.verify_result) return `Verify ${build.verify_result}`;
    return 'No result recorded';
  }
  if (build.exit_code === 0) return 'exit 0';
  if (typeof build.exit_code === 'number') return `exit ${build.exit_code}`;
  return 'No result recorded';
}

function buildTargetLabel(target: string | undefined): string {
  const raw = String(target || 'build').toLowerCase();
  if (raw === 'android-apk') return 'Android APK';
  if (raw === 'android-aab') return 'Android AAB';
  if (raw === 'android-release-aab') return 'Android AAB';
  if (raw === 'android-release-apk') return 'Android APK';
  if (raw === 'android-debug') return 'Android Debug APK';
  if (raw === 'ios-release') return 'iOS TestFlight';
  if (raw === 'ios-debug') return 'iOS Debug';
  if (raw === 'ios') return 'iOS';
  return raw.replace(/(^|[-_])(\w)/g, (_, sep: string, char: string) => `${sep ? ' ' : ''}${char.toUpperCase()}`).trim();
}

function isBuildRunning(build: UnifiedMobileBuild): boolean {
  const status = buildStatus(build).toLowerCase();
  return status === 'running' || status === 'preparing';
}

function isBuildSuccess(build: UnifiedMobileBuild): boolean {
  const status = buildStatus(build).toLowerCase();
  return status === 'success' || status === 'succeeded';
}

function activeRefForBuild(build: UnifiedMobileBuild): ActiveBuildRef {
  return {
    key: build._pbKey,
    id: String(build.id),
    engine: build.engine,
    source: build.source === 'remote' ? 'remote' : 'local',
    nodeId: build.sourceNodeId,
  };
}

function dispatchCapabilityReady(capability: DispatchMobileCapability, action: DispatchMobileBuildAction): boolean {
  const actionReady = action === 'ios-ship' ? capability.iosShipConfigured : capability.iosBuildConfigured;
  return capability.online !== false
    && capability.projectAvailable !== false
    && capability.iosProjectAvailable !== false
    && capability.toolchainReady !== false
    && actionReady !== false;
}

function collectTargetStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(collectTargetStrings);
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => (
      typeof child === 'boolean' && child ? [key] : collectTargetStrings(child)
    ));
  }
  return [];
}

function platformShipTarget(project: Project, platform: 'android' | 'ios'): string | null {
  const capability = project.mobileBuilds?.[platform];
  if (!capability?.supported) return null;
  const explicit = [
    capability.shipTarget,
    capability.releaseTarget,
    capability.target,
    ...collectTargetStrings(capability.targets),
    ...collectTargetStrings(capability.buildStrategies),
  ].find((candidate) => typeof candidate === 'string' && candidate.startsWith(platform));
  if (explicit) return explicit;
  const releaseParts = platform === 'android' ? [platform, 'release', 'aab'] : [platform, 'release'];
  return releaseParts.join('-');
}

function shipTargetsForProject(project: Project): ShipTarget[] {
  if (!project.mobileBuilds) return [];
  const targets: ShipTarget[] = [];
  const androidTarget = platformShipTarget(project, 'android');
  if (androidTarget) targets.push({ target: androidTarget, platform: 'android', label: 'Android AAB', store: 'Play internal', requiresMac: false });
  const iosTarget = platformShipTarget(project, 'ios');
  if (iosTarget) targets.push({ target: iosTarget, platform: 'ios', label: 'iOS TestFlight', store: 'TestFlight', requiresMac: project.mobileBuilds.ios?.requiresMac === true });
  return targets;
}

function buildErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return 'Request failed';
}

function statusTone(status: string): 'green' | 'red' | 'amber' | 'blue' | 'neutral' {
  const normalized = status.toLowerCase();
  if (normalized.includes('success') || normalized.includes('ready') || normalized.includes('clean') || normalized.includes('pass')) return 'green';
  if (normalized.includes('fail') || normalized.includes('error') || normalized.includes('dirty')) return 'red';
  if (normalized.includes('running') || normalized.includes('preparing') || normalized.includes('build')) return 'blue';
  if (normalized.includes('unknown') || normalized.includes('unavailable')) return 'amber';
  return 'neutral';
}

function renderMarkdown(content: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let code: string[] = [];
  let inCode = false;

  const pushCode = () => {
    nodes.push(
      <pre key={`code-${nodes.length}`} style={{ margin: '10px 0', padding: 10, borderRadius: 8, background: orbitTokens.bg, border: `1px solid ${orbitTokens.border}`, overflow: 'auto', fontFamily: orbitTokens.mono, fontSize: 11.5, lineHeight: 1.45, color: orbitTokens.textHi }}>
        {code.join('\n')}
      </pre>
    );
    code = [];
  };

  lines.forEach((line, index) => {
    if (line.trim().startsWith('```')) {
      if (inCode) pushCode();
      inCode = !inCode;
      return;
    }
    if (inCode) {
      code.push(line);
      return;
    }
    if (!line.trim()) {
      nodes.push(<div key={`gap-${index}`} style={{ height: 7 }} />);
      return;
    }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      const size = heading[1].length === 1 ? 17 : heading[1].length === 2 ? 15 : 13.5;
      nodes.push(<h3 key={`h-${index}`} style={{ margin: '12px 0 4px', color: orbitTokens.textHi, fontSize: size, lineHeight: 1.25 }}>{heading[2]}</h3>);
      return;
    }
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    if (bullet) {
      nodes.push(<p key={`li-${index}`} style={{ margin: '4px 0 4px 10px', color: orbitTokens.text, fontSize: 12.5, lineHeight: 1.45 }}>• {bullet[1]}</p>);
      return;
    }
    nodes.push(<p key={`p-${index}`} style={{ margin: '5px 0', color: orbitTokens.text, fontSize: 12.5, lineHeight: 1.5, overflowWrap: 'anywhere' }}>{line}</p>);
  });

  if (inCode || code.length) pushCode();
  return nodes;
}

function isSameDay(value: string, compare: Date): boolean {
  const date = new Date(value);
  return !Number.isNaN(date.getTime())
    && date.getFullYear() === compare.getFullYear()
    && date.getMonth() === compare.getMonth()
    && date.getDate() === compare.getDate();
}

function isWithinDays(value: string, days: number): boolean {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  return Date.now() - date.getTime() <= days * 24 * 60 * 60 * 1000;
}

function matchesCompletionFilter(entry: CompletionEntry, filter: CompletionFilter): boolean {
  if (filter === 'all') return true;
  const verdictStatus = resolveMobileVerdict(entry).status;
  if (filter === 'shipped') return (verdictStatus || completionStatusKind(entry.status)) === 'completed';
  if (filter === 'failed') return (verdictStatus || completionStatusKind(entry.status)) === 'failed';
  if (filter === 'today') return isSameDay(entry.date, new Date());
  if (filter === 'week') return isWithinDays(entry.date, 7);
  return true;
}

export default function ProjectDetail({ project, accentColor, onBack }: Props) {
  const [view, setView] = useState<ProjectView>('home');
  const [queue, setQueue] = useState<QueueEntry[]>([]);
  const [completions, setCompletions] = useState<CompletionEntry[]>([]);
  const [queueLoading, setQueueLoading] = useState(true);
  const [completionsLoading, setCompletionsLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
  const [completionFilter, setCompletionFilter] = useState<CompletionFilter>('all');
  const [completionSearch, setCompletionSearch] = useState('');
  const [selectedCompletion, setSelectedCompletion] = useState<CompletionEntry | null>(null);
  const [selectedQueueEntry, setSelectedQueueEntry] = useState<QueueEntry | null>(null);
  const [docsState, setDocsState] = useState<Loadable<ContextFileEntry[]>>({ loading: false, unavailable: false, data: [] });
  const [selectedContextFile, setSelectedContextFile] = useState<{ entry: ContextFileEntry; content: string } | null>(null);
  const [contextFileLoading, setContextFileLoading] = useState(false);
  const [gitState, setGitState] = useState<Loadable<{ status: GitStatus | null; commits: GitCommit[]; deploy: DeployHealth | null }>>({
    loading: false,
    unavailable: false,
    data: { status: null, commits: [], deploy: null },
  });
  const [buildsState, setBuildsState] = useState<Loadable<UnifiedMobileBuild[]>>({
    loading: false,
    unavailable: false,
    data: [],
  });
  const [selectedShipTarget, setSelectedShipTarget] = useState('');
  const [skipUpload, setSkipUpload] = useState(false);
  const [iosMarketingVersion, setIosMarketingVersion] = useState('');
  const [iosBuildNumber, setIosBuildNumber] = useState('');
  const [shipOpen, setShipOpen] = useState(false);
  const [shipBusy, setShipBusy] = useState(false);
  const [shipError, setShipError] = useState('');
  const [shipNotice, setShipNotice] = useState('');
  const [confirmShipTarget, setConfirmShipTarget] = useState<ShipTarget | null>(null);
  const [activeBuildRef, setActiveBuildRef] = useState<ActiveBuildRef | null>(null);
  const [buildLogs, setBuildLogs] = useState<string[]>([]);
  const [confirmBuildCancelId, setConfirmBuildCancelId] = useState<string | null>(null);
  const [cancelBuildBusy, setCancelBuildBusy] = useState<string | null>(null);
  const canApprovePrompts = hasPromptApprovePermission();
  const shipTargets = useMemo(() => shipTargetsForProject(project), [project]);
  const allBuilds = buildsState.data;
  const runningBuild = useMemo(() => allBuilds.find(isBuildRunning) || null, [allBuilds]);
  const activeBuild = useMemo(
    () => activeBuildRef ? allBuilds.find((build) => build._pbKey === activeBuildRef.key) || null : null,
    [activeBuildRef, allBuilds],
  );

  const closeDrilldown = useCallback(() => {
    setSelectedCompletion(null);
    setView('home');
  }, []);
  const closeByHistory = usePhase3FullscreenBack(view !== 'home', closeDrilldown);

  const fetchQueue = useCallback(async () => {
    setQueueLoading(true);
    try {
      const data = await api.getQueue(project.slug);
      setQueue(Array.isArray(data) ? data : []);
    } catch {
      setQueue([]);
    } finally {
      setQueueLoading(false);
    }
  }, [project.slug]);

  const fetchCompletions = useCallback(async () => {
    setCompletionsLoading(true);
    try {
      const data = await api.getCompletions(project.slug);
      setCompletions(Array.isArray(data) ? data : []);
    } catch {
      setCompletions([]);
    } finally {
      setCompletionsLoading(false);
    }
  }, [project.slug]);

  const fetchDocs = useCallback(async () => {
    setDocsState({ loading: true, unavailable: false, data: [] });
    try {
      const files = await api.listContextFiles(project.slug);
      setDocsState({ loading: false, unavailable: false, data: files });
    } catch {
      setDocsState({ loading: false, unavailable: true, data: [] });
    }
  }, [project.slug]);

  const fetchGitDeploy = useCallback(async () => {
    setGitState({ loading: true, unavailable: false, data: { status: null, commits: [], deploy: null } });
    const [statusResult, commitsResult, deployResult] = await Promise.allSettled([
      api.getGitStatus(project.slug),
      api.getGitLog(project.slug, 8, 0),
      api.getDeployHealth(project.slug),
    ]);
    setGitState({
      loading: false,
      unavailable: statusResult.status === 'rejected' || commitsResult.status === 'rejected' || deployResult.status === 'rejected',
      data: {
        status: statusResult.status === 'fulfilled' ? statusResult.value : null,
        commits: commitsResult.status === 'fulfilled' ? commitsResult.value : [],
        deploy: deployResult.status === 'fulfilled' ? deployResult.value : null,
      },
    });
  }, [project.slug]);

  const fetchBuilds = useCallback(async (showLoading = true) => {
    if (showLoading) setBuildsState({ loading: true, unavailable: false, data: [] });
    try {
      const response = await api.getMobileBuildsUnified(project.slug);
      setBuildsState({ loading: false, unavailable: response.degraded === true, data: response.builds });
    } catch {
      setBuildsState({ loading: false, unavailable: true, data: [] });
    }
  }, [project.slug]);

  useEffect(() => {
    fetchQueue();
    fetchCompletions();
  }, [fetchCompletions, fetchQueue]);

  useEffect(() => {
    if (view === 'docs') fetchDocs();
    if (view === 'git') fetchGitDeploy();
    if (view === 'builds') fetchBuilds();
  }, [fetchBuilds, fetchDocs, fetchGitDeploy, view]);

  useEffect(() => {
    const firstTarget = shipTargets[0]?.target || '';
    setSelectedShipTarget((current) => (current && shipTargets.some((target) => target.target === current) ? current : firstTarget));
  }, [shipTargets]);

  useEffect(() => {
    if (!activeBuildRef && runningBuild) {
      setActiveBuildRef(activeRefForBuild(runningBuild));
      return;
    }
    if (!activeBuildRef || !activeBuild || isBuildRunning(activeBuild)) return;
    setShipNotice(isBuildSuccess(activeBuild) ? 'Build finished successfully.' : 'Build finished with errors.');
    setActiveBuildRef(null);
  }, [activeBuild, activeBuildRef, runningBuild]);

  useEffect(() => {
    if (view !== 'builds') return;
    const interval = window.setInterval(() => {
      void fetchBuilds(false);
    }, activeBuildRef || runningBuild ? 2500 : 8000);
    return () => window.clearInterval(interval);
  }, [activeBuildRef, fetchBuilds, runningBuild, view]);

  useEffect(() => {
    if (view !== 'builds' || activeBuildRef?.engine !== 'legacy' || typeof EventSource === 'undefined') return;
    const source = new EventSource(api.mobileBuildStreamUrl(project.slug, activeBuildRef.id));
    const appendLog = (line: string) => setBuildLogs((current) => [...current.slice(-119), line]);
    source.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as Record<string, unknown>;
        if (msg.type === 'stdout' && msg.line) appendLog(String(msg.line));
        if (msg.type === 'stderr' && msg.line) appendLog(`[stderr] ${String(msg.line)}`);
        if (msg.type === 'build-warning' && msg.message) appendLog(`[warning] ${String(msg.message)}`);
        if (msg.type === 'upload-start') appendLog(`[upload] Uploading to ${String(msg.lane || 'store')}`);
        if (msg.type === 'upload-stdout' && msg.line) appendLog(`[upload] ${String(msg.line)}`);
        if (msg.type === 'upload-stderr' && msg.line) appendLog(`[upload-err] ${String(msg.line)}`);
        if (msg.type === 'upload-complete') appendLog('[upload] Upload complete');
        if (msg.type === 'upload-skipped' && msg.reason) appendLog(`[upload] Skipped: ${String(msg.reason)}`);
        if ((msg.type === 'upload-error' || msg.type === 'build-error') && msg.message) appendLog(`[error] ${String(msg.message)}`);
      } catch {
        // Log stream is best-effort only; polling owns terminal build state.
      }
    };
    source.onerror = () => source.close();
    return () => source.close();
  }, [activeBuildRef, project.slug, view]);

  useEffect(() => {
    if (view !== 'builds' || activeBuildRef?.engine !== 'dispatch' || activeBuildRef.source !== 'local') return;
    let disposed = false;
    const pollDispatch = async () => {
      const [detailResult, logResult] = await Promise.allSettled([
        api.getDispatchBuild(activeBuildRef.id),
        api.getDispatchBuildLog(activeBuildRef.id, 120),
      ]);
      if (disposed) return;
      if (detailResult.status === 'fulfilled') {
        setBuildsState((current) => ({
          ...current,
          data: current.data.map((build) => build._pbKey === activeBuildRef.key
            ? { ...build, ...detailResult.value, engine: 'dispatch', _pbKey: build._pbKey } as UnifiedMobileBuild
            : build),
        }));
      }
      if (logResult.status === 'fulfilled') {
        setBuildLogs(logResult.value.split(/\r?\n/).filter(Boolean).slice(-120));
      }
    };
    void pollDispatch();
    const interval = window.setInterval(() => { void pollDispatch(); }, 2500);
    return () => {
      disposed = true;
      window.clearInterval(interval);
    };
  }, [activeBuildRef, view]);

  useEffect(() => {
    let sseDebounce: ReturnType<typeof setTimeout> | null = null;
    const onSse = () => {
      if (sseDebounce) return;
      sseDebounce = setTimeout(() => {
        sseDebounce = null;
        fetchQueue();
        fetchCompletions();
      }, 400);
    };
    window.addEventListener('orbit:sse', onSse);
    return () => {
      window.removeEventListener('orbit:sse', onSse);
      if (sseDebounce) clearTimeout(sseDebounce);
    };
  }, [fetchCompletions, fetchQueue]);

  const queueSummary = useMemo(() => {
    const active = queue.filter((entry) => ACTIVE_STATUSES.has(entry.status.toLowerCase()));
    const running = queue.filter((entry) => queueStatusKind(entry.status) === 'running').length;
    const review = queue.filter((entry) => queueStatusKind(entry.status) === 'review').length;
    return { active: active.length, running, review };
  }, [queue]);

  const completionSummary = useMemo(() => {
    const shipped = completions.filter((entry) => (resolveMobileVerdict(entry).status || completionStatusKind(entry.status)) === 'completed').length;
    const failed = completions.filter((entry) => (resolveMobileVerdict(entry).status || completionStatusKind(entry.status)) === 'failed').length;
    return { shipped, failed, total: completions.length };
  }, [completions]);

  const filteredCompletions = useMemo(() => {
    const query = completionSearch.trim().toLowerCase();
    return completions.filter((entry) => {
      if (!matchesCompletionFilter(entry, completionFilter)) return false;
      if (!query) return true;
      return completionTitle(entry).toLowerCase().includes(query)
        || String(entry.number).includes(query)
        || String(entry.model || '').toLowerCase().includes(query);
    });
  }, [completionFilter, completionSearch, completions]);

  // #8055: one tap approves; the phone signs with its unlocked approval key.
  const handleApprove = async (entry: QueueEntry) => {
    if (isHighComplexity(entry)) return;
    setActionLoading(entry.id);
    try {
      await approveOnPhone([{ project: entry.project || project.slug, rowId: Number(entry.queueRowId ?? entry.id) }]);
    } catch (error) {
      window.alert(phoneApprovalErrorMessage(error));
    } finally {
      setActionLoading(null);
      await fetchQueue();
    }
  };

  const handleCancel = async (entry: QueueEntry) => {
    setConfirmCancelId(null);
    setActionLoading(entry.id);
    try {
      await api.cancelEntry(entry.project || project.slug, entry);
      setQueue((current) => current.filter((item) => item.id !== entry.id));
      await fetchQueue();
    } catch {
      // Keep the row visible if the action fails.
    } finally {
      setActionLoading(null);
    }
  };

  const handleRetry = async (entry: QueueEntry) => {
    setActionLoading(entry.id);
    setRetryingId(entry.id);
    setQueue((current) => current.map((item) => item.id === entry.id
      ? { ...item, status: 'pending' }
      : item));
    try {
      const result = await api.retryEntry(entry.id);
      setQueue((current) => current.map((item) => item.id === entry.id
        ? {
            ...item,
            id: String(result.queueRowId),
            queueRowId: result.queueRowId,
            status: result.resultingState || 'pending',
          }
        : item));
      await fetchQueue();
    } catch {
      setQueue((current) => current.map((item) => item.id === entry.id ? entry : item));
    } finally {
      setActionLoading(null);
      setTimeout(() => setRetryingId(null), 1000);
    }
  };

  const openShipConfirm = () => {
    const target = shipTargets.find((item) => item.target === selectedShipTarget) || shipTargets[0];
    if (!target) {
      setShipError('No supported mobile ship target is available for this project.');
      return;
    }
    setShipError('');
    setConfirmShipTarget(target);
  };

  const attachToRunningBuild = async () => {
    const response = await api.getMobileBuildsUnified(project.slug);
    const running = response.builds.find(isBuildRunning);
    setBuildsState({ loading: false, unavailable: response.degraded === true, data: response.builds });
    if (!running) {
      setShipError('A build is already in progress, but Orbit could not identify the active build yet.');
      return;
    }
    const id = String(running.id);
    setActiveBuildRef(activeRefForBuild(running));
    setBuildLogs((current) => [...current.slice(-118), `[system] Attached to running build #${id}.`]);
    setShipNotice('Attached to the running build.');
    setShipOpen(false);
  };

  const resolveIosDispatchMac = async (action: DispatchMobileBuildAction) => {
    const macs = (await api.getDispatchMobileMacs(project.slug)).filter((mac) => mac.online !== false && mac.nodeId);
    let unavailableReason = '';
    for (const mac of macs) {
      try {
        const capability = await api.getDispatchMobileCapability(mac.nodeId, project.slug);
        if (dispatchCapabilityReady(capability, action)) return mac;
        unavailableReason ||= capability.reason || `${mac.nodeLabel || mac.nodeId} is not ready for ${action === 'ios-ship' ? 'TestFlight' : 'an iOS build'}.`;
      } catch (error) {
        unavailableReason ||= buildErrorMessage(error);
      }
    }
    throw new Error(unavailableReason || 'No connected Mac is ready for this iOS build.');
  };

  const handleShipConfirmed = async (target: ShipTarget) => {
    setConfirmShipTarget(null);
    setShipBusy(true);
    setShipError('');
    setShipNotice('Preparing a copy of your current project.');
    setBuildLogs(['[system] Preparing a copy of your current project.']);
    try {
      let buildId = '';
      let snapshotDigest = '';
      let nextActiveBuild: ActiveBuildRef;
      if (target.platform === 'ios') {
        const action: DispatchMobileBuildAction = skipUpload ? 'ios-build' : 'ios-ship';
        const mac = await resolveIosDispatchMac(action);
        const response = await api.startDispatchMobileBuild(mac.nodeId, project.slug, action, action === 'ios-ship' ? {
          ...(iosMarketingVersion.trim() ? { version: iosMarketingVersion.trim() } : {}),
          ...(iosBuildNumber.trim() ? { buildNumber: iosBuildNumber.trim() } : {}),
        } : {});
        buildId = response.buildId;
        snapshotDigest = response.snapshotDigest || '';
        const nodeId = response.targetNodeId || mac.nodeId;
        nextActiveBuild = { key: `remote:${nodeId}:${buildId}`, id: buildId, engine: 'dispatch', source: 'remote', nodeId };
      } else {
        const response = await api.startDispatchBuild(project.slug, target.target, skipUpload ? 'build_only' : 'upload');
        buildId = response.buildId;
        snapshotDigest = response.snapshotDigest || '';
        nextActiveBuild = { key: `local:${buildId}`, id: buildId, engine: 'dispatch', source: 'local' };
      }
      if (!buildId) throw new Error('Orbit did not return a Dispatch build ID.');
      setActiveBuildRef(nextActiveBuild);
      setBuildLogs((current) => [...current, `[system] Dispatch build #${buildId} started for ${target.label}.`]);
      if (snapshotDigest) {
        setBuildLogs((current) => [...current, `[system] Snapshot ${snapshotDigest} identifies the exact project files copied for this build.`]);
      }
      setShipNotice(`Build started for ${target.label}.`);
      setShipOpen(false);
      await fetchBuilds(false);
    } catch (error) {
      if (error instanceof ApiHttpError && error.status === 409) {
        await attachToRunningBuild();
      } else if (error instanceof ApiHttpError && error.status === 400) {
        setShipError(error.message || 'This target is not supported for the selected project.');
      } else {
        setShipError(buildErrorMessage(error));
      }
    } finally {
      setShipBusy(false);
    }
  };

  const handleBuildCancel = async (buildId: string) => {
    if (!activeBuildRef || activeBuildRef.id !== buildId) return;
    if (activeBuildRef.engine === 'legacy') {
      setConfirmBuildCancelId(null);
      setShipError('This historical build was started by the retired runner and cannot be controlled here. New release actions live in Dispatch.');
      return;
    }
    setConfirmBuildCancelId(null);
    setCancelBuildBusy(buildId);
    setShipError('');
    try {
      if (activeBuildRef.source === 'remote' && activeBuildRef.nodeId) await api.cancelRemoteDispatchBuild(activeBuildRef.nodeId, buildId);
      else await api.cancelDispatchBuild(buildId);
      setShipNotice('Build cancellation request sent.');
      setBuildLogs((current) => [...current.slice(-119), `[system] Cancel requested for build #${buildId}.`]);
      await fetchBuilds(false);
    } catch (error) {
      setShipError(`Cancel failed: ${buildErrorMessage(error)}`);
    } finally {
      setCancelBuildBusy(null);
    }
  };

  const openCompletionDetail = (entry: CompletionEntry) => {
    setSelectedCompletion(entry);
    setView('completion-detail');
  };

  const openQueueEntry = useCallback((entry: QueueEntry) => {
    setSelectedQueueEntry(entry);
    setView('queue-detail');
  }, []);

  const openDocDetail = useCallback(async (entry: ContextFileEntry) => {
    setContextFileLoading(true);
    setSelectedContextFile(null);
    setView('docs-detail');
    try {
      const content = await api.getContextFile(project.slug, entry.name);
      setSelectedContextFile({ entry, content });
    } catch {
      setSelectedContextFile({ entry, content: '' });
    } finally {
      setContextFileLoading(false);
    }
  }, [project.slug]);

  const confirmEntry = confirmCancelId ? queue.find((entry) => entry.id === confirmCancelId) : undefined;

  if (view !== 'home') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: orbitTokens.bg, fontFamily: orbitTokens.sans }}>
        <SubHeader
          project={project}
          accentColor={accentColor}
          title={viewTitle(view)}
          subtitle={viewSubtitle(view)}
          onBack={
            view === 'completion-detail' ? () => setView('completions') :
            view === 'queue-detail' ? () => setView('queue') :
            view === 'docs-detail' ? () => setView('docs') :
            closeByHistory
          }
        />
        {view === 'queue' && renderQueueView()}
        {view === 'queue-detail' && selectedQueueEntry && renderQueueDetailView(selectedQueueEntry)}
        {view === 'completions' && renderCompletionsView()}
        {view === 'completion-detail' && selectedCompletion && renderCompletionDetail(selectedCompletion)}
        {view === 'cli' && <PlaceholderView title="CLI" body="Project CLI is coming in Phase 7." />}
        {view === 'docs' && renderDocsView()}
        {view === 'docs-detail' && renderDocsDetailView()}
        {view === 'git' && renderGitDeployView()}
        {view === 'builds' && renderBuildsView()}
        {view === 'diary' && <DiaryFrame projectSlug={project.slug} />}
        {confirmEntry && renderCancelConfirm(confirmEntry)}
        {shipOpen && renderShipModal()}
        {confirmShipTarget && renderShipConfirm(confirmShipTarget)}
        {confirmBuildCancelId && renderBuildCancelConfirm(confirmBuildCancelId)}
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: orbitTokens.bg, fontFamily: orbitTokens.sans }}>
      <ProjectHeader project={project} accentColor={accentColor} onBack={onBack} queueCount={queueSummary.active} />
      <div style={{ flex: 1, overflow: 'auto' }}>
        <SectionLabel>Project sections</SectionLabel>
        <SectionCard
          title="Queue"
          lead={queueLoading ? 'Loading queue...' : `${queueSummary.active} active · ${queueSummary.review} awaiting review · ${queueSummary.running} running`}
          count={queueSummary.active || undefined}
          accentColor={accentColor}
          icon={<PipeIcon size={22} badge={queueSummary.review || null} badgeBg={orbitTokens.amber} />}
          onClick={() => setView('queue')}
        >
          {queue.slice(0, 2).map((entry) => (
            <MiniQueueRow key={entry.id} entry={entry} />
          ))}
          {!queueLoading && queue.length === 0 && <MiniEmpty label="No queue entries" />}
        </SectionCard>
        <SectionCard
          title="Completions"
          lead={completionsLoading ? 'Loading completions...' : `${completionSummary.total} total · ${completionSummary.shipped} shipped · ${completionSummary.failed} failed`}
          count={completionSummary.total || undefined}
          accentColor={accentColor}
          icon={<span style={sectionGlyphStyle(accentColor)}>C</span>}
          onClick={() => setView('completions')}
        />
        {project.diaryPath && (
          <SectionCard
            title="Diary"
            lead="Live run notes and feedback"
            accentColor={accentColor}
            icon={<span style={sectionGlyphStyle(accentColor)}>R</span>}
            onClick={() => setView('diary')}
          />
        )}
        <SectionCard
          title="CLI"
          lead="Coming in Phase 7"
          accentColor={accentColor}
          icon={<span style={sectionGlyphStyle(accentColor)}>T</span>}
          onClick={() => setView('cli')}
        />
        <SectionCard
          title="Docs"
          lead="Context folder"
          accentColor={accentColor}
          icon={<span style={sectionGlyphStyle(accentColor)}>D</span>}
          onClick={() => setView('docs')}
        />
        <SectionCard
          title="Git/Deploy"
          lead="Branch, commits, deploy health"
          accentColor={accentColor}
          icon={<span style={sectionGlyphStyle(accentColor)}>G</span>}
          onClick={() => setView('git')}
        />
        <SectionCard
          title="Builds"
          lead="Recent build status and history"
          accentColor={accentColor}
          icon={<span style={sectionGlyphStyle(accentColor)}>B</span>}
          onClick={() => setView('builds')}
        />
        <div style={{ height: 14 }} />
      </div>
    </div>
  );

  function viewTitle(activeView: ProjectView): string {
    if (activeView === 'completion-detail') return selectedCompletion ? `#${selectedCompletion.number}` : 'Completion';
    if (activeView === 'queue-detail') return selectedQueueEntry ? `#${selectedQueueEntry.number ?? selectedQueueEntry.id}` : 'Prompt';
    if (activeView === 'docs-detail') return selectedContextFile?.entry?.title || 'Doc';
    if (activeView === 'git') return 'Git/Deploy';
    if (activeView === 'diary') return 'Diary';
    return activeView.charAt(0).toUpperCase() + activeView.slice(1).replace('-', ' ');
  }

  function viewSubtitle(activeView: ProjectView): string {
    if (activeView === 'queue') return `${queueSummary.active} active · ${queueSummary.review} awaiting review`;
    if (activeView === 'queue-detail') return selectedQueueEntry ? queueTitle(selectedQueueEntry).slice(0, 60) : '';
    if (activeView === 'completions') return `${completionSummary.total} completions`;
    if (activeView === 'completion-detail') return project.name;
    if (activeView === 'cli') return 'coming in Phase 7';
    if (activeView === 'docs') return docsState.loading ? 'loading context files' : `${docsState.data.length} files`;
    if (activeView === 'docs-detail') {
      const sz = selectedContextFile?.entry?.sizeBytes;
      return sz != null ? `${Math.round(sz / 1024)} KB` : '';
    }
    if (activeView === 'git') {
      const st = gitState.data.status;
      return st?.branch ? `${st.branch} · ${dirtyCount(st)} changed · ↑${st.ahead || 0} ↓${st.behind || 0}` : 'git and deploy status';
    }
    if (activeView === 'builds') return `${buildsState.data.length} unified build${buildsState.data.length === 1 ? '' : 's'}`;
    if (activeView === 'diary') return 'Live run notes and feedback';
    return '';
  }

  function renderQueueView() {
    return (
      <div style={{ flex: 1, overflow: 'auto', background: orbitTokens.bg }}>
        {queueLoading ? (
          <StateBlock label="Loading queue..." />
        ) : queue.length === 0 ? (
          <StateBlock label="No queue entries" />
        ) : (
          <div>
            {queue.map((entry) => (
              <QueueRow
                key={entry.id}
                entry={entry}
                canApprovePrompts={canApprovePrompts}
                actionLoading={actionLoading}
                retryingId={retryingId}
                onApprove={handleApprove}
                onCancel={(item) => setConfirmCancelId(item.id)}
                onRetry={handleRetry}
                onOpen={openQueueEntry}
              />
            ))}
            <div style={{ height: 12 }} />
          </div>
        )}
      </div>
    );
  }

  function renderQueueDetailView(entry: QueueEntry) {
    const badge = getComplexityBadge(entry.complexity);
    const isPendingApproval = entry.status.toLowerCase() === 'pending_approval';
    const isPendingReview = entry.status.toLowerCase() === 'pending_review';
    const canApprove = canApprovePrompts && isPendingApproval && !isHighComplexity(entry);
    const canCancel = canApprovePrompts && !TERMINAL_STATUSES.has(entry.status.toLowerCase());
    const showActionBar = isPendingApproval || isPendingReview;

    return (
      <div style={{ display: 'flex', flexDirection: 'column', flex: 1, overflow: 'hidden', background: orbitTokens.bg }}>
        <div style={{ flexShrink: 0, padding: '10px 14px 10px', background: orbitTokens.bgRaised, borderBottom: `1px solid ${orbitTokens.border}` }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <StatusPill status={queueStatusKind(entry.status)} />
            <span style={{ fontFamily: orbitTokens.mono, fontSize: 11, color: orbitTokens.textMuted }}>#{entry.number ?? entry.id}</span>
            <span style={{ marginLeft: 'auto', border: `1px solid ${badge.style.borderColor}`, background: badge.style.backgroundColor, color: badge.style.color, borderRadius: 999, padding: '2px 7px', fontSize: 10.5, fontWeight: 750 }}>{badge.label}</span>
          </div>
          <h3 style={{ margin: '8px 0 0', color: orbitTokens.textHi, fontSize: 15, lineHeight: 1.3 }}>{queueTitle(entry)}</h3>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 14 }}>
          <pre style={{ margin: 0, background: '#F5F3EE', borderRadius: 10, padding: 14, fontFamily: orbitTokens.mono, fontSize: 12.5, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: orbitTokens.textHi }}>
            {entry.prompt || '(No prompt body)'}
          </pre>
          {isHighComplexity(entry) && isPendingApproval && (
            <p style={{ margin: '12px 0 0', color: orbitTokens.red, background: orbitTokens.redDim, border: '1px solid rgba(178,58,58,0.30)', borderRadius: 9, padding: '8px 10px', fontSize: 12, lineHeight: 1.4 }}>
              High complexity prompts require desktop review before approval.
            </p>
          )}
        </div>
        {showActionBar && (
          <div style={{ flexShrink: 0, padding: '10px 14px', background: orbitTokens.bgRaised, borderTop: `1px solid ${orbitTokens.border}`, display: 'flex', gap: 8, alignItems: 'center' }}>
            {isPendingApproval && canApprove && (
              <ActionButton label={actionLoading === entry.id ? 'Approving...' : 'Approve'} tone="green" disabled={actionLoading === entry.id} onClick={() => handleApprove(entry)} />
            )}
            {isPendingApproval && canCancel && (
              <ActionButton label="Cancel" tone="red" disabled={actionLoading === entry.id} onClick={() => setConfirmCancelId(entry.id)} />
            )}
            {isPendingReview && (
              <span style={{ color: orbitTokens.textMuted, fontSize: 13 }}>Under review</span>
            )}
          </div>
        )}
      </div>
    );
  }

  function renderCompletionsView() {
    const chipItems = [
      { id: 'all', label: 'All', count: completions.length },
      { id: 'shipped', label: 'Shipped', count: completionSummary.shipped },
      { id: 'failed', label: 'Failed', count: completionSummary.failed },
      { id: 'today', label: 'Today' },
      { id: 'week', label: 'This week' },
    ];

    return (
      <>
        <div style={{ flexShrink: 0, background: orbitTokens.bgRaised, borderBottom: `1px solid ${orbitTokens.border}` }}>
          <div style={{ padding: '10px 14px 0' }}>
            <input
              value={completionSearch}
              onChange={(event) => setCompletionSearch(event.target.value)}
              placeholder="Search completions"
              aria-label="Search completions"
              style={{
                width: '100%',
                height: 40,
                borderRadius: 10,
                border: `1px solid ${orbitTokens.border}`,
                background: orbitTokens.surface,
                color: orbitTokens.textHi,
                padding: '0 12px',
                fontSize: 14,
                outline: 'none',
              }}
            />
          </div>
          <ChipRow items={chipItems} active={completionFilter} onChange={(id) => setCompletionFilter(id as CompletionFilter)} />
        </div>
        <div style={{ flex: 1, overflow: 'auto', background: orbitTokens.bg }}>
          {completionsLoading ? (
            <StateBlock label="Loading completions..." />
          ) : filteredCompletions.length === 0 ? (
            <StateBlock label="No matching completions" />
          ) : (
            <>
              {filteredCompletions.map((entry) => (
                <CompletionRow key={`${entry.number}-${entry.date}`} entry={entry} onOpen={openCompletionDetail} />
              ))}
              <div style={{ height: 12 }} />
            </>
          )}
        </div>
      </>
    );
  }

  function renderCompletionDetail(entry: CompletionEntry) {
    const verdict = resolveMobileVerdict(entry);
    const usesTerminalEvidenceLayout = verdict.status === 'partial' || verdict.status === 'failed';
    return (
      <div style={{ flex: 1, overflow: 'auto', padding: 14, background: orbitTokens.bg }}>
        <div style={cardStyle()}>
          <StatusPill status={completionStatusKind(verdict.status || entry.status)} />
          <h3 style={{ margin: '12px 0 8px', color: orbitTokens.textHi, fontSize: 17, lineHeight: 1.3 }}>{completionTitle(entry)}</h3>
          <DetailLine label="Status" value={verdict.label || entry.status || 'Unknown'} />
          <DetailLine label="Model tier" value={modelTier(entry.model)} />
          {entry.model && <DetailLine label="Model" value={entry.model} />}
          {entry.commitDisplay?.visible && (
            <div style={{ display: 'grid', gridTemplateColumns: '110px 1fr', gap: 8, marginTop: 8 }}>
              <span style={{ color: orbitTokens.textMuted, fontSize: 12 }}>Commit</span>
              <span style={{ color: orbitTokens.text, fontSize: 12 }}><PromptCommitDisplay display={entry.commitDisplay} /></span>
            </div>
          )}
          {entry.date && <DetailLine label="Date" value={formatDate(entry.date)} />}
          {usesTerminalEvidenceLayout ? (
            <div className="mt-3">
              <CompletionEvidence entry={entry} />
            </div>
          ) : entry.notes && (
            <p style={{ margin: '12px 0 0', color: orbitTokens.text, fontSize: 13, lineHeight: 1.45, whiteSpace: 'pre-wrap' }}>
              {entry.notes}
            </p>
          )}
        </div>
      </div>
    );
  }

  function renderDocsView() {
    if (docsState.loading) return <StateBlock label="Loading context files..." />;
    if (docsState.unavailable && docsState.data.length === 0) return <StateBlock label="Context files unavailable" detail="The context index endpoint could not be reached." />;
    if (docsState.data.length === 0) {
      return (
        <div style={{ display: 'grid', placeItems: 'center', minHeight: 180, padding: 24, color: orbitTokens.textMuted, fontSize: 13, textAlign: 'center' }}>
          <div>
            <div style={{ fontSize: 32, marginBottom: 8 }}>📄</div>
            <div style={{ color: orbitTokens.textHi, fontWeight: 700, marginBottom: 5 }}>No context files</div>
            <div style={{ maxWidth: 260, lineHeight: 1.45 }}>No .md files found in this project's context folder.</div>
          </div>
        </div>
      );
    }

    const formatSize = (bytes: number) => bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`;

    return (
      <div style={{ flex: 1, overflow: 'auto', padding: '12px 12px 18px', background: orbitTokens.bg }}>
        {docsState.data.map((file) => (
          <button
            key={file.filename}
            type="button"
            onClick={() => openDocDetail(file)}
            style={{ display: 'block', width: '100%', textAlign: 'left', marginBottom: 8, cursor: 'pointer', background: 'none', border: 'none', padding: 0, fontFamily: orbitTokens.sans }}
          >
            <div style={{ ...cardStyle(), display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ width: 27, height: 27, borderRadius: 7, background: `${accentColor}1A`, color: accentColor, display: 'grid', placeItems: 'center', fontSize: 12, fontWeight: 800, flexShrink: 0 }}>D</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ color: orbitTokens.textHi, fontSize: 14, fontWeight: 650, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{file.title || file.filename}</div>
                <div style={{ fontFamily: orbitTokens.mono, color: orbitTokens.textMuted, fontSize: 10.5, marginTop: 2 }}>{formatSize(file.sizeBytes)}</div>
              </div>
              <span style={{ color: orbitTokens.textDim, fontSize: 19, flexShrink: 0 }}>›</span>
            </div>
          </button>
        ))}
      </div>
    );
  }

  function renderDocsDetailView() {
    if (contextFileLoading) return <StateBlock label="Loading..." />;
    if (!selectedContextFile) return <StateBlock label="No file selected" />;
    return (
      <div style={{ flex: 1, overflow: 'auto', padding: '12px 12px 18px', background: orbitTokens.bg }}>
        <div style={cardStyle()}>
          {selectedContextFile.content.trim()
            ? renderMarkdown(selectedContextFile.content)
            : <InlineEmpty label="(Empty file)" />}
        </div>
      </div>
    );
  }

  function renderGitDeployView() {
    if (gitState.loading) return <StateBlock label="Loading git and deploy status..." />;
    const status = gitState.data.status;
    const files = changedFiles(status || undefined);
    const commits = gitState.data.commits;
    const deploy = gitState.data.deploy || undefined;

    return (
      <div style={{ flex: 1, overflow: 'auto', padding: '12px 12px 18px', background: orbitTokens.bg }}>
        {gitState.unavailable && <InlineNotice label="Some git or deploy data is unavailable" />}
        <div style={{ ...cardStyle(), marginBottom: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 18, color: accentColor, fontWeight: 800 }}>G</span>
            <h3 style={{ margin: 0, flex: 1, color: orbitTokens.textHi, fontSize: 15 }}>Git status</h3>
            <ReadOnlyBadge label={status?.dirty ? 'dirty' : 'clean'} tone={status?.dirty ? 'red' : 'green'} />
          </div>
          {!status ? (
            <InlineEmpty label="Git status unavailable" />
          ) : status.isRepo === false ? (
            <InlineEmpty label="This project is not a git repository" />
          ) : (
            <>
              <DetailLine label="Branch" value={status.branch || 'unknown'} mono />
              <DetailLine label="Changed" value={`${dirtyCount(status)} files`} />
              <DetailLine label="Ahead/behind" value={`${status.ahead || 0} ahead, ${status.behind || 0} behind`} />
              {status.conflictStatus && <DetailLine label="Conflicts" value={status.conflictStatus} />}
              {files.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <div style={{ color: orbitTokens.textMuted, fontSize: 11.5, marginBottom: 6 }}>Changed files</div>
                  {files.slice(0, 8).map((file) => (
                    <div key={file} style={{ fontFamily: orbitTokens.mono, color: orbitTokens.textHi, fontSize: 11.5, padding: '5px 0', borderTop: `1px solid ${orbitTokens.border}`, overflowWrap: 'anywhere' }}>{file}</div>
                  ))}
                  {files.length > 8 && <MiniEmpty label={`${files.length - 8} more files`} />}
                </div>
              )}
            </>
          )}
        </div>

        <div style={{ ...cardStyle(), marginBottom: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 18, color: accentColor, fontWeight: 800 }}>D</span>
            <h3 style={{ margin: 0, flex: 1, color: orbitTokens.textHi, fontSize: 15 }}>Deploy health</h3>
            <ReadOnlyBadge label={deploy?.status || 'unavailable'} tone={statusTone(deploy?.status || 'unavailable')} />
          </div>
          {deploy ? (
            <>
              <DetailLine label="Provider" value={deploy.provider ? String(deploy.provider) : 'none'} />
              <DetailLine label="Status" value={deployLabel(deploy)} />
              {deploy.checkedAt && <DetailLine label="Checked" value={formatDateTime(deploy.checkedAt)} />}
              {deploy.message && <DetailLine label="Message" value={deploy.message} />}
              {deploy.code && <DetailLine label="Code" value={deploy.code} mono />}
            </>
          ) : (
            <InlineEmpty label="Deploy health unavailable" />
          )}
        </div>

        <div style={cardStyle()}>
          <h3 style={{ margin: 0, color: orbitTokens.textHi, fontSize: 15 }}>Recent commits</h3>
          {commits.length === 0 ? (
            <InlineEmpty label="No commits found" />
          ) : (
            <div style={{ marginTop: 8 }}>
              {commits.map((commit, index) => (
                <CommitRow key={`${commit.hash || commit.shortHash || index}`} commit={commit} />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  function renderBuildsView() {
    const hasCapability = !!project.mobileBuilds;
    const activeId = activeBuildRef?.id || (runningBuild ? String(runningBuild.id) : '');
    const activeEngine = activeBuildRef?.engine || runningBuild?.engine;
    return (
      <div style={{ flex: 1, overflow: 'auto', padding: 14, background: orbitTokens.bg }}>
        {buildsState.unavailable && <InlineNotice label="Some build data is unavailable" />}
        {!hasCapability ? (
          <div style={{ ...cardStyle(), marginBottom: 12 }}>
            <h3 style={{ margin: 0, color: orbitTokens.textHi, fontSize: 16 }}>Mobile builds unavailable</h3>
            <p style={{ margin: '8px 0 0', color: orbitTokens.textMuted, fontSize: 13, lineHeight: 1.45 }}>
              This project does not advertise a mobileBuilds capability, so Ship is disabled. Existing build history remains visible below.
            </p>
          </div>
        ) : (
          <div style={{ ...cardStyle(), marginBottom: 12 }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <StatusPill status={activeId ? 'running' : shipTargets.length ? 'completed' : 'failed'} />
              <strong style={{ color: orbitTokens.textHi, fontSize: 15 }}>Ship mobile build</strong>
            </span>
            <p style={{ margin: '8px 0 0', color: orbitTokens.textMuted, fontSize: 12.5, lineHeight: 1.45 }}>
              {shipTargets.length ? 'Android uses local Dispatch; iOS selects a connected, capable Mac. Status and Dispatch logs refresh by polling.' : 'No supported Android or iOS ship targets are available for this project.'}
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
              {shipTargets.map((target) => (
                <button key={target.target} type="button" onClick={() => setSelectedShipTarget(target.target)} style={targetButtonStyle(selectedShipTarget === target.target, accentColor)}>
                  <span>{target.label}</span>
                  <small style={{ fontFamily: orbitTokens.mono, fontSize: 10.5, opacity: 0.75 }}>{target.store}{target.platform === 'ios' ? ' · connected Mac' : ''}</small>
                </button>
              ))}
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 9, marginTop: 12, color: orbitTokens.text, fontSize: 12.5 }}>
              <input type="checkbox" checked={skipUpload} onChange={(event) => setSkipUpload(event.target.checked)} style={{ accentColor }} />
              <span>Build without uploading to the store</span>
            </label>
            {shipNotice && <p style={{ margin: '10px 0 0', color: orbitTokens.green, fontSize: 12.5 }}>{shipNotice}</p>}
            {shipError && <p style={{ margin: '10px 0 0', color: orbitTokens.red, fontSize: 12.5 }}>{shipError}</p>}
            <div style={{ display: 'flex', gap: 8, marginTop: 13 }}>
              <ActionButton label={shipBusy ? 'Starting...' : activeId ? 'Build running' : 'Ship'} tone="green" disabled={shipBusy || !!activeId || shipTargets.length === 0} onClick={() => setShipOpen(true)} />
              {activeBuildRef?.engine === 'dispatch' && (
                <ActionButton label={cancelBuildBusy === activeId ? 'Cancelling...' : 'Cancel build'} tone="red" disabled={cancelBuildBusy === activeId} onClick={() => setConfirmBuildCancelId(activeId)} />
              )}
            </div>
          </div>
        )}
        {activeId && (
          <div style={{ ...cardStyle(), marginBottom: 12, background: '#1B1C19', borderColor: 'rgba(226,215,189,0.18)' }}>
            <h3 style={{ margin: '0 0 8px', color: '#F5F0E8', fontSize: 14 }}>{activeEngine === 'legacy' ? 'Live output' : 'Polled output'}</h3>
            {activeBuild?.version && activeBuild?.build_number != null && (
              <div style={{ marginBottom: 8, color: '#E2D7BD', fontFamily: orbitTokens.mono, fontSize: 11.5 }}>
                Resolved iOS {String(activeBuild.version)} ({String(activeBuild.build_number)})
              </div>
            )}
            {typeof activeBuild?.snapshot_digest === 'string' && activeBuild.snapshot_digest && (
              <div title={activeBuild.snapshot_digest} style={{ marginBottom: 8, color: '#E2D7BD', fontSize: 11.5 }}>
                Snapshot <span style={{ fontFamily: orbitTokens.mono }}>{activeBuild.snapshot_digest.slice(0, 12)}</span> identifies the exact project files copied for this build.
              </div>
            )}
            <pre style={{ margin: 0, maxHeight: 220, overflow: 'auto', color: '#E2D7BD', fontFamily: orbitTokens.mono, fontSize: 11.5, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
              {buildLogs.length ? buildLogs.join('\n') : activeBuildRef?.source === 'remote' ? `Polling remote Dispatch status for build #${activeId}...` : `Polling build #${activeId}...`}
            </pre>
          </div>
        )}
        <div style={cardStyle()}>
          <h3 style={{ margin: '0 0 8px', color: orbitTokens.textHi, fontSize: 16 }}>Unified build history</h3>
          {buildsState.loading ? (
            <StateBlock label="Loading builds..." />
          ) : allBuilds.length === 0 ? (
            <InlineEmpty label={buildsState.unavailable ? 'Build history unavailable' : 'No mobile builds recorded'} />
          ) : (
            allBuilds.map((build) => <BuildRow key={build._pbKey} build={build} />)
          )}
        </div>
      </div>
    );
  }

  function renderShipModal() {
    const selected = shipTargets.find((target) => target.target === selectedShipTarget) || shipTargets[0];
    return (
      <div style={sheetScrimStyle()} onClick={() => setShipOpen(false)}>
        <div style={bottomSheetStyle()} onClick={(event) => event.stopPropagation()}>
          <h3 style={{ margin: 0, color: orbitTokens.textHi, fontSize: 17 }}>Ship mobile build</h3>
          <p style={{ margin: '8px 0 12px', color: orbitTokens.textMuted, fontSize: 12.5, lineHeight: 1.45 }}>Choose one supported target from this project's mobileBuilds capability.</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {shipTargets.map((target) => (
              <button key={target.target} type="button" onClick={() => setSelectedShipTarget(target.target)} style={targetButtonStyle(selectedShipTarget === target.target, accentColor)}>
                <span>{target.label}</span>
                <small style={{ fontFamily: orbitTokens.mono, fontSize: 10.5, opacity: 0.75 }}>{target.target}</small>
              </button>
            ))}
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 9, marginTop: 14, color: orbitTokens.text, fontSize: 12.5 }}>
            <input type="checkbox" checked={skipUpload} onChange={(event) => setSkipUpload(event.target.checked)} style={{ accentColor }} />
            <span>Skip store upload</span>
          </label>
          {selected?.platform === 'ios' && !skipUpload && (
            <div style={{ marginTop: 14, padding: 11, border: `1px solid ${orbitTokens.border}`, borderRadius: 10, background: orbitTokens.surfaceLo }}>
              <strong style={{ display: 'block', color: orbitTokens.textHi, fontSize: 12.5 }}>iOS release numbers</strong>
              <p style={{ margin: '4px 0 10px', color: orbitTokens.textMuted, fontSize: 11.5, lineHeight: 1.4 }}>
                Optional. Leave blank to derive both values from App Store Connect before the build starts.
              </p>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <label style={{ color: orbitTokens.textMuted, fontSize: 10.5 }}>
                  Marketing version
                  <input
                    type="text"
                    inputMode="decimal"
                    placeholder="Auto (X.Y.Z)"
                    value={iosMarketingVersion}
                    onChange={(event) => setIosMarketingVersion(event.target.value)}
                    style={{ width: '100%', boxSizing: 'border-box', marginTop: 5, minHeight: 36, borderRadius: 8, border: `1px solid ${orbitTokens.border}`, background: orbitTokens.bg, color: orbitTokens.textHi, padding: '0 9px', fontFamily: orbitTokens.mono, fontSize: 12 }}
                  />
                </label>
                <label style={{ color: orbitTokens.textMuted, fontSize: 10.5 }}>
                  Build number
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="Auto"
                    value={iosBuildNumber}
                    onChange={(event) => setIosBuildNumber(event.target.value)}
                    style={{ width: '100%', boxSizing: 'border-box', marginTop: 5, minHeight: 36, borderRadius: 8, border: `1px solid ${orbitTokens.border}`, background: orbitTokens.bg, color: orbitTokens.textHi, padding: '0 9px', fontFamily: orbitTokens.mono, fontSize: 12 }}
                  />
                </label>
              </div>
            </div>
          )}
          {shipError && <p style={{ margin: '10px 0 0', color: orbitTokens.red, fontSize: 12.5 }}>{shipError}</p>}
          <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
            <button type="button" onClick={() => setShipOpen(false)} style={dialogButtonStyle(false)}>Close</button>
            <button type="button" onClick={openShipConfirm} disabled={!selected || shipBusy} style={dialogButtonStyle(true)}>
              {shipBusy ? 'Starting...' : skipUpload ? 'Build' : 'Review upload'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  function renderShipConfirm(target: ShipTarget) {
    return (
      <div style={sheetScrimStyle()}>
        <div style={{ ...cardStyle(), width: '100%', maxWidth: 360 }}>
          <h3 style={{ margin: '0 0 8px', fontSize: 18, color: orbitTokens.textHi }}>{skipUpload ? `Build ${target.label}?` : `Upload ${target.label}?`}</h3>
          <p style={{ margin: '0 0 18px', color: orbitTokens.textMuted, fontSize: 13, lineHeight: 1.45 }}>
            {skipUpload ? 'This will start a mobile build and skip the store upload step.' : `This can upload a real build to ${target.store}. Confirm before continuing.`}
          </p>
          <div style={{ display: 'flex', gap: 10 }}>
            <button type="button" onClick={() => setConfirmShipTarget(null)} style={dialogButtonStyle(false)}>Back</button>
            <button type="button" onClick={() => handleShipConfirmed(target)} disabled={shipBusy} style={dialogButtonStyle(true)}>
              {shipBusy ? 'Starting...' : skipUpload ? 'Start build' : 'Start upload build'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  function renderBuildCancelConfirm(buildId: string) {
    return (
      <div style={sheetScrimStyle()}>
        <div style={{ ...cardStyle(), width: '100%', maxWidth: 360 }}>
          <h3 style={{ margin: '0 0 8px', fontSize: 18, color: orbitTokens.textHi }}>Cancel this build?</h3>
          <p style={{ margin: '0 0 18px', color: orbitTokens.textMuted, fontSize: 13, lineHeight: 1.45 }}>This asks Orbit to abort build #{buildId}. Build cancellation cannot be undone.</p>
          <div style={{ display: 'flex', gap: 10 }}>
            <button type="button" onClick={() => setConfirmBuildCancelId(null)} style={dialogButtonStyle(false)}>Keep running</button>
            <button type="button" onClick={() => handleBuildCancel(buildId)} disabled={cancelBuildBusy === buildId} style={dialogButtonStyle(true)}>
              {cancelBuildBusy === buildId ? 'Cancelling...' : 'Cancel build'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  function renderCancelConfirm(entry: QueueEntry) {
    return (
      <div style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'rgba(40,28,16,0.52)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 18 }}>
        <div style={{ ...cardStyle(), width: '100%', maxWidth: 360 }}>
          <h3 style={{ margin: '0 0 8px', fontSize: 18, color: orbitTokens.textHi }}>Cancel this prompt?</h3>
          <p style={{ margin: '0 0 18px', color: orbitTokens.textMuted, fontSize: 13, lineHeight: 1.45 }}>
            This removes #{entry.number ?? entry.id} from {project.name}'s queue.
          </p>
          <div style={{ display: 'flex', gap: 10 }}>
            <button type="button" onClick={() => setConfirmCancelId(null)} style={dialogButtonStyle(false)}>
              Keep it
            </button>
            <button type="button" onClick={() => handleCancel(entry)} disabled={actionLoading === entry.id} style={dialogButtonStyle(true)}>
              {actionLoading === entry.id ? 'Cancelling...' : 'Cancel prompt'}
            </button>
          </div>
        </div>
      </div>
    );
  }
}

function ProjectHeader({ project, accentColor, onBack, queueCount }: { project: Project; accentColor: string; onBack: () => void; queueCount: number }) {
  return (
    <header style={{ flexShrink: 0, background: accentColor, color: '#fff', padding: '8px 6px 14px', paddingTop: 'calc(var(--orbit-safe-area-top, 0px) + 8px)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, minHeight: 40 }}>
        <button type="button" onClick={onBack} aria-label="Back to projects" style={headerButtonStyle()}>
          ‹
        </button>
        <span style={{ flex: 1, fontSize: 13, fontWeight: 650, color: 'rgba(255,255,255,0.88)' }}>Projects</span>
      </div>
      <div style={{ padding: '8px 14px 0', display: 'flex', alignItems: 'center', gap: 12 }}>
        <span style={{ width: 44, height: 44, borderRadius: 11, background: 'rgba(255,255,255,0.15)', border: '1px solid rgba(255,255,255,0.25)', display: 'grid', placeItems: 'center', fontSize: 19, fontWeight: 750 }}>
          {project.name.charAt(0).toUpperCase()}
        </span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: 'block', fontSize: 22, fontWeight: 750, lineHeight: 1.15, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{project.name}</span>
          <span style={{ display: 'block', fontFamily: orbitTokens.mono, fontSize: 11, color: 'rgba(255,255,255,0.78)', marginTop: 3 }}>{queueCount} active queue entries</span>
        </span>
      </div>
    </header>
  );
}

function SubHeader({ project, accentColor, title, subtitle, onBack }: { project: Project; accentColor: string; title: string; subtitle: string; onBack: () => void }) {
  return (
    <header style={{ flexShrink: 0, background: accentColor, color: '#fff', padding: '4px 6px 12px', paddingTop: 'calc(var(--orbit-safe-area-top, 0px) + 4px)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, minHeight: 44 }}>
        <button type="button" onClick={onBack} aria-label="Back" style={headerButtonStyle()}>
          ‹
        </button>
        <span style={{ fontSize: 13.5, fontWeight: 650, color: 'rgba(255,255,255,0.90)' }}>{project.name}</span>
      </div>
      <div style={{ padding: '4px 14px 0' }}>
        <div style={{ fontSize: 22, fontWeight: 750, lineHeight: 1.15 }}>{title}</div>
        <div style={{ fontFamily: orbitTokens.mono, fontSize: 11, color: 'rgba(255,255,255,0.78)', marginTop: 3 }}>{subtitle}</div>
      </div>
    </header>
  );
}

function SectionCard({ title, lead, count, icon, accentColor, children, onClick }: { title: string; lead: string; count?: number; icon: React.ReactNode; accentColor: string; children?: React.ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} style={{ ...cardStyle(), display: 'block', width: 'calc(100% - 24px)', margin: '10px 12px', textAlign: 'left', cursor: 'pointer' }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: children ? 10 : 0 }}>
        <span style={{ width: 31, height: 31, borderRadius: 8, background: `${accentColor}1A`, display: 'grid', placeItems: 'center', color: accentColor, flexShrink: 0 }}>
          {icon}
        </span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 7, color: orbitTokens.textHi, fontSize: 14.5, fontWeight: 750 }}>
            {title}
            {count != null && count > 0 && (
              <span style={{ fontFamily: orbitTokens.mono, fontSize: 11, color: orbitTokens.amberHi, background: orbitTokens.amberDim, border: `1px solid ${orbitTokens.amberLine}`, padding: '1px 7px', borderRadius: 999 }}>{count}</span>
            )}
          </span>
          <span style={{ display: 'block', fontFamily: orbitTokens.mono, fontSize: 10.5, color: orbitTokens.textMuted, marginTop: 3 }}>{lead}</span>
        </span>
        <span style={{ color: orbitTokens.textDim, fontSize: 19 }}>›</span>
      </span>
      {children}
    </button>
  );
}

function MiniQueueRow({ entry }: { entry: QueueEntry }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '7px 9px', background: orbitTokens.bg, borderRadius: 8, border: `1px solid ${orbitTokens.border}`, marginTop: 6 }}>
      <StatusPill status={queueStatusKind(entry.status)} />
      <span style={{ fontSize: 12, color: orbitTokens.textHi, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {queueTitle(entry)}
      </span>
    </div>
  );
}

function MiniEmpty({ label }: { label: string }) {
  return <div style={{ marginTop: 7, color: orbitTokens.textMuted, fontSize: 12, fontFamily: orbitTokens.mono }}>{label}</div>;
}

function QueueRow({ entry, canApprovePrompts, actionLoading, retryingId, onApprove, onCancel, onRetry, onOpen }: {
  entry: QueueEntry;
  canApprovePrompts: boolean;
  actionLoading: string | null;
  retryingId: string | null;
  onApprove: (entry: QueueEntry) => void;
  onCancel: (entry: QueueEntry) => void;
  onRetry: (entry: QueueEntry) => void;
  onOpen: (entry: QueueEntry) => void;
}) {
  const badge = getComplexityBadge(entry.complexity);
  const canApprove = canApprovePrompts && queueStatusKind(entry.status) === 'review' && !isHighComplexity(entry);
  const canCancel = canApprovePrompts && !TERMINAL_STATUSES.has(entry.status.toLowerCase());
  const hasActions = canApprove || isRetryableQueueEntry(entry) || canCancel;

  return (
    <div style={{ borderBottom: `1px solid ${orbitTokens.border}`, background: orbitTokens.bg }}>
      <button type="button" onClick={() => onOpen(entry)} style={{ display: 'block', width: '100%', padding: '12px 14px 8px', textAlign: 'left', background: 'none', border: 0, cursor: 'pointer', fontFamily: orbitTokens.sans }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <StatusPill status={queueStatusKind(entry.status)} />
          <span style={{ fontFamily: orbitTokens.mono, fontSize: 11, color: orbitTokens.textMuted }}>#{entry.number ?? entry.id}</span>
          <span style={{ marginLeft: 'auto', border: `1px solid ${badge.style.borderColor}`, background: badge.style.backgroundColor, color: badge.style.color, borderRadius: 999, padding: '2px 7px', fontSize: 10.5, fontWeight: 750 }}>{badge.label}</span>
          <span style={{ color: orbitTokens.textDim, fontSize: 19, marginLeft: 4 }}>›</span>
        </div>
        <div style={{ marginTop: 7, color: orbitTokens.textHi, fontSize: 14, fontWeight: 600, lineHeight: 1.35 }}>{queueTitle(entry)}</div>
      </button>
      {hasActions && (
        <div style={{ display: 'flex', gap: 8, padding: '0 14px 12px', flexWrap: 'wrap' }}>
          {canApprove && (
            <ActionButton label={actionLoading === entry.id ? 'Approving...' : 'Approve'} tone="green" disabled={actionLoading === entry.id} onClick={() => onApprove(entry)} />
          )}
          {isRetryableQueueEntry(entry) && (
            <ActionButton label={retryingId === entry.id ? 'Retrying...' : 'Retry'} tone="blue" disabled={actionLoading === entry.id} onClick={() => onRetry(entry)} />
          )}
          {canCancel && (
            <ActionButton label="Cancel" tone="red" disabled={actionLoading === entry.id} onClick={() => onCancel(entry)} />
          )}
        </div>
      )}
      {isHighComplexity(entry) && queueStatusKind(entry.status) === 'review' && (
        <p style={{ margin: hasActions ? '0 14px 12px' : '0 14px 12px', color: orbitTokens.red, background: orbitTokens.redDim, border: '1px solid rgba(178,58,58,0.30)', borderRadius: 9, padding: '8px 10px', fontSize: 12, lineHeight: 1.4 }}>
          High complexity prompts require desktop review before approval.
        </p>
      )}
    </div>
  );
}

function CompletionRow({ entry, onOpen }: { entry: CompletionEntry; onOpen: (entry: CompletionEntry) => void }) {
  const verdict = resolveMobileVerdict(entry);
  return (
    <button type="button" onClick={() => onOpen(entry)} style={{ display: 'block', width: '100%', padding: '12px 14px', border: 0, borderBottom: `1px solid ${orbitTokens.border}`, background: orbitTokens.bg, textAlign: 'left', fontFamily: orbitTokens.sans }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <StatusPill status={completionStatusKind(verdict.status || entry.status)} />
        <span style={{ fontFamily: orbitTokens.mono, fontSize: 11, color: orbitTokens.textMuted }}>#{entry.number}</span>
        <span style={{ marginLeft: 'auto', fontFamily: orbitTokens.mono, fontSize: 10.5, color: orbitTokens.amberHi, fontWeight: 750 }}>{modelTier(entry.model)}</span>
      </span>
      <span style={{ display: 'block', marginTop: 7, color: orbitTokens.textHi, fontSize: 14, fontWeight: 600, lineHeight: 1.35 }}>{completionTitle(entry)}</span>
      <span style={{ display: 'block', marginTop: 3, fontFamily: orbitTokens.mono, fontSize: 10.5, color: orbitTokens.textMuted }}>{formatDate(entry.date)}</span>
    </button>
  );
}

function PlaceholderView({ title, body }: { title: string; body: string }) {
  return (
    <div style={{ flex: 1, display: 'grid', placeItems: 'center', padding: 24, background: orbitTokens.bg }}>
      <div style={{ ...cardStyle(), width: '100%', maxWidth: 360, textAlign: 'center' }}>
        <h3 style={{ margin: 0, color: orbitTokens.textHi, fontSize: 18 }}>{title}</h3>
        <p style={{ margin: '8px 0 0', color: orbitTokens.textMuted, fontSize: 13, lineHeight: 1.45 }}>{body}</p>
      </div>
    </div>
  );
}

function StateBlock({ label, detail }: { label: string; detail?: string }) {
  return (
    <div style={{ display: 'grid', placeItems: 'center', minHeight: 140, padding: 24, color: orbitTokens.textMuted, fontSize: 13, textAlign: 'center' }}>
      <div>
        <div style={{ color: orbitTokens.textHi, fontWeight: 700, marginBottom: detail ? 5 : 0 }}>{label}</div>
        {detail && <div style={{ maxWidth: 290, lineHeight: 1.45 }}>{detail}</div>}
      </div>
    </div>
  );
}

function InlineNotice({ label }: { label: string }) {
  return (
    <div style={{ marginBottom: 10, padding: '9px 11px', borderRadius: 8, border: `1px solid ${orbitTokens.amberLine}`, background: orbitTokens.amberDim, color: orbitTokens.amberHi, fontSize: 12, lineHeight: 1.35 }}>
      {label}
    </div>
  );
}

function InlineEmpty({ label }: { label: string }) {
  return <div style={{ marginTop: 10, color: orbitTokens.textMuted, fontSize: 12, fontFamily: orbitTokens.mono, lineHeight: 1.4 }}>{label}</div>;
}

function ReadOnlyBadge({ label, tone }: { label: string; tone: 'green' | 'red' | 'amber' | 'blue' | 'neutral' }) {
  const color = tone === 'green' ? orbitTokens.green : tone === 'red' ? orbitTokens.red : tone === 'blue' ? orbitTokens.blue : tone === 'amber' ? orbitTokens.amberHi : orbitTokens.textMuted;
  const background = tone === 'green' ? orbitTokens.greenDim : tone === 'red' ? orbitTokens.redDim : tone === 'blue' ? orbitTokens.blueDim : tone === 'amber' ? orbitTokens.amberDim : orbitTokens.bgRaised;
  const border = tone === 'amber' ? orbitTokens.amberLine : color;
  return (
    <span style={{ border: `1px solid ${border}`, background, color, borderRadius: 999, padding: '2px 7px', fontSize: 10.5, fontWeight: 750, fontFamily: orbitTokens.mono }}>
      {label}
    </span>
  );
}

function CommitRow({ commit }: { commit: GitCommit }) {
  const subject = commit.subject || commit.message || 'Untitled commit';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderTop: `1px solid ${orbitTokens.border}` }}>
      <span style={{ width: 54, minHeight: 27, borderRadius: 7, background: orbitTokens.bgRaised, border: `1px solid ${orbitTokens.border}`, display: 'grid', placeItems: 'center', flexShrink: 0, fontFamily: orbitTokens.mono, fontSize: 10.5, fontWeight: 750, color: orbitTokens.amberHi }}>
        {commit.shortHash || (commit.hash || '').slice(0, 7) || 'commit'}
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'block', color: orbitTokens.textHi, fontSize: 12.5, fontWeight: 650, lineHeight: 1.3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{subject}</span>
        <span style={{ display: 'block', color: orbitTokens.textMuted, fontSize: 10.5, fontFamily: orbitTokens.mono, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {[commit.author, commit.date].filter(Boolean).join(' · ') || 'No commit metadata'}
        </span>
      </span>
    </div>
  );
}

function BuildRow({ build }: { build: UnifiedMobileBuild }) {
  const status = buildStatus(build);
  const metadata = [
    build.platform ? String(build.platform).toUpperCase() : '',
    build.version ? `v${String(build.version)}${build.build_number != null ? ` (${String(build.build_number)})` : ''}` : '',
    build.sourceNodeLabel || build.node || '',
  ].filter(Boolean).join(' · ');
  const snapshotDigest = typeof build.snapshot_digest === 'string' ? build.snapshot_digest : '';
  return (
    <div style={{ padding: '10px 0', borderTop: `1px solid ${orbitTokens.border}` }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <ReadOnlyBadge label={status} tone={statusTone(status)} />
        <ReadOnlyBadge label={build.engine === 'legacy' ? 'Legacy' : 'Dispatch'} tone={build.engine === 'legacy' ? 'neutral' : 'blue'} />
        <span style={{ flex: 1, minWidth: 0, color: orbitTokens.textHi, fontSize: 13, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{buildTargetLabel(build.target)}</span>
        <span style={{ color: orbitTokens.textMuted, fontSize: 10.5, fontFamily: orbitTokens.mono }}>{buildTimestamp(build)}</span>
      </div>
      {metadata && <div style={{ marginTop: 5, color: orbitTokens.textMuted, fontSize: 10.5, fontFamily: orbitTokens.mono }}>{metadata}</div>}
      {snapshotDigest && (
        <div title={snapshotDigest} style={{ marginTop: 5, color: orbitTokens.textMuted, fontSize: 10.5, lineHeight: 1.4 }}>
          Snapshot <span style={{ fontFamily: orbitTokens.mono, color: orbitTokens.blue }}>{snapshotDigest.slice(0, 12)}</span> · identifies the exact project files copied for this build
        </div>
      )}
      <div style={{ marginTop: 5, color: orbitTokens.text, fontSize: 12, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{buildResult(build)}</div>
    </div>
  );
}

function DetailLine({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div style={{ display: 'flex', gap: 10, marginTop: 8, alignItems: 'baseline' }}>
      <span style={{ width: 82, color: orbitTokens.textMuted, fontSize: 11.5 }}>{label}</span>
      <span style={{ flex: 1, minWidth: 0, color: orbitTokens.textHi, fontSize: 12.5, fontFamily: mono ? orbitTokens.mono : orbitTokens.sans, overflowWrap: 'anywhere' }}>{value}</span>
    </div>
  );
}

function ActionButton({ label, tone, disabled, onClick }: { label: string; tone: 'green' | 'blue' | 'red'; disabled: boolean; onClick: () => void }) {
  const color = tone === 'green' ? orbitTokens.green : tone === 'red' ? orbitTokens.red : orbitTokens.blue;
  const background = tone === 'green' ? orbitTokens.greenDim : tone === 'red' ? orbitTokens.redDim : orbitTokens.blueDim;
  return (
    <button type="button" disabled={disabled} onClick={onClick} style={{ minHeight: 38, borderRadius: 10, border: `1px solid ${color}`, background, color, padding: '0 12px', fontSize: 12.5, fontWeight: 750, opacity: disabled ? 0.55 : 1 }}>
      {label}
    </button>
  );
}

function targetButtonStyle(active: boolean, accentColor: string) {
  return {
    minHeight: 44,
    borderRadius: 10,
    border: `1px solid ${active ? accentColor : orbitTokens.border}`,
    background: active ? `${accentColor}1A` : orbitTokens.surfaceLo,
    color: active ? accentColor : orbitTokens.textHi,
    padding: '8px 11px',
    display: 'inline-flex',
    flexDirection: 'column' as const,
    alignItems: 'flex-start',
    justifyContent: 'center',
    gap: 2,
    fontSize: 12.5,
    fontWeight: 750,
    textAlign: 'left' as const,
  };
}

function sheetScrimStyle() {
  return {
    position: 'fixed' as const,
    inset: 0,
    zIndex: 55,
    background: 'rgba(40,28,16,0.52)',
    display: 'flex',
    alignItems: 'flex-end',
    justifyContent: 'center',
    padding: 14,
  };
}

function bottomSheetStyle() {
  return {
    ...cardStyle(),
    width: '100%',
    maxWidth: 430,
    borderRadius: 12,
    boxShadow: orbitTokens.shadowSheet,
    paddingBottom: 'calc(var(--orbit-safe-area-bottom, 0px) + 14px)',
  };
}

function headerButtonStyle() {
  return {
    width: 40,
    height: 40,
    border: 0,
    background: 'transparent',
    color: '#fff',
    display: 'grid',
    placeItems: 'center',
    cursor: 'pointer',
    fontSize: 32,
    lineHeight: 1,
  };
}

function cardStyle() {
  return {
    background: orbitTokens.surface,
    border: `1px solid ${orbitTokens.border}`,
    borderRadius: 8,
    boxShadow: orbitTokens.shadowCard,
    padding: 14,
    color: orbitTokens.text,
    fontFamily: orbitTokens.sans,
  };
}

function dialogButtonStyle(destructive: boolean) {
  return {
    flex: 1,
    minHeight: 44,
    borderRadius: 10,
    border: `1px solid ${destructive ? orbitTokens.red : orbitTokens.border}`,
    background: destructive ? orbitTokens.red : orbitTokens.surfaceLo,
    color: destructive ? '#fff' : orbitTokens.textHi,
    fontSize: 13,
    fontWeight: 750,
  };
}

function sectionGlyphStyle(color: string) {
  return {
    color,
    fontSize: 13,
    fontWeight: 800,
    lineHeight: 1,
  };
}
