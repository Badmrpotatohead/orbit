import { Fragment, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { api, ApolloReviewDecision, ApolloReviewPatch, CompletionEntry, CompletionReportIntegrity, Project, QueueEntry, ShippingHealth, isRetryableQueueEntry } from '../services/api';
import { offlineQueue } from '../services/offlineQueue';
import { SSE_EVENT } from '../hooks/useEventStream';
import { Icon } from './mobile/Icon';
import { orbitTokens } from './mobile/tokens';
import { DiaryFrame } from './mobile/DiaryFrame';
import { resolveMobileVerdict, SETTLING_LABEL } from './mobile/verdict';
import { CompletionEvidence } from './mobile/CompletionEvidence';
import { PromptCommitDisplay } from './mobile/PromptCommitDisplay';
import {
  MOBILE_PROMPT_STATUS_CATEGORY_MAP,
  mobilePromptStatusCategory,
  mobilePromptStatusLabel,
} from './mobile/promptStatusVisibility.js';
import { currentApprovalDecision, currentlyApprovable } from './mobile/pipelineApprovalState.js';
import { publishQueueSnapshot } from './mobile/pipelineQueueSnapshot.js';
import { createPipelineRefreshSingleFlight } from './mobile/pipelineRefreshSingleFlight.js';
import { sortPipelineEntries } from './mobile/pipelineOrdering.js';
import { approveOnPhone, phoneApprovalErrorMessage } from '../services/phoneApproval';

type Filter = 'all' | 'pending' | 'running' | 'completed' | 'errors';

function isAllocationCollisionArtifact(entry: QueueEntry): boolean {
  let metadata: unknown = entry.metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { return false; }
  }
  if (!metadata || typeof metadata !== 'object') return false;
  const record = metadata as Record<string, unknown>;
  return record.allocationCollisionArtifact === true
    || record.collisionDisposition === 'skipped_after_post_allocation_check';
}

type QueuePauseStatus = {
  paused: boolean;
  running: number;
  held: number;
  blockedProjects?: Array<{
    project: string;
    reason?: { headline?: string; detail?: string; reason?: string; type?: string } | string | null;
    running: number;
    held: number;
    recovery?: string;
  }>;
};

type RetryModelProvider = {
  provider: string;
  models: string[];
};

function completionReportIntegrityFor(entry: QueueEntry, comp?: CompletionEntry): CompletionReportIntegrity | null {
  if (comp?.reportIntegrity?.displayWarning) return comp.reportIntegrity;
  return entry.reportIntegrity?.displayWarning ? entry.reportIntegrity : null;
}

function CompletionReportWarning({ integrity }: { integrity: CompletionReportIntegrity }) {
  return (
    <div className="rounded-md border-l-4 border-amber-500 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900" data-orbit-report-integrity>
      <p className="font-semibold">⚠ {integrity.presentationHeadline || 'Completion report needs review'}</p>
      {(integrity.presentationIssues || []).map((issue, index) => (
        <p className="mt-1" key={`${issue.code || 'issue'}-${index}`}>{issue.message}</p>
      ))}
    </div>
  );
}

const STATUS_COLORS: Record<string, string> = {
  pending: 'bg-yellow-500',
  pending_approval: 'bg-purple-500',
  approved: 'bg-green-500',
  running: 'bg-blue-500',
  finalizing: 'bg-blue-500',
  evidence_incomplete: 'bg-blue-500',
  coordinating: 'bg-slate-500',
  completed: 'bg-emerald-500',
  shipped: 'bg-emerald-500',
  integrated_not_published: 'bg-emerald-600',
  failed: 'bg-red-500',
  partial: 'bg-amber-500',
  not_merged: 'bg-amber-500',
  finalizing_blocked: 'bg-amber-600',
  cancelled: 'bg-gray-500',
};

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
  ludicrous: {
    label: 'LUDICROUS',
    style: {
      color: '#7c3aed',
      borderColor: 'rgba(124,58,237,0.42)',
      backgroundColor: 'rgba(124,58,237,0.08)',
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

const COMPLEXITY_PRESENTATION = {
  low: { color: '#16a34a', dollarTier: '$' },
  medium: { color: '#2563EB', dollarTier: '$$' },
  high: { color: '#d97706', dollarTier: '$$$' },
  ludicrous: { color: '#7c3aed', dollarTier: '$$$$' },
} as const;

const PROJECT_COLORS: Record<string, string> = {};
const COLOR_POOL = ['#0EA5E9', '#8B5CF6', '#F59E0B', '#10B981', '#EF4444', '#EC4899', '#6366F1'];
function getProjectColor(name: string): string {
  if (!PROJECT_COLORS[name]) {
    PROJECT_COLORS[name] = COLOR_POOL[Object.keys(PROJECT_COLORS).length % COLOR_POOL.length];
  }
  return PROJECT_COLORS[name];
}

function normalizeComplexity(c: string | undefined): 'low' | 'medium' | 'high' | 'ludicrous' | 'unknown' {
  const lower = (c ?? '').toLowerCase().trim();
  if (lower === 'low') return 'low';
  if (lower === 'medium' || lower === 'med') return 'medium';
  if (lower === 'high' || lower.startsWith('high_')) return 'high';
  if (lower === 'ludicrous') return 'ludicrous';
  return 'unknown';
}

function isLudicrousComplexity(c: string | undefined): boolean {
  return (c ?? '').toLowerCase().trim() === 'ludicrous';
}

function getComplexityBadge(complexity: string | undefined) {
  return COMPLEXITY_BADGE_STYLES[normalizeComplexity(complexity)];
}

function getComplexityPresentation(complexity: string | undefined) {
  const tier = normalizeComplexity(complexity);
  return tier === 'unknown' ? null : COMPLEXITY_PRESENTATION[tier];
}

function coordinatorLaunchFor(entry: QueueEntry): Record<string, unknown> | null {
  const raw = entry.metadata;
  let metadata: Record<string, unknown> | null = null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) metadata = raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
    } catch { /* legacy rows may contain malformed metadata */ }
  }
  const launch = metadata?.coordinatorLaunch;
  return launch && typeof launch === 'object' && !Array.isArray(launch) ? launch as Record<string, unknown> : null;
}

function promptNumberAllocationFor(entry: QueueEntry): { emergency: boolean; warning: string | null } {
  const raw = entry.metadata;
  let metadata: Record<string, unknown> | null = null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) metadata = raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
    } catch { /* legacy rows may contain malformed metadata */ }
  }
  const warning = typeof metadata?.promptNumberAllocationWarning === 'string'
    ? metadata.promptNumberAllocationWarning.trim()
    : '';
  return { emergency: metadata?.promptNumberEmergency === true, warning: warning || null };
}

function unqueueReturnFor(entry: QueueEntry): { approvedAt: string } | null {
  const raw = entry.metadata;
  const metadata = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : typeof raw === 'string'
      ? (() => { try { const parsed = JSON.parse(raw) as unknown; return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null; } catch { return null; } })()
      : null;
  const value = metadata?.unqueueReturn;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const approvedAt = (value as Record<string, unknown>).approvedAt;
  return typeof approvedAt === 'string' && approvedAt ? { approvedAt } : null;
}

function retrySupersededFor(entry: QueueEntry): NonNullable<QueueEntry['retrySuperseded']> | null {
  if (entry.retrySuperseded) return entry.retrySuperseded;
  const raw = entry.metadata;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const value = (raw as Record<string, unknown>).retrySuperseded;
    return value && typeof value === 'object' ? value as NonNullable<QueueEntry['retrySuperseded']> : null;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const value = parsed.retrySuperseded;
      return value && typeof value === 'object' ? value as NonNullable<QueueEntry['retrySuperseded']> : null;
    } catch { /* legacy malformed metadata */ }
  }
  return null;
}

function retryLineageFor(entry: QueueEntry): NonNullable<QueueEntry['retryLineage']> | null {
  if (entry.retryLineage) return entry.retryLineage;
  const raw = entry.metadata;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const value = (raw as Record<string, unknown>).retryLineage;
    return value && typeof value === 'object' ? value as NonNullable<QueueEntry['retryLineage']> : null;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const value = parsed.retryLineage;
      return value && typeof value === 'object' ? value as NonNullable<QueueEntry['retryLineage']> : null;
    } catch { /* legacy malformed metadata */ }
  }
  return null;
}

type EvidenceAutoTriage = {
  tier?: number;
  decision?: string;
  reason?: string;
  files?: string[];
  workingDiffHash?: string;
  frontierQueueRowId?: number | string;
  frontierPromptNumber?: number | string | null;
  history?: Array<{ tier?: number; decision?: string; reason?: string | null }>;
};

function evidenceAutoTriageFor(entry: QueueEntry): EvidenceAutoTriage | null {
  const evidence = entry.terminalReason?.evidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
  const triage = (evidence as Record<string, unknown>).autoTriage;
  return triage && typeof triage === 'object' && !Array.isArray(triage)
    ? triage as EvidenceAutoTriage
    : null;
}

function attributionSourceFor(entry: QueueEntry, comp?: CompletionEntry): string | null {
  const sources = [comp?.terminalReason?.evidence, entry.terminalReason?.evidence];
  for (const evidence of sources) {
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) continue;
    const attribution = (evidence as Record<string, unknown>).attribution;
    if (!attribution || typeof attribution !== 'object' || Array.isArray(attribution)) continue;
    const source = String((attribution as Record<string, unknown>).source || '').trim();
    if (source) return source;
  }
  return null;
}

function extractTitle(prompt: string | undefined): string {
  if (!prompt) return 'Untitled prompt';
  const first = prompt.split('\n')[0];
  const match = first.match(/—\s*(.+)/);
  return match ? match[1].trim() : first.slice(0, 80);
}

const TERMINAL_STATUSES = new Set(Object.entries(MOBILE_PROMPT_STATUS_CATEGORY_MAP)
  .filter(([, category]) => category === 'completed')
  .map(([status]) => status));
const RUNNING_STATUSES = new Set(Object.entries(MOBILE_PROMPT_STATUS_CATEGORY_MAP)
  .filter(([, category]) => category === 'running')
  .map(([status]) => status));
const OUTPUT_TAIL_MAX = 8192;
const EDITABLE_PROMPT_STATUSES = new Set([
  'pending', 'pending_review', 'pending_approval', 'staged', 'staged-approved', 'waiting',
]);

type PromptDetail = {
  status: 'loading' | 'loaded' | 'error';
  content?: string;
  error?: string;
};

function isPromptEditable(entry: QueueEntry): boolean {
  return EDITABLE_PROMPT_STATUSES.has(String(entry.status || '').toLowerCase());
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

function completionKey(project: string, number: string | number): string {
  return `${String(project || '').trim().toLowerCase()}:${String(number ?? '').trim().toLowerCase()}`;
}

function completionQueueRowId(entry: QueueEntry, comp: CompletionEntry | undefined): string | number | null {
  return entry.queueRowId ?? comp?.queueRowId ?? (/^\d+$/.test(String(entry.id)) ? entry.id : null);
}

function completionPromptNumber(entry: QueueEntry, comp: CompletionEntry | undefined): string | number | null {
  return entry.promptNumber ?? entry.number ?? comp?.number ?? null;
}

function completionNodeLabel(sourceNode: string | null | undefined, localNodeName: string | null): string {
  const source = String(sourceNode || '').trim();
  const local = String(localNodeName || '').trim();
  const isRemote = Boolean(source && local && source.toLowerCase() !== local.toLowerCase());
  if (!isRemote) return 'Local';
  const short = source.split('-')[0];
  return short.length > 8 ? `${short.slice(0, 8)}…` : short;
}

function parseCompletionTime(value: string | undefined): number | null {
  if (!value) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(value.trim())
    ? value.trim().replace(' ', 'T') + (/[+Z]/.test(value) ? '' : 'Z')
    : value;
  const ms = new Date(normalized).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function completionDuration(entry: QueueEntry): string | null {
  const started = parseCompletionTime(entry.startedAt);
  const completed = parseCompletionTime(entry.completedAt || entry.updated);
  if (started == null || completed == null || completed < started) return null;
  const seconds = Math.max(0, Math.floor((completed - started) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${remainder}s`;
  return `${remainder}s`;
}

function completionFinishedLabel(entry: QueueEntry, comp: CompletionEntry | undefined): string {
  const completed = parseCompletionTime(entry.completedAt || entry.updated || comp?.date || entry.created);
  if (completed == null) return 'finished';
  const seconds = Math.max(0, Math.floor((Date.now() - completed) / 1000));
  if (seconds < 60) return 'finished just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `finished ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `finished ${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `finished ${days}d ago`;
}

function completionFiles(comp: CompletionEntry | undefined): string[] {
  const files = comp?.changedFiles?.length ? comp.changedFiles : comp?.files;
  return Array.isArray(files) ? files.map(String).filter(Boolean) : [];
}

function qaLabel(comp: CompletionEntry | undefined): { label: string; className: string } | null {
  if (!comp?.qaEnabledDate) return null;
  const qa = comp.qaResult;
  const state = typeof qa === 'string'
    ? qa
    : typeof qa === 'object' && qa !== null
      ? String(qa.state ?? '')
      : '';
  const normalized = state.trim().toLowerCase();
  const failCount = typeof qa === 'object' && qa !== null ? Number(qa.failCount || 0) : 0;
  if (normalized === 'pass') return { label: 'Passed', className: 'text-emerald-600 border-emerald-200 bg-emerald-50' };
  if (normalized === 'fail') return { label: `Failed${failCount ? ` (${failCount})` : ''}`, className: 'text-red-600 border-red-200 bg-red-50' };
  if (normalized === 'flaky') return { label: 'Flaky', className: 'text-yellow-700 border-yellow-200 bg-yellow-50' };
  if (normalized === 'setup_error') return { label: 'Setup error', className: 'text-purple-600 border-purple-200 bg-purple-50' };
  if (normalized === 'pending') return { label: 'Running', className: 'text-amber-700 border-amber-200 bg-amber-50' };
  if (normalized === 'skipped' || normalized === 'excluded') return { label: normalized === 'skipped' ? 'Skipped' : 'Excluded', className: 'text-orbit-muted border-orbit-border bg-orbit-bg' };
  return { label: 'Not run', className: 'text-orbit-muted border-orbit-border bg-orbit-bg' };
}

type PromptVerificationItem = {
  item: string;
  status: 'pass' | 'fail' | 'timeout' | 'spawn-failure' | 'queue-starvation' | 'not-run' | 'unreported';
  evidence?: string;
  provenance?: 'orbit' | 'agent';
  executed?: boolean;
  runnable?: boolean;
  command?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
};

type PromptVerificationContract = NonNullable<CompletionReportIntegrity['verificationContract']>;

function promptVerificationContract(entry: QueueEntry, comp: CompletionEntry | undefined): PromptVerificationContract | null {
  // A queue row with an explicit absent contract has not produced a report yet.
  // Do not let an older completion projection with the same prompt number
  // manufacture verification state for this pending/running attempt.
  if (entry.reportIntegrity && !entry.reportIntegrity.verificationContract) return null;
  const sources = [entry.reportIntegrity, comp?.reportIntegrity];
  for (const integrity of sources) {
    const contract = integrity?.verificationContract;
    if (!contract?.required) continue;
    if (contract.predatesContract) return contract;
    const value = contract.items;
    if (!Array.isArray(value) || value.length === 0) continue;
    const items = value.map((candidate): PromptVerificationItem => {
      const item = candidate && typeof candidate === 'object' ? candidate as Record<string, unknown> : {};
      const status = String(item.status || '').toLowerCase();
      return {
        item: String(item.item || '').trim(),
        status: status === 'pass' ? 'pass'
          : status === 'fail' ? 'fail'
            : status === 'timeout' ? 'timeout'
              : status === 'spawn-failure' ? 'spawn-failure'
                : status === 'queue-starvation' ? 'queue-starvation'
                : status === 'not-run' ? 'not-run' : 'unreported',
        evidence: String(item.evidence || '').trim() || undefined,
        provenance: item.provenance === 'orbit' ? 'orbit' : 'agent',
        executed: item.executed !== false,
        runnable: item.runnable === true,
        command: typeof item.command === 'string' ? item.command : null,
        exitCode: Number.isInteger(item.exitCode) ? Number(item.exitCode) : null,
        durationMs: Number.isFinite(Number(item.durationMs)) ? Number(item.durationMs) : null,
      };
    }).filter(candidate => candidate.item);
    return { ...contract, items };
  }
  return null;
}

function PromptVerificationChecklist({ contract }: { contract: PromptVerificationContract | null }) {
  if (!contract?.required) return null;
  if (contract.predatesContract) {
    return <p className="text-xs text-orbit-muted" data-orbit-prompt-verification>Verification: predates contract</p>;
  }
  const items = contract.items as PromptVerificationItem[];
  if (items.length === 0) return null;
  const answered = Number.isFinite(contract.answeredCount)
    ? Number(contract.answeredCount)
    : items.filter(item => item.status !== 'unreported').length;
  const needsOperator = items.length - answered;
  return (
    <details className="text-xs text-orbit-muted" data-orbit-prompt-verification>
      <summary className="cursor-pointer font-semibold">{contract.summary || `Verification: ${answered} of ${items.length} checked${needsOperator ? `, ${needsOperator} need${needsOperator === 1 ? 's' : ''} you` : ''}`}</summary>
      <div className="mt-2 space-y-2">{items.map((item, index) => {
        const presentation = item.status === 'pass'
          ? { mark: '✓', label: 'Passed', className: 'border-emerald-200 bg-emerald-50 text-emerald-700' }
          : item.status === 'fail'
            ? { mark: '×', label: 'Failed', className: 'border-red-200 bg-red-50 text-red-700' }
            : item.status === 'timeout'
              ? { mark: '⏱', label: 'Timed out', className: 'border-orange-200 bg-orange-50 text-orange-800' }
              : item.status === 'spawn-failure'
                ? { mark: '!', label: 'Spawn failure', className: 'border-purple-200 bg-purple-50 text-purple-800' }
              : item.status === 'queue-starvation'
                ? { mark: '⌛', label: 'Queue starvation', className: 'border-orange-200 bg-orange-50 text-orange-800' }
            : item.status === 'not-run'
              ? { mark: '–', label: 'Not run', className: 'border-amber-200 bg-amber-50 text-amber-800' }
              : { mark: '?', label: 'Unanswered', className: 'border-slate-300 bg-slate-50 text-slate-700' };
        const provenance = item.provenance === 'orbit' ? 'orbit' : 'agent';
        const provenanceLabel = provenance === 'orbit'
          ? item.executed === false ? 'Orbit did not execute' : 'Orbit executed'
          : item.status === 'unreported' ? item.runnable ? 'Awaiting Orbit execution' : 'Needs operator' : 'Agent reported';
        return (
          <div key={`${index}-${item.item}`} data-verification-provenance={provenance} className={`rounded-lg border px-3 py-2 ${presentation.className}`}>
            <div className="flex items-start gap-2">
              <span className="font-mono text-xs font-bold" aria-hidden="true">{presentation.mark}</span>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold leading-relaxed">{item.item}</p>
                <p className="mt-0.5 text-[10px] font-semibold uppercase tracking-wide">{presentation.label}</p>
                <p className="mt-0.5 text-[9px] font-bold uppercase tracking-wider opacity-75">{provenanceLabel}</p>
                {item.status !== 'unreported' && item.evidence && <p className="mt-1 break-words text-[11px] leading-relaxed opacity-90">{item.evidence}</p>}
              </div>
            </div>
          </div>
        );
      })}</div>
    </details>
  );
}

function CompletionCheckRow({ check, label }: { check: NonNullable<NonNullable<CompletionEntry['checks']>['semantic_diff']>; label: string }) {
  const count = Math.max(0, Number(check.findingCount || 0));
  const unreadable = check.status === 'unreadable' || check.outcome === 'unreadable';
  const chip = unreadable ? 'Unreadable' : count ? `${count} finding${count === 1 ? '' : 's'}` : 'Clean';
  const chipClass = unreadable
    ? 'text-orbit-muted border-orbit-border bg-orbit-bg'
    : count
      ? check.severity === 'high'
        ? 'text-red-600 border-red-200 bg-red-50'
        : 'text-amber-700 border-amber-200 bg-amber-50'
      : 'text-emerald-600 border-emerald-200 bg-emerald-50';
  return (
    <div className="rounded-lg border border-orbit-border bg-orbit-bg/30 px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[11px] text-orbit-muted">{label}</span>
        <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${chipClass}`}>{chip}</span>
      </div>
      {check.summary && (
        <p className="mt-1 text-xs leading-relaxed text-orbit-muted">{check.summary}</p>
      )}
    </div>
  );
}

function reviewFindings(reviewText: string | null | undefined): string[] {
  const text = reviewText?.trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as { findings?: unknown };
    if (Array.isArray(parsed.findings)) {
      return parsed.findings.map((finding) => {
        if (typeof finding === 'string') return finding.trim();
        if (finding && typeof finding === 'object') {
          const record = finding as Record<string, unknown>;
          return String(record.message ?? record.finding ?? record.summary ?? record.description ?? '').trim();
        }
        return '';
      }).filter(Boolean);
    }
  } catch {
    // Legacy Apollo reviews are plain text and are rendered below.
  }
  return [text];
}

type ApolloFinding = {
  id: string;
  message: string;
  section: string | null;
  recommendation: string | null;
  patches: ApolloReviewPatch[];
};

type ApolloDecisionDraft = Record<string, ApolloReviewDecision>;

function apolloReviewSignature(value: string | null | undefined): string {
  const text = String(value || '');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `apollo-${(hash >>> 0).toString(36)}`;
}

function apolloFindingId(value: Record<string, unknown>, index: number): string {
  const explicit = value.id ?? value.findingId ?? value.finding_id;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const material = [
    index,
    value.section ?? value.affectedSection ?? value.affected_section ?? '',
    value.message ?? value.finding ?? value.summary ?? value.description ?? '',
    value.recommendation ?? value.recommendedAction ?? value.recommended_action ?? '',
    JSON.stringify(value.patches ?? value.patch ?? value.proposedRevision ?? value.proposed_revision ?? ''),
  ].join('\u0000');
  return `finding-${apolloReviewSignature(material)}`;
}

function asApolloPatches(value: unknown): ApolloReviewPatch[] {
  const raw = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : [];
  return raw.filter((patch): patch is Record<string, unknown> => Boolean(patch && typeof patch === 'object'))
    .filter((patch) => typeof patch.anchor === 'string' && typeof patch.replacement === 'string')
    .map((patch) => ({ anchor: patch.anchor as string, replacement: patch.replacement as string }));
}

function apolloFindingsForReview(reviewText: string | null | undefined): { findings: ApolloFinding[]; globalPatches: ApolloReviewPatch[]; fullReview: string } {
  const fullReview = String(reviewText || '').trim();
  if (!fullReview) return { findings: [], globalPatches: [], fullReview: '' };
  try {
    const parsed = JSON.parse(fullReview) as Record<string, unknown>;
    const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
    const globalPatches = asApolloPatches(parsed.patches);
    const findings = rawFindings.map((finding, index): ApolloFinding | null => {
      const record = typeof finding === 'string' ? { message: finding } : finding && typeof finding === 'object' ? finding as Record<string, unknown> : null;
      if (!record) return null;
      const message = String(record.message ?? record.finding ?? record.summary ?? record.description ?? '').trim();
      if (!message) return null;
      return {
        id: apolloFindingId(record, index),
        message,
        section: String(record.section ?? record.affectedSection ?? record.affected_section ?? '').trim() || null,
        recommendation: String(record.recommendation ?? record.recommendedAction ?? record.recommended_action ?? '').trim() || null,
        patches: asApolloPatches(record.patches ?? record.patch ?? record.proposedRevision ?? record.proposed_revision),
      };
    }).filter((finding): finding is ApolloFinding => finding !== null);
    return { findings, globalPatches, fullReview };
  } catch {
    return { findings: [{ id: `finding-${apolloReviewSignature(fullReview)}`, message: fullReview, section: null, recommendation: null, patches: [] }], globalPatches: [], fullReview };
  }
}

function persistedApolloDecisions(entry: QueueEntry, reviewText: string | null | undefined): ApolloDecisionDraft {
  const metadata = entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata)
    ? entry.metadata as Record<string, unknown> : null;
  const state = metadata?.apolloReviewDecisions;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
  const record = state as Record<string, unknown>;
  if (record.reviewId !== apolloReviewSignature(reviewText)) return {};
  const decisions = Array.isArray(record.decisions) ? record.decisions : [];
  return decisions.reduce<ApolloDecisionDraft>((result, value) => {
    if (!value || typeof value !== 'object') return result;
    const decision = value as Record<string, unknown>;
    const findingId = String(decision.findingId || '');
    const state = decision.state;
    if (!findingId || !['unresolved', 'accepted', 'rejected'].includes(String(state))) return result;
    result[findingId] = {
      findingId,
      state: state as ApolloReviewDecision['state'],
      rejectionReason: typeof decision.rejectionReason === 'string' ? decision.rejectionReason : null,
      override: decision.provenance === 'operator_override',
    };
    return result;
  }, {});
}

function applyApolloPatchPreview(original: string, patches: ApolloReviewPatch[]): { preview: string; complete: boolean } {
  let preview = original;
  for (const patch of patches) {
    const position = preview.indexOf(patch.anchor);
    if (position < 0 || preview.indexOf(patch.anchor, position + patch.anchor.length) >= 0) return { preview: original, complete: false };
    preview = `${preview.slice(0, position)}${patch.replacement}${preview.slice(position + patch.anchor.length)}`;
  }
  return { preview, complete: true };
}

function isBlockingApolloVerdict(verdict: string | null | undefined): boolean {
  return !['', 'READY', 'REVIEW_UNAVAILABLE'].includes(String(verdict || '').trim().toUpperCase());
}

interface ComplexityAssessment {
  declared?: string;
  recommended?: string;
  reason?: string;
}

function reviewComplexityAssessment(reviewText: string | null | undefined): ComplexityAssessment | null {
  const text = reviewText?.trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { complexityAssessment?: unknown };
    if (!parsed.complexityAssessment || typeof parsed.complexityAssessment !== 'object') return null;
    const assessment = parsed.complexityAssessment as Record<string, unknown>;
    const recommended = typeof assessment.recommended === 'string' ? assessment.recommended.trim() : '';
    if (!recommended) return null;
    return {
      declared: typeof assessment.declared === 'string' ? assessment.declared.trim() : undefined,
      recommended,
      reason: typeof assessment.reason === 'string' ? assessment.reason.trim() : undefined,
    };
  } catch {
    return null;
  }
}

function complexitySuggestion(
  reviewText: string | null | undefined,
  declaredComplexity: string | undefined,
): ComplexityAssessment | null {
  const assessment = reviewComplexityAssessment(reviewText);
  const recommended = assessment?.recommended;
  const declared = assessment?.declared || declaredComplexity;
  if (!recommended || recommended.toUpperCase() === 'SAME' || !declared) return null;
  return normalizeComplexity(recommended) === normalizeComplexity(declared) ? null : assessment;
}

function CompletionDetail({
  entry,
  comp,
  localNodeName,
  onViewLog,
  onBumpComplexity,
  complexityBumped,
  complexityBumpLoading,
}: {
  entry: QueueEntry;
  comp: CompletionEntry | undefined;
  localNodeName: string | null;
  onViewLog: (entry: QueueEntry, comp: CompletionEntry | undefined) => void;
  onBumpComplexity: (entry: QueueEntry, complexity: string) => void;
  complexityBumped: boolean;
  complexityBumpLoading: boolean;
}) {
  const files = completionFiles(comp);
  const qa = qaLabel(comp);
  const checks = comp?.checks;
  const verdict = resolveMobileVerdict(entry, comp);
  // #6067 — never default to "Shipped" for a row that is still settling; the
  // resolver hands back the integrating label for exactly that window.
  const resultLabel = verdict.label || (entry.status === 'failed' ? 'Failed' : 'Shipped');
  const terminalHeadline = comp?.terminalReason?.headline;
  const reportIntegrity = completionReportIntegrityFor(entry, comp);
  const canonicalIntegrity = comp?.reportIntegrity || entry.reportIntegrity;
  const reviewVerdict = entry.reviewVerdict ?? comp?.reviewVerdict;
  const reviewText = entry.reviewText ?? comp?.reviewText;
  const reviewSkipped = entry.reviewSkipped ?? comp?.reviewSkipped;
  const reviewAck = entry.reviewAck ?? comp?.reviewAck;
  const findings = reviewFindings(reviewText);
  const suggestedComplexity = complexitySuggestion(reviewText, entry.complexity);
  const complexity = getComplexityPresentation(entry.complexity);
  const promptNumber = completionPromptNumber(entry, comp);
  const queueRowId = completionQueueRowId(entry, comp);
  const title = comp?.title || entry.description || entry.title || extractTitle(entry.prompt);
  const model = comp?.model || entry.model;
  const duration = completionDuration(entry);
  const attributionSource = attributionSourceFor(entry, comp);
  const summary = canonicalIntegrity?.suppressConflictingStatus
    ? title
    : (!canonicalIntegrity?.templateResidue ? comp?.notes?.trim() : '')
    || (!canonicalIntegrity?.templateResidue ? entry.notes?.trim() : '')
    || terminalHeadline?.trim()
    || reviewText?.trim()
    || `${resultLabel}: ${title}`;
  const usesTerminalEvidenceLayout = verdict.status === 'partial' || verdict.status === 'failed';
  const promptVerification = promptVerificationContract(entry, comp);
  const numberAllocation = promptNumberAllocationFor(entry);
  return (
    <div className="space-y-3 px-4 py-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: getProjectColor(entry.project) }} />
        <span className="max-w-[34%] truncate text-xs font-semibold text-orbit-text">{entry.project}</span>
        {promptNumber != null && <span className="font-mono text-[11px] font-semibold text-orbit-muted">#{promptNumber}</span>}
        {numberAllocation.emergency && (
          <span className="rounded border border-red-300 bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-700" title="Derived per-node reserve; duplicate observations are alarms">
            Emergency #
          </span>
        )}
        {queueRowId != null && <span className="font-mono text-[10px] text-orbit-muted">q{queueRowId}</span>}
        <span className={`rounded px-2 py-0.5 text-[10px] font-medium text-white ${STATUS_COLORS[verdict.status || entry.status] || 'bg-gray-600'}`}>
          {resultLabel}
        </span>
        {attributionSource && (
          <span
            className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${attributionSource === 'recorded' ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : attributionSource === 'inferred' ? 'border-amber-200 bg-amber-50 text-amber-700' : 'border-red-200 bg-red-50 text-red-700'}`}
            data-orbit-attribution-source={attributionSource}
          >
            Attribution: {attributionSource === 'recorded' ? 'recorded' : attributionSource === 'inferred' ? 'inferred (legacy)' : 'inferred — missing record'}
          </span>
        )}
        {complexity && (
          <span className="font-mono text-[11px] font-semibold" style={{ color: complexity.color }} aria-label={`${normalizeComplexity(entry.complexity)} cost tier`}>
            {complexity.dollarTier}
          </span>
        )}
        <span className="ml-auto rounded border border-orbit-border bg-orbit-bg/40 px-1.5 py-0.5 font-mono text-[9px] text-orbit-muted">
          {completionNodeLabel(entry.sourceNode, localNodeName)}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-[11px] text-orbit-muted">
        <button
          type="button"
          onClick={(event) => { event.stopPropagation(); onViewLog(entry, comp); }}
          className="inline-flex min-h-[36px] items-center gap-1.5 rounded-full border border-orbit-border bg-orbit-bg/40 px-3 font-semibold text-orbit-text"
        >
          <Icon name="terminal" size={14} />
          View Log
        </button>
        {duration && <span className="font-mono">{duration}</span>}
        <span>{completionFinishedLabel(entry, comp)}</span>
      </div>

      <p className="text-sm font-semibold leading-snug text-orbit-text">{title}</p>

      {reportIntegrity && <CompletionReportWarning integrity={reportIntegrity} />}

      {(comp?.commitDisplay?.visible || model) && (
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-orbit-muted">
          {comp?.commitDisplay?.visible && <PromptCommitDisplay display={comp.commitDisplay} compact short />}
          {comp?.commitDisplay?.visible && model && <span aria-hidden="true">·</span>}
          {model && <span>{model}</span>}
        </div>
      )}

      {usesTerminalEvidenceLayout && comp ? (
        <CompletionEvidence entry={comp} />
      ) : (
        <p className="whitespace-pre-wrap text-xs leading-relaxed text-orbit-muted" data-orbit-completion-summary>
          {summary}
        </p>
      )}

      <PromptVerificationChecklist contract={promptVerification} />

      {checks && (
        <div className="space-y-2">
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-orbit-muted">Verification</p>
          {checks.semantic_diff && <CompletionCheckRow check={checks.semantic_diff} label="semantic_diff" />}
          {checks.presence_check && <CompletionCheckRow check={checks.presence_check} label="presence_check" />}
        </div>
      )}

      {qa && (
        <div>
          <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.16em] text-orbit-muted">QA</p>
          <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${qa.className}`}>{qa.label}</span>
        </div>
      )}

      {files.length > 0 && (
        <div>
          <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.16em] text-orbit-muted">
            Changed files ({files.length})
          </p>
          <div className="space-y-1">
            {files.slice(0, 40).map((file) => (
              <div key={file} className="break-all rounded bg-orbit-bg px-2 py-1 font-mono text-[11px] text-orbit-muted">
                {file}
              </div>
            ))}
            {files.length > 40 && (
              <div className="rounded bg-orbit-bg px-2 py-1 text-[11px] text-orbit-muted">+{files.length - 40} more</div>
            )}
          </div>
        </div>
      )}

      {(reviewVerdict || findings.length > 0 || suggestedComplexity) && (
        <div>
           <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.16em] text-orbit-muted">Apollo prompt review</p>
           {reviewVerdict && <p className="text-xs font-medium text-orbit-text">Verdict: {reviewVerdict}</p>}
           {(reviewAck || reviewSkipped) && (
             <p className="mt-1 text-[11px] text-orbit-muted">
               {reviewSkipped ? 'Review skipped' : 'Review acknowledged'}
             </p>
           )}
           {findings.length > 0 && (
            <div className="mt-1.5 space-y-1">
              {findings.map((finding, index) => (
                <p key={`${index}-${finding}`} className="whitespace-pre-wrap rounded bg-orbit-bg px-2 py-1 text-xs leading-relaxed text-orbit-muted">
                  {finding}
                </p>
              ))}
            </div>
          )}
          {suggestedComplexity && (
            <div className="mt-2 rounded-lg border border-violet-200 bg-violet-50 p-2.5 text-xs text-violet-950">
              <p>
                Reviewer suggests <strong>{suggestedComplexity.recommended}</strong>
                {suggestedComplexity.reason ? ` — ${suggestedComplexity.reason}` : ''}
              </p>
              <button
                type="button"
                onClick={(event) => { event.stopPropagation(); onBumpComplexity(entry, suggestedComplexity.recommended!); }}
                disabled={complexityBumpLoading || complexityBumped}
                className="mt-2 min-h-[44px] rounded-lg border border-violet-500 bg-white px-3 text-sm font-semibold text-violet-800 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {complexityBumpLoading ? 'Bumping…' : complexityBumped ? `Bumped to ${suggestedComplexity.recommended}` : `Bump to ${suggestedComplexity.recommended}`}
              </button>
            </div>
          )}
        </div>
      )}

    </div>
  );
}

interface CompletionLogView {
  entry: QueueEntry;
  comp: CompletionEntry | undefined;
  raw: boolean;
  loading: boolean;
  content: string;
  message: string | null;
  truncated: boolean;
  omittedBytes: number;
}

function CompletionLogModal({
  view,
  onClose,
  onToggleRaw,
}: {
  view: CompletionLogView;
  onClose: () => void;
  onToggleRaw: () => void;
}) {
  const promptNumber = completionPromptNumber(view.entry, view.comp);
  return (
    <div className="fixed inset-0 z-[95000] flex items-end bg-[rgba(27,20,8,0.45)]" onClick={onClose}>
      <section
        className="flex w-full flex-col overflow-hidden rounded-t-2xl bg-[#1B1C19] text-[#E2D7BD] shadow-2xl"
        style={{ height: 'calc(var(--orbit-viewport-height, 100dvh) * 0.88)' }}
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`${view.raw ? 'Raw ' : ''}Log #${promptNumber ?? ''}`}
      >
        <header className="flex shrink-0 items-center gap-2 border-b border-[#3a3025] bg-[#252420] px-4 py-3">
          <Icon name="terminal" size={18} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{view.raw ? 'Raw log' : 'Agent log'} #{promptNumber}</p>
            <p className="truncate font-mono text-[10px] text-[#B5A788]">{view.entry.project}</p>
          </div>
          {(view.truncated || view.raw) && !view.loading && (
            <button
              type="button"
              onClick={onToggleRaw}
              className="min-h-[40px] rounded-lg border border-[#5B554A] px-3 text-xs font-semibold text-[#E2D7BD]"
            >
              {view.raw ? 'Clean preview' : 'View raw'}
            </button>
          )}
          <button
            type="button"
            aria-label="Close log"
            onClick={onClose}
            className="grid h-[44px] w-[44px] place-items-center rounded-lg border border-[#3a3025]"
          >
            <Icon name="x" size={18} />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 font-mono text-[11px] leading-relaxed">
          {view.loading ? (
            <p className="text-[#B5A788]">Loading log…</p>
          ) : view.message ? (
            <p className="font-sans text-sm text-[#E2D7BD]">{view.message}</p>
          ) : (
            <>
              {view.truncated && (
                <p className="mb-3 font-sans text-xs text-[#B5A788]">
                  Clean preview shown{view.omittedBytes > 0 ? ` · ${view.omittedBytes.toLocaleString()} bytes omitted` : ''}.
                </p>
              )}
              <pre className="whitespace-pre-wrap break-words font-mono">{view.content}</pre>
            </>
          )}
        </div>
      </section>
    </div>
  );
}

function sessionIdFor(entry: QueueEntry): string | null {
  if (entry.sessionId) return String(entry.sessionId);
  const id = String(entry.id || '');
  if (!id) return null;
  if (id.startsWith('running-')) return id.slice(8);
  return entry.project ? `${entry.project}--q${id}` : null;
}

function promptNumberFor(entry: QueueEntry): string | number {
  return entry.promptNumber || entry.number || entry.queueRowId || entry.id;
}

function descriptionFor(entry: QueueEntry): string {
  return entry.description || entry.title || extractTitle(entry.prompt);
}

function isSameEntryEvent(entry: QueueEntry, event: Record<string, unknown>, sessionId: string | null): boolean {
  if (sessionId && event.sessionId && String(event.sessionId) === sessionId) return true;
  const eventProject = String(event.project ?? event.slug ?? '');
  if (eventProject && entry.project && eventProject !== entry.project) return false;
  const entryQueueId = String(entry.queueRowId ?? entry.id ?? '');
  const eventQueueId = String(event.queueRowId ?? event.queueId ?? '');
  if (entryQueueId && eventQueueId && entryQueueId === eventQueueId) return true;
  const entryPromptNumber = String(entry.promptNumber ?? entry.number ?? '');
  const eventPromptNumber = String(event.promptNumber ?? event.promptNum ?? event.number ?? '');
  return !!entryPromptNumber && !!eventPromptNumber && entryPromptNumber === eventPromptNumber;
}

function outputTextFromEvent(event: Record<string, unknown>): { text: string; snapshot: boolean } {
  const tail = event.tail ?? event.outputTail ?? event.stdoutTail;
  if (typeof tail === 'string') return { text: tail, snapshot: true };
  const chunk = event.chunk ?? event.data ?? event.output ?? '';
  return { text: typeof chunk === 'string' ? chunk : '', snapshot: false };
}

function RunningDetail({ entry, onClose }: { entry: QueueEntry; onClose: () => void }) {
  const sessionId = sessionIdFor(entry);
  const [output, setOutput] = useState('');
  const [streaming, setStreaming] = useState(() => RUNNING_STATUSES.has(String(entry.status).toLowerCase()));
  const [autoFollow, setAutoFollow] = useState(true);
  const outputRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(true);
  const activeRef = useRef(true);
  const streamingRef = useRef(streaming);
  const entryRef = useRef(entry);

  useEffect(() => {
    const running = RUNNING_STATUSES.has(String(entry.status).toLowerCase());
    setStreaming(running);
    streamingRef.current = running;
    entryRef.current = entry;
  }, [entry.status]);

  useEffect(() => {
    entryRef.current = entry;
  }, [entry]);

  useEffect(() => {
    autoFollowRef.current = autoFollow;
  }, [autoFollow]);

  useEffect(() => {
    streamingRef.current = streaming;
  }, [streaming]);

  useEffect(() => {
    activeRef.current = true;
    const onSse = (event: Event) => {
      if (!activeRef.current) return;
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (!detail || typeof detail.type !== 'string') return;

      if (detail.type === 'output') {
        if (!isSameEntryEvent(entryRef.current, detail, sessionId)) return;
        if (!streamingRef.current) return;
        const { text, snapshot } = outputTextFromEvent(detail);
        if (!text) return;
        setOutput((current) => (snapshot ? text : current + text).slice(-OUTPUT_TAIL_MAX));
        return;
      }

      if (
        (detail.type.startsWith('queue') || detail.type.startsWith('prompt')) &&
        isSameEntryEvent(entryRef.current, detail, sessionId) &&
        (
          TERMINAL_STATUSES.has(String(detail.status ?? '').toLowerCase()) ||
          detail.type === 'queue:completed' ||
          detail.type === 'prompt-completed' ||
          detail.type === 'prompt-failed'
        )
      ) {
        streamingRef.current = false;
        setStreaming(false);
      }
    };

    window.addEventListener(SSE_EVENT, onSse);
    return () => {
      activeRef.current = false;
      window.removeEventListener(SSE_EVENT, onSse);
    };
  }, [sessionId]);

  // The server only streams this session's output while the window holds a
  // watch lease. Opening (or returning to) the window catches up from the log
  // tail; closing it or backgrounding the app stops the stream.
  useEffect(() => {
    const project = entry.project;
    if (!sessionId || !project || !streaming) return;
    let cancelled = false;
    let renewTimer: ReturnType<typeof setInterval> | null = null;
    const watch = (catchUp: boolean) => {
      api.watchSessionOutput(project, sessionId, catchUp).then((result) => {
        if (cancelled || !catchUp || typeof result?.tail !== 'string') return;
        setOutput(result.tail.slice(-OUTPUT_TAIL_MAX));
      }).catch(() => { /* live output is best-effort */ });
    };
    const begin = () => {
      watch(true);
      if (renewTimer == null) renewTimer = setInterval(() => watch(false), 20_000);
    };
    const pause = () => {
      if (renewTimer != null) {
        clearInterval(renewTimer);
        renewTimer = null;
      }
      api.unwatchSessionOutput(project, sessionId).catch(() => { /* lease expires on its own */ });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') pause();
      else begin();
    };
    if (document.visibilityState !== 'hidden') begin();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      pause();
    };
  }, [sessionId, entry.project, streaming]);

  useEffect(() => {
    if (!autoFollow || !outputRef.current) return;
    outputRef.current.scrollTop = outputRef.current.scrollHeight;
  }, [output, autoFollow]);

  const handleScroll = () => {
    const el = outputRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const shouldFollow = distanceFromBottom < 48;
    if (shouldFollow !== autoFollowRef.current) setAutoFollow(shouldFollow);
  };

  const jumpToBottom = () => {
    const el = outputRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setAutoFollow(true);
  };

  return (
    <div className="fixed inset-0 z-[95000] flex items-end bg-[rgba(27,20,8,0.45)]">
      <style>{`
        @keyframes ob-running-detail-in {
          from { transform: translateY(100%); }
          to { transform: translateY(0); }
        }
        @keyframes ob-live-pulse {
          0% { transform: scale(1); opacity: 1; }
          70% { transform: scale(1.75); opacity: .25; }
          100% { transform: scale(1); opacity: 1; }
        }
      `}</style>
      <section className="flex h-full w-full flex-col overflow-hidden bg-[#1B1C19] text-[#E2D7BD] [animation:ob-running-detail-in_220ms_ease-out]">
        <header className="flex shrink-0 items-center gap-2 border-b border-[#2A2117] bg-[#252420] px-3 py-3">
          <span
            className="h-2.5 w-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: entry.project ? getProjectColor(entry.project) : '#888' }}
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-[#F1E7D0]">
              #{promptNumberFor(entry)} {descriptionFor(entry)}
            </div>
            <div className="truncate text-[11px] text-[#B5A788]">{entry.project || sessionId || 'running session'}</div>
          </div>
          {streaming ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#3A8758]/40 bg-[#3A8758]/15 px-2.5 py-1 text-[11px] font-bold text-[#7BE5A2]">
              <span className="h-2 w-2 rounded-full bg-[#7BE5A2] [animation:ob-live-pulse_1.6s_ease-out_infinite]" />
              Live
            </span>
          ) : (
            <span className="rounded-full border border-[#5B554A] bg-[#37342D] px-2.5 py-1 text-[11px] font-bold text-[#B5A788]">
              Finished
            </span>
          )}
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="grid h-[44px] w-[44px] place-items-center rounded-lg border border-[#3a3025] bg-transparent text-[#E2D7BD]"
          >
            <Icon name="x" size={18} />
          </button>
        </header>

        <div className="relative min-h-0 flex-1 bg-[#1B1C19]">
          <div
            ref={outputRef}
            onScroll={handleScroll}
            className="h-full overflow-y-auto whitespace-pre-wrap break-words px-3 pb-24 pt-3 text-[12px] leading-relaxed"
            style={{
              background: '#1B1C19',
              color: '#E2D7BD',
              fontFamily: orbitTokens.mono,
            }}
          >
            <div className="mb-3 text-[11px] font-semibold uppercase tracking-[0.16em] text-[#8A7E66]">
              Showing last ~8KB of output
            </div>
            {output ? output : (
              <span className="text-[#8A7E66]">
                Waiting for the next live output broadcast...
              </span>
            )}
          </div>
          {!autoFollow && (
            <button
              type="button"
              onClick={jumpToBottom}
              className="fixed right-4 z-[95001] min-h-[44px] rounded-full border border-[#3a3025] bg-[#252420] px-4 text-sm font-bold text-[#E2D7BD] shadow-xl"
              style={{ bottom: 'calc(84px + var(--orbit-safe-area-bottom, 0px))' }}
            >
              ↓ Jump to bottom
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

export default function Pipeline() {
  const [entries, setEntries] = useState<QueueEntry[]>([]);
  const [shippingHealth, setShippingHealth] = useState<ShippingHealth | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [promptExpanded, setPromptExpanded] = useState<Set<string>>(new Set());
  const [promptDetails, setPromptDetails] = useState<Map<string, PromptDetail>>(new Map());
  const [titleExpanded, setTitleExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFeedback, setRefreshFeedback] = useState<string | null>(null);
  const [queuePauseStatus, setQueuePauseStatus] = useState<QueuePauseStatus | null>(null);
  const [queuePauseToggling, setQueuePauseToggling] = useState(false);
  const [projectResumeLoading, setProjectResumeLoading] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [networkOffline, setNetworkOffline] = useState<boolean>(() => !navigator.onLine);
  const [queuedCount, setQueuedCount] = useState<number>(() => offlineQueue.count());
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [retryModelEntry, setRetryModelEntry] = useState<QueueEntry | null>(null);
  const [retryModelProviders, setRetryModelProviders] = useState<RetryModelProvider[]>([]);
  const [selectedRetryModel, setSelectedRetryModel] = useState('');
  const [complexityBumpLoading, setComplexityBumpLoading] = useState<string | null>(null);
  const [complexityBumpedIds, setComplexityBumpedIds] = useState<Set<string>>(new Set());
  const [confirmApproveAll, setConfirmApproveAll] = useState(false);
  // #8055: one tap approves; the phone signs with its unlocked approval key.
  const [phoneApprovalNotice, setPhoneApprovalNotice] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<{ kind: 'approve' | 'cancel' | 'unqueue'; entryId: string } | null>(null);
  const [editModalId, setEditModalId] = useState<string | null>(null);
  const [editModalText, setEditModalText] = useState('');
  const [editModalBaseContent, setEditModalBaseContent] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [apolloReviewEntryId, setApolloReviewEntryId] = useState<string | null>(null);
  const [apolloDecisionDraft, setApolloDecisionDraft] = useState<ApolloDecisionDraft>({});
  const [apolloDecisionSaving, setApolloDecisionSaving] = useState<Record<string, boolean>>({});
  const [apolloDecisionErrors, setApolloDecisionErrors] = useState<Record<string, string>>({});
  const [apolloDecisionRetries, setApolloDecisionRetries] = useState<Record<string, ApolloReviewDecision>>({});
  const [apolloDecisionNotice, setApolloDecisionNotice] = useState<string | null>(null);
  const [apolloPatchSaving, setApolloPatchSaving] = useState(false);
  const [apolloPatchError, setApolloPatchError] = useState<string | null>(null);
  const [blockingRejectConfirmation, setBlockingRejectConfirmation] = useState<string | null>(null);
  const [runningDetailId, setRunningDetailId] = useState<string | null>(null);
  const [diaryProject, setDiaryProject] = useState<Project | null>(null);
  const [diaryPreferActive, setDiaryPreferActive] = useState(false);
  const [diaryFile, setDiaryFile] = useState<string | undefined>();
  const [projectsBySlug, setProjectsBySlug] = useState<Map<string, Project>>(new Map());
  const [localNodeName, setLocalNodeName] = useState<string | null>(null);
  const [completionLogView, setCompletionLogView] = useState<CompletionLogView | null>(null);

  const failCountRef = useRef(0);
  // Polls and SSE-triggered refetches can resolve out of order. Retain the
  // latest server generation so an earlier HTTP response can never snap cards
  // back after a newer queue event has arrived.
  const queueDataVersionRef = useRef(0);
  const completionDataRef = useRef<Map<string, CompletionEntry>>(new Map());
  const [completionData, setCompletionData] = useState<Map<string, CompletionEntry>>(new Map());
  const projectLastFetchedRef = useRef<Map<string, number>>(new Map());
  const projectFetchInFlightRef = useRef<Set<string>>(new Set());
  const promptDetailsRef = useRef<Map<string, PromptDetail>>(new Map());
  const promptDetailRequestRef = useRef<Map<string, number>>(new Map());
  const promptDetailRequestSequenceRef = useRef(0);

  const setPromptDetail = useCallback((id: string, detail: PromptDetail) => {
    const next = new Map(promptDetailsRef.current);
    next.set(id, detail);
    promptDetailsRef.current = next;
    setPromptDetails(next);
  }, []);

  const loadPromptContent = useCallback(async (entry: QueueEntry, options: { refresh?: boolean } = {}): Promise<string | null> => {
    const existing = promptDetailsRef.current.get(entry.id);
    if (!options.refresh && existing?.status === 'loaded') return existing.content ?? '';

    const requestId = ++promptDetailRequestSequenceRef.current;
    promptDetailRequestRef.current.set(entry.id, requestId);
    setPromptDetail(entry.id, { status: 'loading' });
    try {
      const content = await api.getQueueEntryContent(entry.project, entry);
      if (promptDetailRequestRef.current.get(entry.id) !== requestId) return null;
      setPromptDetail(entry.id, { status: 'loaded', content });
      return content;
    } catch (error) {
      if (promptDetailRequestRef.current.get(entry.id) !== requestId) return null;
      setPromptDetail(entry.id, {
        status: 'error',
        error: error instanceof Error ? error.message : 'Could not load the full prompt.',
      });
      return null;
    }
  }, [setPromptDetail]);

  useEffect(() => {
    let active = true;
    api.getNodeInfo()
      .then((info) => { if (active) setLocalNodeName(String(info.nodeName || '').trim() || null); })
      .catch(() => { /* Local is the safe desktop-parity fallback without node identity. */ });
    return () => { active = false; };
  }, []);

  const loadEnrichment = useCallback((data: QueueEntry[]) => {
    // Queue cards are already committed before any of these independent reads
    // begin. A slow or failed enrichment must never gate or clear the feed.
    void api.getProjects()
      .then((projects) => setProjectsBySlug(new Map(projects.map((project) => [project.slug, project]))))
      .catch(() => { /* Optional project labels/diaries retry on the next refresh. */ });
    void api.getShippingHealth().then(setShippingHealth).catch(() => { /* Optional health panel. */ });
    void api.getQueuePause().then(setQueuePauseStatus).catch(() => { /* Optional pause details. */ });

    void (async () => {
      const fetchTime = Date.now();
      const completedProjects = [...new Set(
        data.filter(e => TERMINAL_STATUSES.has(e.status)).map(e => e.project).filter(Boolean)
      )];
      const projectsToFetch = completedProjects.filter(p => {
        const lastFetched = projectLastFetchedRef.current.get(p) ?? 0;
        return fetchTime - lastFetched > 30_000 && !projectFetchInFlightRef.current.has(p);
      });
      if (projectsToFetch.length > 0) {
        projectsToFetch.forEach(p => projectFetchInFlightRef.current.add(p));
        const results = await Promise.allSettled(projectsToFetch.map(p => api.getCompletions(p)));
        let changed = false;
        projectsToFetch.forEach((project, i) => {
          const r = results[i];
          projectFetchInFlightRef.current.delete(project);
          if (r.status === 'fulfilled') {
            projectLastFetchedRef.current.set(project, Date.now());
            r.value.forEach(c => completionDataRef.current.set(completionKey(project, c.number), c));
            changed = true;
          } else {
            // Projection warmup (503) and other transient failures retry on the next poll.
            projectLastFetchedRef.current.delete(project);
          }
        });
        if (changed) setCompletionData(new Map(completionDataRef.current));
      }
    })();
  }, []);

  const runQueueFetch = useCallback(async (options: { manual?: boolean; fresh?: boolean } = {}): Promise<boolean> => {
      try {
        const queueSnapshot = await api.getQueueAllSnapshot({ fresh: options.fresh || options.manual });
        const data = queueSnapshot.entries;

        const sortedEntries = sortPipelineEntries(data);

        const published = publishQueueSnapshot(
          { ...queueSnapshot, entries: sortedEntries },
          queueDataVersionRef.current,
          (freshEntries) => {
            setEntries(freshEntries);
            setLoading(false);
          },
          loadEnrichment,
        );
        if (!published.applied) return false;
        queueDataVersionRef.current = published.dataVersion;
        failCountRef.current = 0;
        setLoadError(null);
        setOffline(false);
        if (options.manual) setRefreshFeedback('Pipeline updated');
        return true;
      } catch (error) {
        failCountRef.current += 1;
        setLoading(false);
        setLoadError(error instanceof Error ? error.message : 'Could not load Pipeline. Retry when connected.');
        if (options.manual) setRefreshFeedback(navigator.onLine ? 'Refresh failed — try again' : 'Offline — try again when connected');
        if (failCountRef.current >= 3) {
          setOffline(!navigator.onLine);
        }
        return false;
      }
  }, [loadEnrichment]);

  const refreshCoordinator = useMemo(
    () => createPipelineRefreshSingleFlight(runQueueFetch),
    [runQueueFetch],
  );

  const fetchEntries = useCallback((options: { manual?: boolean; fresh?: boolean } = {}): Promise<boolean> => {
    const joinedExistingRequest = refreshCoordinator.isInFlight();
    if (options.manual) {
      setRefreshing(true);
      setRefreshFeedback(null);
    }
    const request = refreshCoordinator.refresh(options);
    if (options.manual) {
      void request.then((applied) => {
        if (joinedExistingRequest) {
          setRefreshFeedback(applied ? 'Pipeline updated' : 'Refresh did not publish new data. Try again.');
        }
      }).finally(() => setRefreshing(false));
    }
    return request;
  }, [refreshCoordinator]);

  const handleQueuePauseToggle = async () => {
    if (!queuePauseStatus || queuePauseToggling) return;
    const paused = !queuePauseStatus.paused;
    setQueuePauseToggling(true);
    setQueuePauseStatus((current) => current ? { ...current, paused } : current);
    try {
      await api.setQueuePaused(paused);
    } catch {
      // The final refresh below reconciles any rejected or stale toggle.
    } finally {
      await fetchEntries();
      setQueuePauseToggling(false);
    }
  };

  const handleProjectResume = async (project: string) => {
    if (projectResumeLoading) return;
    setProjectResumeLoading(project);
    try {
      await api.setQueuePaused(false, project);
    } finally {
      await fetchEntries();
      setProjectResumeLoading(null);
    }
  };

  const loadCompletionLog = useCallback(async (
    entry: QueueEntry,
    comp: CompletionEntry | undefined,
    raw = false,
  ) => {
    const number = completionPromptNumber(entry, comp);
    const queueRowId = completionQueueRowId(entry, comp);
    setCompletionLogView({ entry, comp, raw, loading: true, content: '', message: null, truncated: false, omittedBytes: 0 });
    if (!entry.project || number == null || !String(number).trim()) {
      setCompletionLogView({ entry, comp, raw, loading: false, content: '', message: 'Log is unavailable for this completion.', truncated: false, omittedBytes: 0 });
      return;
    }
    try {
      const response = await api.getCompletionLog(entry.project, number, queueRowId, raw);
      setCompletionLogView((current) => current?.entry.id === entry.id && current.raw === raw ? {
        ...current,
        loading: false,
        content: response.content || '',
        message: response.found ? null : (response.message || response.error || 'Log file no longer available.'),
        truncated: Boolean(response.truncated),
        omittedBytes: Number(response.omittedBytes || 0),
      } : current);
    } catch (error) {
      setCompletionLogView((current) => current?.entry.id === entry.id && current.raw === raw ? {
        ...current,
        loading: false,
        message: error instanceof Error ? error.message : 'Unable to load log.',
      } : current);
    }
  }, []);

  useEffect(() => {
    fetchEntries();
    // Polling is now a fallback behind the SSE feed. Skip the network round-trip
    // while offline so we don't spam failures and flip the unreachable banner.
    const interval = setInterval(() => {
      if (navigator.onLine) fetchEntries();
    }, 5000);

    // Real-time updates: queue:changed / queue:approval / queue:completed /
    // prompt-started / prompt-failed all arrive as 'orbit:sse' events. Coalesce
    // bursts into a single debounced refetch.
    let sseDebounce: ReturnType<typeof setTimeout> | null = null;
    const onSse = (event: Event) => {
      const detail = (event as CustomEvent<{ type?: string; dataVersion?: unknown }>).detail;
      if (detail?.type === 'output') return;
      const dataVersion = Number(detail?.dataVersion);
      if (Number.isSafeInteger(dataVersion) && dataVersion >= 0) {
        queueDataVersionRef.current = Math.max(queueDataVersionRef.current, dataVersion);
      }
      if (sseDebounce) return;
      sseDebounce = setTimeout(() => {
        sseDebounce = null;
        fetchEntries();
      }, 400);
    };
    window.addEventListener(SSE_EVENT, onSse);

    return () => {
      clearInterval(interval);
      if (sseDebounce) clearTimeout(sseDebounce);
      window.removeEventListener(SSE_EVENT, onSse);
    };
  }, [fetchEntries]);

  useEffect(() => {
    if (!diaryProject) return;
    const onPopState = () => setDiaryProject(null);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [diaryProject]);

  const openDiary = (project: Project, preferActive = false, selectedDiaryFile?: string | null) => {
    window.history.pushState({ orbitMobileDiary: project.slug }, '', window.location.href);
    setDiaryPreferActive(preferActive);
    setDiaryFile(selectedDiaryFile || undefined);
    setDiaryProject(project);
  };

  const closeDiary = () => {
    window.history.back();
  };

  // Offline queue + connectivity banner. Persists actions while offline and
  // replays them when the device comes back online.
  useEffect(() => {
    setNetworkOffline(!navigator.onLine);
    setQueuedCount(offlineQueue.count());

    const onOffline = () => setNetworkOffline(true);
    const onOnline = async () => {
      setNetworkOffline(false);
      const result = await offlineQueue.flush();
      setQueuedCount(offlineQueue.count());
      if (result.flushed > 0 || result.dropped > 0) {
        await fetchEntries();
      }
    };

    const unsubscribe = offlineQueue.subscribe(() => setQueuedCount(offlineQueue.count()));
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);

    // App reopened online with actions persisted from a prior offline session →
    // flush them now.
    if (navigator.onLine && offlineQueue.count() > 0) {
      void onOnline();
    }

    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      unsubscribe();
    };
  }, [fetchEntries]);

  const visibleEntries = entries.filter((entry) => !isAllocationCollisionArtifact(entry));
  const filtered = visibleEntries.filter((e) => {
    if (filter === 'all') return true;
    const category = mobilePromptStatusCategory(e.status);
    if (filter === 'pending') return category === 'pending';
    if (filter === 'running') return category === 'running';
    if (filter === 'completed') return category === 'completed';
    if (filter === 'errors') {
      // #7260 — a retried row (manual Retry or Orbit's own automatic retry
      // cycle) carries this server-authoritative resolution even while its
      // legacy status/verdict columns still read a stale failure. Desktop's
      // Errors tab already defers to it; mobile must not re-derive
      // "actionable" from status alone and disagree.
      if (e.pipelineOutcome?.kind === 'resolved' && e.pipelineOutcome?.replacedByQueueId != null) return false;
      // #8640 — finished work waiting on an unmerged branch is not an error.
      if (e.pipelineOutcome?.kind === 'not_merged') return false;
      return category === 'other' || ['failed', 'partial', 'error'].includes(String(e.status).toLowerCase());
    }
    return true;
  });

  const canApprovePrompts = hasPromptApprovePermission();
  const livePipelineCounts = {
    launchpad: visibleEntries.filter((e) => e.status === 'pending_approval').length,
    queue: visibleEntries.filter((e) => e.status === 'pending').length,
    running: visibleEntries.filter((e) => e.status === 'running').length,
  };
  const [activePromptId, setActivePromptId] = useState<string | null>(null);

  const togglePromptContent = (entry: QueueEntry) => {
    const id = entry.id;
    const opening = !promptExpanded.has(id);
    setPromptExpanded(prev => {
      const next = new Set(prev);
      if (opening) next.add(id);
      else next.delete(id);
      setActivePromptId((current) => (opening ? id : current === id ? null : current));
      return next;
    });
    if (opening) void loadPromptContent(entry);
  };

  const openPromptEditor = async (entry: QueueEntry) => {
    if (!isPromptEditable(entry)) return;
    const detail = promptDetailsRef.current.get(entry.id);
    const content = detail?.status === 'loaded'
      ? detail.content ?? ''
      : await loadPromptContent(entry);
    if (content === null) return;
    setEditError(null);
    setEditModalId(entry.id);
    setEditModalText(content);
    setEditModalBaseContent(content);
  };

  const approveEntries = async (targets: QueueEntry[]) => {
    setPhoneApprovalNotice(null);
    if (!targets.length) return;
    const ids = new Set(targets.map((entry) => entry.id));
    if (targets.length === 1) setActionLoading(targets[0].id);
    try {
      const summary = await approveOnPhone(targets.map((entry) => ({ project: entry.project, rowId: Number(entry.queueRowId ?? entry.id) })));
      setEntries(prev => prev.map(e => ids.has(e.id) ? { ...e, status: 'pending' } : e));
      if (summary.waiting && summary.messages.length) setPhoneApprovalNotice(summary.messages.slice(0, 2).join(' '));
    } catch (error) {
      setPhoneApprovalNotice(phoneApprovalErrorMessage(error));
    }
    setActionLoading(null);
    await fetchEntries({ fresh: true });
  };

  const handleApproveEntry = async (entry: QueueEntry) => {
    setConfirmAction(null);
    if (!currentlyApprovable(entry)) {
      await fetchEntries({ fresh: true });
      return;
    }
    await approveEntries([entry]);
  };

  const handleCancelEntry = async (entry: QueueEntry) => {
    setConfirmAction(null);
    if (!navigator.onLine) {
      offlineQueue.enqueue({
        kind: 'cancel', project: entry.project, entryId: entry.id,
        label: `Cancel #${entry.number ?? entry.id}`,
      });
      setEntries(prev => prev.filter(e => e.id !== entry.id));
      return;
    }
    setActionLoading(entry.id);
    try {
      await api.cancelEntry(entry.project, entry);
      setEntries(prev => prev.filter(e => e.id !== entry.id));
      await fetchEntries();
    } catch { /* noop */ }
    setActionLoading(null);
  };

  const handleUnqueueEntry = async (entry: QueueEntry) => {
    setConfirmAction(null);
    if (!navigator.onLine) {
      offlineQueue.enqueue({
        kind: 'unqueue', project: entry.project, entryId: entry.id,
        label: `Return #${entry.number ?? entry.id} to Launchpad`,
      });
      setEntries(prev => prev.map(e => e.id === entry.id ? { ...e, status: 'pending_approval' } : e));
      return;
    }
    setActionLoading(entry.id);
    try {
      await api.unqueueEntry(entry.project, entry);
      setEntries(prev => prev.map(e => e.id === entry.id ? { ...e, status: 'pending_approval' } : e));
      await fetchEntries();
    } catch { /* noop */ }
    setActionLoading(null);
  };

  const handleEditSave = async () => {
    const entry = entries.find(e => e.id === editModalId);
    if (!entry || !editModalText.trim()) return;
    const content = editModalText.trim();
    if (!isPromptEditable(entry)) {
      setEditError('This prompt can no longer be edited. Refresh the pipeline to see its current status.');
      return;
    }
    setEditError(null);
    if (!navigator.onLine) {
      offlineQueue.enqueue({
        kind: 'edit', project: entry.project, entryId: String(entry.queueRowId ?? entry.id), content,
        baseContent: editModalBaseContent,
        label: `Save edit for #${entry.number ?? entry.id}`,
      });
      setEntries(prev => prev.map(e => e.id === entry.id ? { ...e, prompt: content } : e));
      setPromptDetail(entry.id, { status: 'loaded', content });
      setEditModalId(null);
      setEditModalText('');
      setEditModalBaseContent('');
      return;
    }
    setEditSaving(true);
    try {
      await api.editPromptContent(entry.project, entry, content, editModalBaseContent);
      setPromptDetail(entry.id, { status: 'loaded', content });
      setEditModalId(null);
      setEditModalText('');
      setEditModalBaseContent('');
      await fetchEntries();
    } catch (error) {
      setEditError(error instanceof Error ? error.message : 'Could not save the prompt.');
    }
    setEditSaving(false);
  };

  const openApolloReview = (entry: QueueEntry) => {
    setApolloDecisionDraft(persistedApolloDecisions(entry, entry.reviewText));
    setApolloDecisionErrors({});
    setApolloDecisionRetries({});
    setApolloDecisionNotice(null);
    setApolloPatchError(null);
    setBlockingRejectConfirmation(null);
    setApolloReviewEntryId(entry.id);
  };

  const saveApolloDecision = async (findingId: string, state: ApolloReviewDecision['state'], override = false) => {
    const entry = entries.find((item) => item.id === apolloReviewEntryId);
    if (!entry || apolloDecisionSaving[findingId]) return;
    const previous = apolloDecisionDraft[findingId] || { findingId, state: 'unresolved' as const, rejectionReason: null };
    const decision: ApolloReviewDecision = {
      findingId,
      state,
      rejectionReason: previous.rejectionReason ?? null,
      override: override || previous.override === true,
    };
    setApolloDecisionDraft((current) => ({ ...current, [findingId]: decision }));
    setApolloDecisionSaving((current) => ({ ...current, [findingId]: true }));
    setApolloDecisionErrors((current) => ({ ...current, [findingId]: '' }));
    setApolloDecisionRetries((current) => ({ ...current, [findingId]: decision }));
    try {
      await api.saveApolloReviewDecision(entry.queueRowId ?? entry.id, decision);
      setApolloDecisionNotice('Decision saved');
      window.setTimeout(() => setApolloDecisionNotice(null), 1800);
      setApolloDecisionRetries((current) => {
        const { [findingId]: _savedDecision, ...remaining } = current;
        return remaining;
      });
      void fetchEntries({ fresh: true });
    } catch {
      setApolloDecisionDraft((current) => ({ ...current, [findingId]: previous }));
      setApolloDecisionErrors((current) => ({
        ...current,
        [findingId]: navigator.onLine ? 'Could not save this decision.' : 'Offline — decision was not saved.',
      }));
    } finally {
      setApolloDecisionSaving((current) => ({ ...current, [findingId]: false }));
    }
  };

  const closeApolloReview = () => {
    setApolloReviewEntryId(null);
    setApolloDecisionErrors({});
    setApolloDecisionRetries({});
    setApolloDecisionNotice(null);
    setApolloPatchError(null);
    setBlockingRejectConfirmation(null);
  };

  const applyApolloSuggestedChange = async (stagedPatches: ApolloReviewPatch[]) => {
    const entry = entries.find((item) => item.id === apolloReviewEntryId);
    if (!entry) return;
    setApolloPatchSaving(true);
    setApolloPatchError(null);
    try {
      await api.applyApolloReviewPatches(entry.queueRowId ?? entry.id, stagedPatches);
      closeApolloReview();
      await fetchEntries({ fresh: true });
    } catch {
      setApolloPatchError(navigator.onLine
        ? 'Could not apply the suggested change. The review decisions remain saved.'
        : 'Offline — the suggested change was not applied.');
    } finally {
      setApolloPatchSaving(false);
    }
  };

  const editPromptFromApolloReview = () => {
    const entry = entries.find((item) => item.id === apolloReviewEntryId);
    if (!entry) return;
    closeApolloReview();
    void openPromptEditor(entry);
  };

  const handleBumpComplexity = async (entry: QueueEntry, complexity: string) => {
    const queueRowId = entry.queueRowId ?? entry.id;
    setComplexityBumpLoading(entry.id);
    try {
      await api.setComplexity(queueRowId, complexity);
      setEntries((current) => current.map((item) => item.id === entry.id ? { ...item, complexity } : item));
      setComplexityBumpedIds((current) => new Set(current).add(entry.id));
    } catch {
      // Keep the existing tier when the metadata-only update is rejected.
    } finally {
      setComplexityBumpLoading(null);
    }
  };

  const handleRetry = async (entry: QueueEntry, model?: string | null) => {
    if (!navigator.onLine) {
      offlineQueue.enqueue({
        kind: 'retry', project: entry.project, entryId: entry.id,
        label: `Retry #${entry.number ?? entry.id}`,
      });
      setEntries((current) => current.map((item) => item.id === entry.id
        ? { ...item, status: 'pending' }
        : item));
      return;
    }
    setActionLoading(entry.id);
    setEntries((current) => current.map((item) => item.id === entry.id
      ? { ...item, status: 'pending' }
      : item));
    try {
      const result = await api.retryEntry(entry.id, model);
      setEntries((current) => current.map((item) => item.id === entry.id
        ? {
            ...item,
            id: String(result.queueRowId),
            queueRowId: result.queueRowId,
            status: result.resultingState || 'pending',
          }
        : item));
      await fetchEntries();
    } catch {
      setEntries((current) => current.map((item) => item.id === entry.id ? entry : item));
    }
    setActionLoading(null);
  };

  const openRetryModelPicker = async (entry: QueueEntry) => {
    if (!navigator.onLine) return;
    setRetryModelEntry(entry);
    setSelectedRetryModel('');
    try {
      const result = await api.getRetryModelPicker();
      const failedProvider = String(entry.retryFailureClass?.failedProvider || '').trim().toLowerCase();
      const providers = [...(result.providers || [])]
        .filter((provider) => provider.models.length > 0)
        .sort((left, right) => {
          const leftFailed = left.provider.toLowerCase() === failedProvider;
          const rightFailed = right.provider.toLowerCase() === failedProvider;
          if (leftFailed !== rightFailed) return leftFailed ? 1 : -1;
          return left.provider.localeCompare(right.provider);
        });
      setRetryModelProviders(providers);
      setSelectedRetryModel(providers[0]?.models[0] || '');
    } catch {
      setRetryModelProviders([]);
    }
  };

  const handleApproveTriageSalvage = async (entry: QueueEntry) => {
    if (!navigator.onLine) return;
    const queueRowId = entry.queueRowId ?? entry.id;
    setActionLoading(entry.id);
    try {
      await api.approveTriageSalvage(queueRowId);
      await fetchEntries();
    } catch {
      // The server rejects stale recommendations if any reviewed path changed.
      await fetchEntries();
    }
    setActionLoading(null);
  };

  const handleRequestDeepReview = async (entry: QueueEntry) => {
    if (!navigator.onLine) return;
    const queueRowId = entry.queueRowId ?? entry.id;
    setActionLoading(entry.id);
    try {
      await api.requestDeepReview(queueRowId);
    } catch { /* the refresh below shows whatever the server settled on */ }
    await fetchEntries();
    setActionLoading(null);
  };

  const handleApproveAll = async () => {
    setConfirmApproveAll(false);
    if (!canApprovePrompts) return;
    await approveEntries(entries.filter(currentlyApprovable));
  };

  const filters: { id: Filter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'pending', label: 'Pending' },
    { id: 'running', label: 'Running' },
    { id: 'completed', label: 'Completed' },
    { id: 'errors', label: 'Errors' },
  ];
  const approvablePendingEntries = entries.filter(currentlyApprovable);
  const pendingApprovalCount = canApprovePrompts ? approvablePendingEntries.length : 0;
  const confirmEntry = confirmAction ? entries.find((e) => e.id === confirmAction.entryId) : undefined;
  const runningDetailEntry = runningDetailId ? entries.find((e) => e.id === runningDetailId) : undefined;
  const activePromptEntry = activePromptId ? entries.find((e) => e.id === activePromptId) : undefined;
  const apolloReviewEntry = apolloReviewEntryId ? entries.find((entry) => entry.id === apolloReviewEntryId) : undefined;
  const activePromptDetail = activePromptEntry ? promptDetails.get(activePromptEntry.id) : undefined;
  const stickyPromptEntry = activePromptEntry && activePromptDetail?.status === 'loaded' && currentlyApprovable(activePromptEntry) && canApprovePrompts
    ? activePromptEntry
    : undefined;

  return (
    <div className="flex flex-col h-full">
      {networkOffline ? (
        <div className="bg-amber-50 text-amber-800 border-b border-amber-200 text-center text-sm py-2 px-4">
          {queuedCount > 0
            ? `You're offline — ${queuedCount} action${queuedCount !== 1 ? 's' : ''} queued, will sync when you reconnect`
            : "You're offline — changes will sync when you reconnect"}
        </div>
      ) : offline ? (
        <div className="bg-red-50 text-red-700 border-b border-red-200 text-center text-sm py-2 px-4">
          Cannot reach server — check your connection
        </div>
      ) : queuedCount > 0 ? (
        <div className="bg-blue-50 text-blue-700 border-b border-blue-200 text-center text-sm py-2 px-4">
          Syncing {queuedCount} queued action{queuedCount !== 1 ? 's' : ''}…
        </div>
      ) : null}

      {queuePauseStatus?.paused && (
        <div className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-center text-sm text-amber-900" role="status">
          Queue paused — {queuePauseStatus.running} running will finish, {queuePauseStatus.held} held. No new prompts start until you resume.
        </div>
      )}

      {(queuePauseStatus?.blockedProjects || []).map((blocked) => {
        const reason = typeof blocked.reason === 'object' && blocked.reason
          ? (blocked.reason.headline || blocked.reason.detail || blocked.reason.reason || blocked.reason.type)
          : blocked.reason;
        return (
          <div key={blocked.project} className="border-b border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900" role="status" data-orbit-project-system-pause={blocked.project}>
            <p className="font-semibold">{blocked.project} is paused for safety</p>
            <p className="mt-1">{reason || 'Orbit stopped dispatch for this project.'}</p>
            <p className="mt-1 text-xs">{blocked.running} running will finish, {blocked.held} held. {blocked.recovery || 'Resolve the issue, then resume this project.'}</p>
            <button
              type="button"
              onClick={() => handleProjectResume(blocked.project)}
              disabled={projectResumeLoading !== null || networkOffline}
              className="mt-2 min-h-[36px] rounded-full border border-amber-700 bg-white px-3 text-xs font-semibold text-amber-900 disabled:opacity-50"
            >
              {projectResumeLoading === blocked.project ? 'Resuming…' : `Resume ${blocked.project}`}
            </button>
          </div>
        );
      })}

      {completionLogView && (
        <CompletionLogModal
          view={completionLogView}
          onClose={() => setCompletionLogView(null)}
          onToggleRaw={() => loadCompletionLog(completionLogView.entry, completionLogView.comp, !completionLogView.raw)}
        />
      )}

      <div className="flex items-center justify-between gap-3 px-4 pt-3 shrink-0">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="shrink-0 whitespace-nowrap text-sm font-semibold text-orbit-text">Pipeline</h2>
          <div
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-orbit-border bg-orbit-surface px-2 py-1 text-[10px] font-medium leading-none text-orbit-muted"
            aria-label={`Pipeline activity: ${livePipelineCounts.launchpad} Launchpad, ${livePipelineCounts.queue} Queue, ${livePipelineCounts.running} Running`}
            data-orbit-pipeline-live-counts
          >
            <span className="whitespace-nowrap text-orbit-blue" title="Launchpad">
              {livePipelineCounts.launchpad}
            </span>
            <span aria-hidden="true">·</span>
            <span className="whitespace-nowrap text-violet-600" title="Queue">
              {livePipelineCounts.queue}
            </span>
            <span aria-hidden="true">·</span>
            <span className="whitespace-nowrap text-emerald-600" title="Running">
              {livePipelineCounts.running}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => { void fetchEntries({ manual: true, fresh: true }); }}
            disabled={refreshing}
            className="inline-flex min-h-[44px] items-center gap-1.5 whitespace-nowrap rounded-full border border-orbit-border bg-orbit-surface px-3 py-1.5 text-xs font-medium text-orbit-text disabled:cursor-not-allowed disabled:opacity-60"
            aria-label="Refresh Pipeline"
            aria-busy={refreshing}
          >
            <Icon name="refresh" size={16} className={refreshing ? 'animate-spin' : undefined} />
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
          <button
            type="button"
            onClick={handleQueuePauseToggle}
            disabled={!queuePauseStatus || queuePauseToggling || networkOffline}
            className={`inline-flex min-h-[44px] items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
              queuePauseStatus?.paused
                ? 'bg-green-600 text-white'
                : 'border border-orbit-border bg-orbit-surface text-orbit-text'
            }`}
            aria-label={queuePauseStatus?.paused ? 'Resume queue' : 'Pause queue'}
          >
            <Icon name={queuePauseStatus?.paused ? 'play_arrow' : 'pause'} size={16} />
            {queuePauseStatus?.paused ? 'Resume' : 'Pause'}
          </button>
        </div>
      </div>

      {loadError && <div role="alert" style={{ padding: 14, color: orbitTokens.red }}>{loadError} Use Refresh to retry.</div>}
      {refreshFeedback && (
        <p className="px-4 pt-1 text-right text-xs text-orbit-muted" role="status" aria-live="polite">
          {refreshFeedback}
        </p>
      )}

      <div className="flex items-center gap-2 px-4 py-3 overflow-x-auto shrink-0">
        {filters.map((f) => (
          <button
            key={f.id}
            onClick={() => setFilter(f.id)}
            className={`px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap min-h-[44px] ${
              filter === f.id
                ? 'bg-orbit-blue text-white'
                : 'bg-orbit-surface text-orbit-muted border border-orbit-border'
            }`}
          >
            {f.label}
          </button>
        ))}

        {pendingApprovalCount > 1 && (
          <button
            onClick={() => setConfirmApproveAll(true)}
            className="ml-auto px-3 py-1.5 rounded-full text-xs font-medium bg-green-600 text-white whitespace-nowrap min-h-[44px]"
          >
            Approve All ({pendingApprovalCount})
          </button>
        )}
      </div>

      {shippingHealth && (
        <div className="mx-4 mb-2 rounded-lg border border-amber-500/40 bg-orbit-surface px-3 py-2 text-[11px] text-orbit-muted" data-orbit-shipping-health>
          Shipping evidence: {(shippingHealth.health.notCleanRate * 100).toFixed(1)}% not clean · {shippingHealth.health.recantRate * 100}% recants · {shippingHealth.health.divergingRows} rows disagree
        </div>
      )}
      {shippingHealth?.health.slotAccounting?.active && (
        <div
          className="mx-4 mb-2 rounded-lg border border-red-500/50 bg-red-500/10 px-3 py-2 text-[11px] text-red-200"
          role="status"
          data-orbit-slot-accounting-health
        >
          Pipeline health: queue rows claim {shippingHealth.health.slotAccounting.statusCount} slots, but only {shippingHealth.health.slotAccounting.liveCount} live agent {shippingHealth.health.slotAccounting.liveCount === 1 ? 'session is' : 'sessions are'} registered. Phantom rows are being reconciled automatically.
        </div>
      )}

      {phoneApprovalNotice && (
        <div className="mx-4 mb-2 rounded-lg border border-orbit-border bg-orbit-surface px-3 py-2 text-sm text-orbit-text flex items-start gap-2" role="status">
          <span className="flex-1">{phoneApprovalNotice}</span>
          <button type="button" onClick={() => setPhoneApprovalNotice(null)} className="text-orbit-muted min-h-[32px] px-2" aria-label="Dismiss">✕</button>
        </div>
      )}

      {/* Approve All confirmation modal */}
      {confirmApproveAll && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-orbit-surface rounded-xl p-6 max-w-sm w-full">
            <p className="text-lg font-semibold mb-2">Approve All Pending?</p>
            <p className="text-orbit-muted text-sm mb-6">
              This will approve {approvablePendingEntries.length} pending prompt{approvablePendingEntries.length !== 1 ? 's' : ''}.
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setConfirmApproveAll(false)}
                className="flex-1 py-3 rounded-lg bg-orbit-border text-orbit-text min-h-[44px]"
              >
                Cancel
              </button>
              <button
                onClick={() => void handleApproveAll()}
                disabled={approvablePendingEntries.length === 0}
                className="flex-1 py-3 rounded-lg bg-green-600 text-white font-semibold min-h-[44px] disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {approvablePendingEntries.length === 0 ? 'No approvable prompts' : `Approve ${approvablePendingEntries.length}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Approve / Cancel confirmation modal */}
      {confirmAction && confirmEntry && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-orbit-surface rounded-xl p-6 max-w-sm w-full">
            <p className="text-lg font-semibold mb-2">
              {confirmAction.kind === 'approve' ? 'Approve & run this prompt?' : confirmAction.kind === 'unqueue' ? 'Return this prompt to Launchpad?' : 'Cancel this prompt?'}
            </p>
            <p className="text-orbit-muted text-sm mb-6">
              {confirmAction.kind === 'approve'
                ? `This will approve #${confirmEntry.number ?? confirmEntry.id} and queue it for execution.`
                : confirmAction.kind === 'unqueue'
                  ? 'This puts the prompt back in Launchpad as if it had not been approved. Its number and content are unchanged.'
                  : `This will cancel #${confirmEntry.number ?? confirmEntry.id}. This cannot be undone from mobile.`}
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setConfirmAction(null)}
                className="flex-1 py-3 rounded-lg bg-orbit-border text-orbit-text min-h-[44px]"
              >
                Keep editing
              </button>
              <button
                onClick={() => confirmAction.kind === 'approve' ? handleApproveEntry(confirmEntry) : confirmAction.kind === 'unqueue' ? handleUnqueueEntry(confirmEntry) : handleCancelEntry(confirmEntry)}
                disabled={actionLoading === confirmEntry.id}
                className={`flex-1 py-3 rounded-lg text-white font-semibold min-h-[44px] disabled:opacity-50 disabled:cursor-not-allowed ${
                  confirmAction.kind === 'approve' ? 'bg-green-600' : confirmAction.kind === 'unqueue' ? 'bg-slate-700' : 'bg-red-600'
                }`}
              >
                {actionLoading === confirmEntry.id ? 'Working...' : confirmAction.kind === 'approve' ? 'Approve & run' : confirmAction.kind === 'unqueue' ? 'Unqueue' : 'Cancel prompt'}
              </button>
            </div>
          </div>
        </div>
      )}

      {retryModelEntry && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-4 sm:items-center" role="dialog" aria-modal="true" aria-label="Retry on model">
          <div className="w-full max-w-sm rounded-xl bg-orbit-surface p-5 shadow-xl">
            <p className="text-lg font-semibold text-orbit-text">Retry on…</p>
            <p className="mt-1 text-sm text-orbit-muted">Choose a model for this retry only. The failed provider is listed last.</p>
            <select
              data-retry-model-picker
              value={selectedRetryModel}
              onChange={(event) => setSelectedRetryModel(event.target.value)}
              className="mt-4 min-h-[44px] w-full rounded-lg border border-orbit-border bg-white px-3 text-sm text-orbit-text"
            >
              {retryModelProviders.map((provider) => (
                <optgroup key={provider.provider} label={provider.provider}>
                  {provider.models.map((model) => <option key={model} value={model}>{model}</option>)}
                </optgroup>
              ))}
            </select>
            {retryModelProviders.length === 0 && <p className="mt-2 text-xs text-red-700">No retry models are available.</p>}
            <div className="mt-5 flex gap-3">
              <button type="button" onClick={() => setRetryModelEntry(null)} className="min-h-[44px] flex-1 rounded-lg bg-orbit-border text-orbit-text">Cancel</button>
              <button
                type="button"
                disabled={!selectedRetryModel || actionLoading === retryModelEntry.id}
                onClick={() => {
                  const entry = retryModelEntry;
                  const model = selectedRetryModel;
                  setRetryModelEntry(null);
                  void handleRetry(entry, model);
                }}
                className="min-h-[44px] flex-1 rounded-lg bg-orbit-blue font-semibold text-white disabled:opacity-50"
              >
                Retry on model
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit prompt modal */}
      {editModalId !== null && (
        <div className="orbit-responsive-dialog-scrim fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center">
          <div
            className="orbit-responsive-dialog-panel bg-orbit-surface rounded-t-2xl sm:rounded-xl w-full sm:max-w-lg flex flex-col"
            style={{ maxHeight: 'calc(var(--orbit-viewport-height, 100dvh) * 0.85)' }}
          >
            <div className="px-4 pt-4 pb-3 border-b border-orbit-border flex items-center justify-between shrink-0">
              <p className="font-semibold text-orbit-text">Edit Prompt</p>
              <button
                onClick={() => { setEditModalId(null); setEditModalText(''); setEditModalBaseContent(''); setEditError(null); }}
                className="text-orbit-muted text-xl leading-none min-h-[44px] px-2"
              >
                ✕
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <textarea
                value={editModalText}
                onChange={(e) => setEditModalText(e.target.value)}
                rows={14}
                className="w-full bg-orbit-bg border border-orbit-border rounded-lg px-3 py-2 text-sm text-orbit-text resize-none focus:outline-none focus:border-orbit-blue font-mono"
              />
              {editError && <p className="mt-2 text-sm text-red-700" role="alert">{editError}</p>}
            </div>
            <div className="px-4 pb-4 pt-3 border-t border-orbit-border flex gap-3 shrink-0">
              <button
                onClick={() => { setEditModalId(null); setEditModalText(''); setEditModalBaseContent(''); setEditError(null); }}
                className="flex-1 py-3 rounded-lg bg-orbit-border text-orbit-text min-h-[44px]"
              >
                Cancel
              </button>
              <button
                onClick={handleEditSave}
                disabled={editSaving || !editModalText.trim()}
                className="flex-1 py-3 rounded-lg bg-orbit-blue text-white font-semibold min-h-[44px] disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {editSaving ? 'Saving…' : 'Save Prompt'}
              </button>
            </div>
          </div>
        </div>
      )}

      {apolloReviewEntry && (() => {
        const review = apolloFindingsForReview(apolloReviewEntry.reviewText);
        const decisions = review.findings.map((finding) => apolloDecisionDraft[finding.id] || { findingId: finding.id, state: 'unresolved' as const, rejectionReason: null });
        const stagedPatches = [...review.globalPatches, ...review.findings.flatMap((finding) => finding.patches)]
          .filter((patch, index, patches) => patches.findIndex((candidate) => candidate.anchor === patch.anchor && candidate.replacement === patch.replacement) === index);
        const preview = applyApolloPatchPreview(apolloReviewEntry.prompt, stagedPatches);
        const handled = decisions.filter((decision) => decision.state !== 'unresolved').length;
        const blocking = isBlockingApolloVerdict(apolloReviewEntry.reviewVerdict);
        return (
          <div className="orbit-responsive-dialog-scrim fixed inset-0 z-[60] flex items-end justify-center bg-black/60 sm:items-center" role="dialog" aria-modal="true" aria-label="Review Apollo feedback">
            <section className="orbit-responsive-dialog-panel flex w-full flex-col rounded-t-2xl bg-orbit-surface sm:max-w-xl sm:rounded-xl" style={{ maxHeight: 'calc(var(--orbit-viewport-height, 100dvh) * 0.92)' }}>
              <header className="flex shrink-0 items-center justify-between gap-3 border-b border-orbit-border px-4 py-3">
                <div>
                  <p className="font-semibold text-orbit-text">Review Apollo feedback</p>
                  <p className={`mt-0.5 text-xs font-semibold ${blocking && handled < review.findings.length ? 'text-red-700' : 'text-orbit-muted'}`}>{apolloReviewEntry.reviewVerdict || 'Apollo review'} · {handled}/{review.findings.length} handled</p>
                </div>
              </header>
              <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
                {blocking && handled < review.findings.length && (
                  <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs leading-relaxed text-red-800">An override records a review decision only; it cannot approve or launch this prompt.</p>
                )}
                <details className="rounded-lg border border-orbit-border bg-orbit-bg/40 p-3">
                  <summary className="cursor-pointer text-xs font-semibold text-orbit-text">Apollo’s complete review</summary>
                  <pre className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-orbit-muted">{review.fullReview}</pre>
                </details>
                {review.findings.map((finding) => {
                  const decision = apolloDecisionDraft[finding.id] || { findingId: finding.id, state: 'unresolved' as const, rejectionReason: null };
                  const requiresOverride = blocking && decision.state !== 'rejected';
                  const saving = apolloDecisionSaving[finding.id];
                  const error = apolloDecisionErrors[finding.id];
                  const retry = apolloDecisionRetries[finding.id];
                  return (
                    <article key={finding.id} className="rounded-xl border border-orbit-border bg-orbit-bg/30 p-3" data-apollo-finding={finding.id}>
                      <div className="flex items-start justify-between gap-2"><p className="text-sm font-semibold leading-snug text-orbit-text">{finding.message}</p><span className={`shrink-0 text-xs font-semibold ${decision.state === 'accepted' ? 'text-emerald-700' : decision.state === 'rejected' ? 'text-slate-700' : 'text-orbit-muted'}`}>{saving ? 'Saving…' : decision.state === 'accepted' ? '✓ Accepted' : decision.state === 'rejected' ? (decision.override ? 'Overridden' : 'Rejected') : 'Unresolved'}</span></div>
                      {finding.section && <p className="mt-2 text-xs text-orbit-muted">Affected section: <span className="font-semibold text-orbit-text">{finding.section}</span></p>}
                      {finding.recommendation && <p className="mt-1 text-xs leading-relaxed text-orbit-muted">Recommendation: {finding.recommendation}</p>}
                      {finding.patches.length > 0 ? (
                        <details className="mt-2 rounded border border-violet-200 bg-violet-50 p-2 text-xs text-violet-950">
                          <summary className="cursor-pointer font-semibold">Exact proposed revision ({finding.patches.length})</summary>
                          {finding.patches.map((patch, index) => <pre key={`${patch.anchor}-${index}`} className="mt-2 whitespace-pre-wrap break-words text-[10px] leading-relaxed">Before: {patch.anchor}\nAfter: {patch.replacement}</pre>)}
                        </details>
                      ) : <p className="mt-2 text-xs text-orbit-muted">Apollo supplied advisory prose only. Accept records agreement; use Edit Prompt to choose any wording yourself.</p>}
                      <div className="mt-3 flex gap-2">
                        <button type="button" disabled={saving} onClick={() => void saveApolloDecision(finding.id, 'accepted')} className={`min-h-[40px] flex-1 rounded-lg border px-3 text-xs font-semibold disabled:opacity-50 ${decision.state === 'accepted' ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-emerald-300 bg-emerald-50 text-emerald-800'}`}>Accept</button>
                        <button type="button" disabled={saving} onClick={() => requiresOverride ? setBlockingRejectConfirmation(finding.id) : void saveApolloDecision(finding.id, 'rejected')} className={`min-h-[40px] flex-1 rounded-lg border px-3 text-xs font-semibold disabled:opacity-50 ${decision.state === 'rejected' ? 'border-slate-700 bg-slate-700 text-white' : 'border-slate-300 bg-white text-slate-700'}`}>Reject{blocking ? ' / override' : ''}</button>
                      </div>
                      {blockingRejectConfirmation === finding.id && (
                        <div className="mt-2 rounded-lg border border-red-300 bg-red-50 p-2 text-xs text-red-900">
                          <p>Record an operator override for this blocking finding? This only records the decision; it cannot approve, cancel, or launch the prompt.</p>
                          <div className="mt-2 flex gap-2"><button type="button" onClick={() => setBlockingRejectConfirmation(null)} className="min-h-[36px] flex-1 rounded border border-red-200 bg-white px-2 font-semibold">Keep unresolved</button><button type="button" onClick={() => { void saveApolloDecision(finding.id, 'rejected', true); setBlockingRejectConfirmation(null); }} className="min-h-[36px] flex-1 rounded bg-red-700 px-2 font-semibold text-white">Confirm override</button></div>
                        </div>
                      )}
                      {error && <p className="mt-2 flex items-center justify-between gap-2 text-xs text-red-700" role="alert">{error}<button type="button" onClick={() => retry && void saveApolloDecision(finding.id, retry.state, retry.override)} className="min-h-[32px] rounded border border-red-300 bg-white px-2 font-semibold">Retry</button></p>}
                    </article>
                  );
                })}
                {stagedPatches.length > 0 && (preview.complete ? <section className="rounded-xl border border-violet-200 bg-violet-50 p-3" data-apollo-change-preview><p className="text-xs font-semibold text-violet-950">Suggested prompt change</p><pre className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded bg-white p-2 text-[10px] text-violet-950">Before:\n{apolloReviewEntry.prompt}\n\nAfter:\n{preview.preview}</pre><button type="button" disabled={apolloPatchSaving} onClick={() => void applyApolloSuggestedChange(stagedPatches)} className="mt-2 min-h-[40px] rounded-lg bg-violet-700 px-3 text-xs font-semibold text-white disabled:opacity-50">{apolloPatchSaving ? 'Applying…' : 'Apply suggested change'}</button></section> : <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">This suggested change is stale. <button type="button" onClick={editPromptFromApolloReview} className="font-semibold underline">Edit Prompt</button></p>)}
                {apolloDecisionNotice && <p className="text-xs font-semibold text-emerald-700" role="status">✓ {apolloDecisionNotice}</p>}
                {apolloPatchError && <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800" role="alert">{apolloPatchError}</p>}
              </div>
              <footer className="flex shrink-0 justify-end border-t border-orbit-border px-4 py-2">
                <button type="button" onClick={closeApolloReview} className="min-h-[40px] rounded-lg border border-orbit-border bg-orbit-bg px-3 text-sm font-semibold text-orbit-text">Done</button>
              </footer>
            </section>
          </div>
        );
      })()}

      <div className={`flex-1 overflow-y-auto px-4 ${stickyPromptEntry ? 'pb-36' : 'pb-4'}`}>
        {loading ? (
          <div className="flex items-center justify-center h-32 text-orbit-muted">Loading...</div>
        ) : filtered.length === 0 && loadError ? null : filtered.length === 0 ? (
          <div className="flex items-center justify-center h-32 text-orbit-muted">No entries</div>
        ) : (
          <div className="space-y-2 pb-4">
            {filtered.map((entry, index) => {
              const approvalDecision = currentApprovalDecision(entry);
              const unqueueReturn = unqueueReturnFor(entry);
              const unqueueable = ['pending', 'queued', 'waiting', 'retrying'].includes(String(entry.status).toLowerCase());
              const comp = entry.number != null
                ? completionData.get(completionKey(entry.project, entry.number))
                : undefined;
              const verdict = resolveMobileVerdict(entry, comp);
              const reportIntegrity = completionReportIntegrityFor(entry, comp);
              const promptVerification = promptVerificationContract(entry, comp);
              const cardStatus = verdict.status || entry.status;
              // Approval controls in the card already explain and resolve this
              // gate. Continue rendering every other queue signal, including
              // older payloads whose approval gate only has the legacy label.
              const queueSignalIsApprovalGate = entry.queueDisplay?.gate?.code === 'approval'
                || /^approval needed\b/i.test(String(entry.queueDisplay?.label || '').trim());
              const autoTriage = evidenceAutoTriageFor(entry);
              const cardLabel = entry.status === 'finalizing'
                ? SETTLING_LABEL
                : entry.status === 'evidence_incomplete'
                  ? autoTriage?.decision === 'salvageable'
                    ? 'Apollo recommendation'
                    : autoTriage?.decision === 'queued_deep_review'
                      ? 'Deep review'
                      : autoTriage?.decision === 'deep_review_available'
                        ? 'Deep review available'
                        : 'Still checking'
                  : verdict.label || (entry.status === 'pending_approval' ? 'approval' : mobilePromptStatusLabel(entry.status));
              const category = mobilePromptStatusCategory(entry.status);
              const priorCategory = index > 0 ? mobilePromptStatusCategory(filtered[index - 1].status) : null;
              const dividerLabel = category === 'other' && priorCategory !== 'other'
                ? 'Needs attention / Other'
                : category === 'completed' && priorCategory !== null && priorCategory !== 'completed'
                  ? 'Completed'
                  : null;
              const titleText = entry.title || extractTitle(entry.prompt);
              const complexityPresentation = getComplexityPresentation(entry.complexity);
              const reviewText = entry.reviewText;
              const reviewVerdict = entry.reviewVerdict;
              const findings = reviewFindings(reviewText);
              const suggestedComplexity = complexitySuggestion(reviewText, entry.complexity);
              const hasNumber = entry.number && (
                titleText.includes(`#${entry.number}`) ||
                titleText.includes(String(entry.number))
              );
              const showNumberPrefix = entry.number && !hasNumber;
              const diaryProjectForEntry = projectsBySlug.get(entry.project);
              const hasDiary = Boolean(diaryProjectForEntry?.diaryPath);
              const showDiary = hasDiary && isLudicrousComplexity(entry.complexity);
              const diaryFileForEntry = entry.diaryFile || undefined;
              const retryRecovery = entry.retryRecovery;
              const retryLineage = retryLineageFor(entry);
              const isRetryRecoveryAttempt = entry.isFallback || Number(entry.fallbackAttempt || 0) > 0 || retryRecovery?.attempt === true || !!retryLineage?.parentQueueRowId;
              const originalPromptNumber = retryRecovery?.originalPromptNumber || retryLineage?.originalPromptNumber || entry.authoritativePromptNumber || entry.number;
              const recoveredNotCommitted = retryRecovery?.state === 'work_recovered_not_committed'
                || (retryRecovery?.state === 'work_already_present' && retryRecovery?.evidenceKind === 'stash');
              const workAlreadyCommitted = retryRecovery?.state === 'work_already_present' && retryRecovery?.evidenceKind === 'commit';
              const retrySuperseded = retrySupersededFor(entry);
              const retryParentLabel = retrySuperseded?.originalPromptNumber || entry.number || entry.queueRowId || entry.id;
              const retryTarget = retrySuperseded?.retryQueueRowId;
              const retryTargetEntry = retryTarget == null ? undefined : entries.find((candidate) => String(candidate.queueRowId ?? candidate.id) === String(retryTarget));
              const retryTargetLabel = retryTargetEntry?.number || retrySuperseded?.retryPromptNumber || `q${retryTarget}`;
              const coordinatorLaunch = coordinatorLaunchFor(entry);
              const numberAllocation = promptNumberAllocationFor(entry);
              const divergence = shippingHealth?.divergences.find((item) => String(item.queueRowId) === String(entry.queueRowId ?? entry.id));
              const isCoordinatorSpawner = entry.status === 'coordinating' && coordinatorLaunch?.role === 'spawner';
              return (
              <Fragment key={entry.id}>
                {dividerLabel && (
                  <div
                    className="flex items-center gap-3 px-1 py-2 pt-4"
                    role="separator"
                    aria-label={`${dividerLabel} section`}
                    data-ob-pl-section-divider={category}
                  >
                    <span className="h-px flex-1 bg-[linear-gradient(90deg,transparent,rgba(123,79,30,0.18),rgba(123,79,30,0.18))]" />
                    <span className="rounded-full border border-[rgba(123,79,30,0.18)] bg-[rgba(123,79,30,0.06)] px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.26em] text-[color:var(--ob-text-muted,#8A7E66)] shadow-[inset_0_1px_0_rgba(255,255,255,0.5)]">
                      {dividerLabel}
                    </span>
                    <span className="h-px flex-1 bg-[linear-gradient(90deg,rgba(123,79,30,0.18),rgba(123,79,30,0.18),transparent)]" />
                  </div>
                )}
              {retrySuperseded ? (
                <div
                  data-ob-queue-row-id={entry.queueRowId}
                  className="rounded-lg border border-orbit-border border-l-4 bg-orbit-surface px-4 py-3 text-xs text-orbit-muted"
                >
                  <span className="font-mono text-[10px]">#{String(retryParentLabel)}</span>
                  <span className="ml-1.5 font-semibold">Superseded — retried as</span>{' '}
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      const target = document.querySelector(`[data-ob-queue-row-id="${String(retryTarget)}"]`);
                      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }}
                    className="font-semibold text-orbit-blue underline"
                  >
                    #{String(retryTargetLabel)}
                  </button>
                  <span className="ml-1 text-[10px]">(attempt {Number(retrySuperseded.attemptNumber || 1)})</span>
                </div>
              ) : <div
                key={entry.id}
                data-ob-queue-row-id={entry.queueRowId}
                className={`bg-orbit-surface rounded-lg border border-orbit-border overflow-hidden ${RUNNING_STATUSES.has(String(entry.status).toLowerCase()) ? 'cursor-pointer' : ''}`}
                onClick={() => {
                  if (RUNNING_STATUSES.has(String(entry.status).toLowerCase())) setRunningDetailId(entry.id);
                }}
              >
                {/* Card header */}
                {!TERMINAL_STATUSES.has(entry.status) && (
                <div className="flex items-stretch">
                  <div className="flex-1 px-4 py-3">
                    <div className="flex items-center gap-2">
                      <span
                        className="w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: entry.project ? getProjectColor(entry.project) : '#888' }}
                      />
                      <span className="text-xs text-orbit-muted truncate">{entry.project}</span>
                      <span className="font-mono text-[11px] font-semibold text-orbit-text">#{String(entry.number ?? entry.queueRowId ?? '')}</span>
                      <span className={`ml-auto px-2 py-0.5 rounded text-[10px] font-medium text-white ${isCoordinatorSpawner ? 'bg-slate-500' : (STATUS_COLORS[cardStatus] || 'bg-gray-600')}`}>
                        {isCoordinatorSpawner ? 'Coordinator mode' : cardLabel}
                      </span>
                      {numberAllocation.emergency && (
                        <span className="rounded border border-red-300 bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-700" title="Derived per-node reserve; duplicate observations are alarms">
                          Emergency #
                        </span>
                      )}
                    </div>
                    {isCoordinatorSpawner && (
                      <p className="mt-1 text-xs text-orbit-muted">Coordinator #{String(coordinatorLaunch?.coordinatorId ?? '')} is executing its plan.</p>
                    )}
                    {entry.queueDisplay?.label && !queueSignalIsApprovalGate && (entry.queueDisplay.state !== 'active' || entry.queueDisplay.gate) && (
                      <p
                        className="mt-1 text-xs font-medium text-amber-800"
                        data-ob-queue-display={entry.queueDisplay.state}
                        title={entry.queueDisplay.gate?.nextAction || entry.queueDisplay.label}
                      >
                        {entry.queueDisplay.label}
                      </p>
                    )}
                    {entry.approvalReconciliation && (
                      <p className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900" data-orbit-approval-reconciliation>
                        {entry.approvalReconciliation.message}
                      </p>
                    )}
                    {approvalDecision.showApprovalProvenance && (
                      <p className="mt-1 text-xs text-orbit-muted">{approvalDecision.approvalProvenanceText}</p>
                    )}
                    {unqueueReturn && (
                      <p className="mt-1 text-xs font-semibold text-orbit-muted" data-testid="unqueue-notice">
                        Unqueued · was approved {new Date(unqueueReturn.approvedAt).toLocaleString()}
                      </p>
                    )}
                    {(entry.status === 'finalizing' || entry.status === 'evidence_incomplete') && (
                      <p className="mt-2 rounded-md border-l-2 border-blue-500 bg-blue-50 px-2 py-1 text-xs font-medium text-blue-700" data-orbit-run-verifying>
                        {entry.terminalReason?.headline || (entry.status === 'evidence_incomplete' ? 'Could not determine — still checking' : 'Reconciliation is checking this run')}
                      </p>
                    )}
                    {entry.status === 'evidence_incomplete' && autoTriage?.decision === 'salvageable' && (
                      <div className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3" data-orbit-apollo-salvage-recommendation>
                        <p className="text-xs font-semibold text-emerald-800">
                          Apollo: salvageable — commit these {(autoTriage.files || []).length} files by pathspec
                        </p>
                        {autoTriage.reason && <p className="mt-1 text-xs leading-relaxed text-emerald-700">{autoTriage.reason}</p>}
                        {(autoTriage.files || []).length > 0 && (
                          <p className="mt-1 break-words font-mono text-[10px] leading-relaxed text-emerald-800">
                            {(autoTriage.files || []).join(', ')}
                          </p>
                        )}
                        {canApprovePrompts && (
                          <button
                            type="button"
                            onClick={(event) => { event.stopPropagation(); void handleApproveTriageSalvage(entry); }}
                            disabled={actionLoading === entry.id || !navigator.onLine}
                            className="mt-2 min-h-[44px] w-full rounded-lg bg-emerald-600 px-3 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {actionLoading === entry.id ? 'Committing…' : 'Approve salvage commit'}
                          </button>
                        )}
                      </div>
                    )}
                    {entry.status === 'evidence_incomplete' && autoTriage?.decision === 'deep_review_available' && (
                      <div className="mt-2 rounded-lg border border-violet-200 bg-violet-50 p-3" data-orbit-deep-review-offer>
                        <p className="text-xs font-semibold text-violet-800">Deep review available</p>
                        <p className="mt-1 text-xs leading-relaxed text-violet-700">
                          Orbit could not attribute this run automatically. Nothing has been queued — request an
                          investigation prompt only if you want one.
                        </p>
                        {autoTriage.reason && (
                          <p className="mt-1 text-xs leading-relaxed text-violet-700">{autoTriage.reason}</p>
                        )}
                        {canApprovePrompts && (
                          <button
                            type="button"
                            onClick={(event) => { event.stopPropagation(); void handleRequestDeepReview(entry); }}
                            disabled={actionLoading === entry.id || !navigator.onLine}
                            className="mt-2 min-h-[44px] w-full rounded-lg bg-violet-600 px-3 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {actionLoading === entry.id ? 'Queueing…' : 'Request deep review'}
                          </button>
                        )}
                      </div>
                    )}
                    {entry.status === 'evidence_incomplete' && autoTriage?.decision === 'queued_deep_review' && (
                      <div className="mt-2 rounded-lg border border-violet-200 bg-violet-50 p-3 text-xs text-violet-800" data-orbit-frontier-triage-escalation>
                        <p className="font-semibold">Escalated for deep review</p>
                        <p className="mt-1">
                          Investigation prompt {autoTriage.frontierPromptNumber ? `#${autoTriage.frontierPromptNumber}` : `q${autoTriage.frontierQueueRowId}`} is waiting at the normal approval gate.
                        </p>
                      </div>
                    )}
                    {entry.status === 'evidence_incomplete' && (autoTriage?.history?.length || 0) > 0 && (
                      <div className="mt-2 border-l border-orbit-border pl-2 text-[10px] leading-relaxed text-orbit-muted" data-orbit-evidence-triage-history>
                        {autoTriage!.history!.map((event, eventIndex) => (
                          <p key={`${eventIndex}-${event.tier}-${event.decision}`}>
                            Tier {event.tier}: {String(event.decision || '').replace(/_/g, ' ')}
                            {event.reason ? ` — ${event.reason}` : ''}
                          </p>
                        ))}
                      </div>
                    )}
                    {divergence && (
                      <p className="mt-2 rounded-md border-l-2 border-amber-500 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800" data-orbit-shipping-divergence>
                        Shipping evidence disagrees: row, git, completion log, and projection are shown separately in Pipeline health.
                      </p>
                    )}
                    {reportIntegrity && <div className="mt-2"><CompletionReportWarning integrity={reportIntegrity} /></div>}
                    {promptVerification && <div className="mt-2"><PromptVerificationChecklist contract={promptVerification} /></div>}
                    {entry.status === 'finalizing_blocked' && entry.terminalReason?.headline && (
                      <p className="mt-2 text-xs font-medium text-amber-700" data-orbit-run-branch-conflict>
                        {entry.terminalReason.headline}
                      </p>
                    )}
                    {isRetryRecoveryAttempt && (
                      <p className="mt-1 text-[11px] font-semibold text-blue-600" data-orbit-retry-recovery-attempt>
                        Retry / recovery attempt{retryRecovery?.attemptNumber ? ` ${retryRecovery.attemptNumber}` : ''}
                        {originalPromptNumber ? ` for #${originalPromptNumber}` : ''}
                      </p>
                    )}
                    <p className="mt-2 text-sm font-semibold leading-snug text-orbit-text" style={titleExpanded.has(entry.id) ? undefined : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                      {showNumberPrefix ? `#${entry.number} — ` : ''}{titleText}
                    </p>
                    {titleText.length > 96 && <button type="button" onClick={(event) => { event.stopPropagation(); setTitleExpanded((current) => { const next = new Set(current); if (next.has(entry.id)) next.delete(entry.id); else next.add(entry.id); return next; }); }} className="mt-1 text-xs font-semibold text-orbit-blue">{titleExpanded.has(entry.id) ? 'Show less' : 'Show more'}</button>}
                    {numberAllocation.warning && (
                      <p className="mt-2 rounded-md border-l-2 border-amber-500 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800" data-orbit-prompt-number-warning>
                        Numbering warning: {numberAllocation.warning}
                      </p>
                    )}
                    <div className="mt-2 flex items-center gap-2">
                      <span
                        className="inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wide"
                        style={getComplexityBadge(entry.complexity).style}
                      >
                        {getComplexityBadge(entry.complexity).label}
                      </span>
                      {complexityPresentation && (
                        <span
                          className="font-mono text-xs font-semibold tracking-wide"
                          style={{ color: complexityPresentation.color }}
                          aria-label={`${getComplexityBadge(entry.complexity).label.toLowerCase()} complexity`}
                        >
                          {complexityPresentation.dollarTier}
                        </span>
                      )}
                    </div>
                    <p className="mt-2 text-xs font-medium text-orbit-muted">{approvalDecision.approvable ? 'Needs approval' : entry.status === 'approved' ? 'Approved' : RUNNING_STATUSES.has(String(entry.status).toLowerCase()) ? 'Running' : cardLabel}</p>
                  </div>

                  {isRetryableQueueEntry(entry) && (
                    <div className="flex flex-col justify-center gap-2 px-3 border-l border-orbit-border shrink-0">
                      <button
                        onClick={() => handleRetry(entry)}
                        disabled={actionLoading === entry.id}
                        className="px-3 py-1.5 rounded-full text-xs font-semibold min-h-[44px] border border-red-200 bg-red-50 text-red-600 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {actionLoading === entry.id ? 'Retrying…' : '↩ Retry'}
                      </button>
                      <button
                        type="button"
                        data-retry-on-model
                        onClick={() => void openRetryModelPicker(entry)}
                        disabled={actionLoading === entry.id || !navigator.onLine}
                        className={`px-3 py-1.5 rounded-full text-xs min-h-[44px] border disabled:opacity-50 disabled:cursor-not-allowed ${entry.retryFailureClass?.classification === 'runner_side_failure' ? 'border-orbit-blue bg-orbit-blue text-white font-bold' : 'border-orbit-border bg-white text-orbit-text font-semibold'}`}
                      >
                        Retry on…
                      </button>
                    </div>
                  )}
                </div>
                )}

                {entry.retryFailureClass && (
                  <p
                    data-retry-failure-class={entry.retryFailureClass.classification}
                    className={`mx-4 mb-3 text-xs ${entry.retryFailureClass.classification === 'runner_side_failure' ? 'font-bold text-orbit-blue' : 'font-medium text-orbit-muted'}`}
                  >
                    {entry.retryFailureClass.label || 'Failure'} — {entry.retryFailureClass.detail || ''}
                  </p>
                )}

                {(recoveredNotCommitted || workAlreadyCommitted) && (
                  <div
                    className={`mx-4 mb-3 rounded-lg border px-3 py-2 text-xs leading-relaxed ${recoveredNotCommitted ? 'border-amber-300 bg-amber-50 text-amber-800' : 'border-emerald-300 bg-emerald-50 text-emerald-800'}`}
                    data-orbit-retry-recovery-state={retryRecovery?.state}
                  >
                    <strong>{recoveredNotCommitted ? 'Work recovered, not committed' : "Work already present — recover, don't re-run"}</strong>
                    {retryRecovery?.stashRef && <span> · <code className="font-mono">{retryRecovery.stashRef}</code></span>}
                    {retryRecovery?.commit && <span> · commit <code className="font-mono">{retryRecovery.commit.slice(0, 12)}</code></span>}
                  </div>
                )}

                {entry.verdictCorrection?.message && (
                  <div className="mx-4 mb-3 rounded-lg border-l-4 border-blue-500 bg-blue-50 px-3 py-2 text-xs leading-relaxed text-blue-800" data-orbit-verdict-correction>
                    <strong>Corrected:</strong> {entry.verdictCorrection.message}
                  </div>
                )}

                {!TERMINAL_STATUSES.has(entry.status) && (reviewVerdict || findings.length > 0 || suggestedComplexity) && (
                  <div className="mx-4 mb-3">
                    {(() => {
                      const review = apolloFindingsForReview(reviewText);
                      const decisions = persistedApolloDecisions(entry, reviewText);
                      const handled = review.findings.filter((finding) => ['accepted', 'rejected'].includes(decisions[finding.id]?.state || 'unresolved')).length;
                      const unresolved = Math.max(0, review.findings.length - handled);
                      if (review.findings.length === 0) return <p className="rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-2 text-xs font-semibold text-emerald-800" data-apollo-ready-no-findings>Apollo: {String(reviewVerdict || 'Ready').replace(/^READY$/i, 'Ready')} · No findings</p>;
                      if (unresolved === 0) return <p className="rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-2 text-xs font-semibold text-emerald-800" data-apollo-review-complete>✓ Apollo review complete</p>;
                      return <button type="button" onClick={(event) => { event.stopPropagation(); openApolloReview(entry); }} className="min-h-[40px] w-full rounded-md border border-violet-200 bg-violet-50 px-2.5 text-left text-xs font-semibold text-violet-900" data-apollo-review-progress>Apollo: {reviewVerdict || 'Review'} · {unresolved} unresolved</button>;
                    })()}
                    {suggestedComplexity && (
                      <div className="mt-2 rounded-lg border border-violet-200 bg-violet-50 p-2.5 text-xs text-violet-950">
                        <p>
                          Reviewer suggests <strong>{suggestedComplexity.recommended}</strong>
                          {suggestedComplexity.reason ? ` — ${suggestedComplexity.reason}` : ''}
                        </p>
                        <button
                          type="button"
                          onClick={(event) => { event.stopPropagation(); handleBumpComplexity(entry, suggestedComplexity.recommended!); }}
                          disabled={complexityBumpLoading === entry.id || complexityBumpedIds.has(entry.id)}
                          className="mt-2 min-h-[44px] rounded-lg border border-violet-500 bg-white px-3 text-sm font-semibold text-violet-800 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {complexityBumpLoading === entry.id ? 'Bumping…' : complexityBumpedIds.has(entry.id) ? `Bumped to ${suggestedComplexity.recommended}` : `Bump to ${suggestedComplexity.recommended}`}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {canApprovePrompts && approvalDecision.showApprovalControls && (
                  <div style={{ display: 'flex', gap: 8, padding: '8px 16px 12px' }}>
                    <button
                      onClick={(e) => { e.stopPropagation(); void handleApproveEntry(entry); }}
                      disabled={actionLoading === entry.id}
                      style={{
                        flex: 1, minHeight: 44, borderRadius: 8,
                        background: '#22c55e', color: 'white',
                        fontWeight: 700, fontSize: 14, border: 'none',
                        cursor: 'pointer', display: 'flex', alignItems: 'center',
                        justifyContent: 'center', gap: 4,
                        opacity: actionLoading === entry.id ? 0.5 : 1,
                      }}
                    >
                      {entry.status === 'pending_approval' ? 'Approve' : 'Approve & run'}
                    </button>
                    <button
                      onClick={(e) => { e.stopPropagation(); setConfirmAction({ kind: 'cancel', entryId: entry.id }); }}
                      disabled={actionLoading === entry.id}
                      style={{
                        height: 36, alignSelf: 'center', padding: '0 12px', borderRadius: 8,
                        background: 'transparent', color: '#ef4444',
                        fontWeight: 600, fontSize: 14,
                        border: '1.5px solid #ef4444',
                        cursor: 'pointer', display: 'flex', alignItems: 'center',
                        justifyContent: 'center', gap: 4,
                        opacity: actionLoading === entry.id ? 0.5 : 1,
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                )}
                {canApprovePrompts && unqueueable && (
                  <div className="flex justify-end px-4 pb-3">
                    <button
                      type="button"
                      onClick={(event) => { event.stopPropagation(); setConfirmAction({ kind: 'unqueue', entryId: entry.id }); }}
                      disabled={actionLoading === entry.id}
                      className="min-h-[36px] rounded-lg border border-slate-500 px-3 text-sm font-semibold text-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Unqueue
                    </button>
                  </div>
                )}

                {/* Completion data — default view for terminal entries */}
                {TERMINAL_STATUSES.has(entry.status) && (
                  <CompletionDetail
                    entry={entry}
                    comp={comp}
                    localNodeName={localNodeName}
                    onViewLog={(selectedEntry, selectedComp) => loadCompletionLog(selectedEntry, selectedComp)}
                    onBumpComplexity={handleBumpComplexity}
                    complexityBumped={complexityBumpedIds.has(entry.id)}
                    complexityBumpLoading={complexityBumpLoading === entry.id}
                  />
                )}

                {/* Card footer — view prompt toggle + non-sticky actions */}
                <div className="border-t border-orbit-border">
                    {/* pending: Cancel */}
                  {canApprovePrompts && entry.status === 'pending' && (
                    <div className="px-4 pb-1">
                      <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-700">
                        Pending prompts are shown in the fixed action bar when the prompt text is open.
                      </p>
                      {retryLineage?.parentQueueRowId && (
                        <button
                          type="button"
                          onClick={(event) => { event.stopPropagation(); setConfirmAction({ kind: 'cancel', entryId: entry.id }); }}
                          className="mt-2 min-h-[44px] w-full rounded-lg border border-red-200 bg-red-50 py-2.5 text-sm font-semibold text-red-600"
                        >
                          Cancel retry
                        </button>
                      )}
                    </div>
                  )}
                  {/* running: Cancel with inline confirmation */}
                  {entry.status === 'running' && (canApprovePrompts || showDiary) && (
                    <div className="flex gap-2 px-4 pt-3 pb-1">
                      {showDiary && diaryProjectForEntry && (
                        <button
                          onClick={(event) => { event.stopPropagation(); openDiary(diaryProjectForEntry, !diaryFileForEntry, diaryFileForEntry); }}
                          className="min-h-[44px] flex-1 rounded-lg border border-orbit-blue/30 bg-blue-50 py-2.5 text-sm font-semibold text-orbit-blue"
                        >
                          Diary
                        </button>
                      )}
                      {canApprovePrompts && (
                        <button
                          onClick={(event) => {
                            event.stopPropagation();
                            setConfirmAction({ kind: 'cancel', entryId: entry.id });
                          }}
                          className="min-h-[44px] flex-1 rounded-lg border border-red-200 bg-red-50 py-2.5 text-sm font-semibold text-red-600"
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  )}
                  {TERMINAL_STATUSES.has(entry.status) && showDiary && diaryProjectForEntry && (
                    <div className="flex gap-2 px-4 pt-3 pb-1">
                      <button
                        onClick={(event) => { event.stopPropagation(); openDiary(diaryProjectForEntry, false, diaryFileForEntry); }}
                        className="min-h-[44px] w-full rounded-lg border border-orbit-blue/30 bg-blue-50 py-2.5 text-sm font-semibold text-orbit-blue"
                      >
                        Diary
                      </button>
                    </div>
                  )}

                  {/* failed: Retry */}
                  {isRetryableQueueEntry(entry) && (
                    <div className="flex gap-2 px-4 pt-3 pb-1">
                      <button
                        onClick={() => handleRetry(entry)}
                        disabled={actionLoading === entry.id}
                        className="flex-1 py-2.5 rounded-lg bg-orbit-blue text-white font-semibold text-sm min-h-[44px] disabled:opacity-50"
                      >
                        {actionLoading === entry.id ? '…' : 'Retry'}
                      </button>
                      <button
                        type="button"
                        data-retry-on-model
                        onClick={() => void openRetryModelPicker(entry)}
                        disabled={actionLoading === entry.id || !navigator.onLine}
                        className={`flex-1 py-2.5 rounded-lg border text-sm min-h-[44px] disabled:opacity-50 ${entry.retryFailureClass?.classification === 'runner_side_failure' ? 'border-orbit-blue bg-orbit-blue text-white font-bold' : 'border-orbit-border bg-white text-orbit-text font-semibold'}`}
                      >
                        Retry on…
                      </button>
                    </div>
                  )}

                  {/* View prompt toggle — always visible */}
                  <div className="px-4 py-2.5 flex justify-end">
                    <button
                      onClick={(event) => {
                        event.stopPropagation();
                        togglePromptContent(entry);
                      }}
                      className="text-xs text-orbit-muted hover:text-orbit-text transition-colors"
                    >
                      {promptExpanded.has(entry.id) ? 'Hide prompt ▴' : 'View prompt ▾'}
                    </button>
                  </div>
                </div>

                {/* Prompt content (collapsed by default) */}
                {promptExpanded.has(entry.id) && (
                  <div className="border-t border-orbit-border px-4 pb-40" data-prompt-detail={entry.id}>
                    {(() => {
                      const detail = promptDetails.get(entry.id);
                      if (detail?.status === 'loading') {
                        return <p className="mt-3 text-xs text-orbit-muted" role="status">Loading full prompt…</p>;
                      }
                      if (detail?.status === 'error') {
                        return <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800" role="alert">
                          <p>{detail.error || 'Could not load the full prompt.'}</p>
                          <button
                            type="button"
                            onClick={() => void loadPromptContent(entry, { refresh: true })}
                            className="mt-2 min-h-[36px] rounded-md border border-red-300 bg-white px-3 font-semibold"
                          >
                            Retry prompt load
                          </button>
                        </div>;
                      }
                      if (detail?.status === 'loaded') {
                        return <>
                          <div className="mt-3 flex flex-wrap gap-2">
                            {isPromptEditable(entry) && (
                              <button
                                type="button"
                                onClick={() => void openPromptEditor(entry)}
                                className="min-h-[40px] rounded-lg border border-orbit-blue/30 bg-blue-50 px-3 text-sm font-semibold text-orbit-blue"
                              >
                                Edit Prompt
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void loadPromptContent(entry, { refresh: true })}
                              className="min-h-[40px] rounded-lg border border-orbit-border bg-orbit-bg px-3 text-sm font-semibold text-orbit-text"
                            >
                              Refresh prompt
                            </button>
                          </div>
                          <pre
                            className="mt-3 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-orbit-bg p-3 text-xs leading-relaxed text-orbit-text"
                            style={{ maxHeight: 'calc(var(--orbit-viewport-height, 100dvh) - 17rem)' }}
                          >
                            {detail.content}
                          </pre>
                        </>;
                      }
                      return <p className="mt-3 text-xs text-orbit-muted" role="status">Preparing prompt details…</p>;
                    })()}
                  </div>
                )}

              </div>}
              </Fragment>
              );
            })}
          </div>
        )}
      </div>

      {stickyPromptEntry && (
        <div
          className="fixed left-0 right-0 z-40"
          style={{ bottom: 'calc(72px + var(--orbit-safe-area-bottom, 0px) + 12px)' }}
        >
          <div className="mx-4 rounded-2xl border border-orbit-border bg-orbit-surface/95 px-3 py-3 shadow-[0_14px_32px_-18px_rgba(15,23,42,0.45)] backdrop-blur">
            <div className="flex items-center gap-3">
              <button
                onClick={() => setConfirmAction({ kind: 'cancel', entryId: stickyPromptEntry.id })}
                disabled={actionLoading === stickyPromptEntry.id}
                className="min-h-[44px] flex-1 rounded-full border border-orbit-border bg-transparent px-4 py-2.5 text-sm font-semibold text-orbit-text disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={() => void handleApproveEntry(stickyPromptEntry)}
                disabled={actionLoading === stickyPromptEntry.id}
                className="min-h-[44px] flex-[1.35] rounded-full bg-amber-600 px-4 py-2.5 text-sm font-semibold text-white shadow-[0_10px_20px_-12px_rgba(217,119,6,0.85)] disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {actionLoading === stickyPromptEntry.id ? 'Working…' : 'Approve & run'}
              </button>
            </div>
          </div>
        </div>
      )}
      {diaryProject && (
        <section className="fixed inset-0 z-[100] flex flex-col bg-orbit-bg" aria-label={`${diaryProject.name} diary`}>
          <header className="flex min-h-[56px] items-center gap-3 border-b border-orbit-border bg-orbit-surface px-4">
            <button type="button" onClick={closeDiary} className="min-h-[44px] rounded-lg px-3 text-sm font-semibold text-orbit-text">Back</button>
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-orbit-text">Diary</p>
              <p className="truncate text-xs text-orbit-muted">{diaryProject.name}</p>
            </div>
          </header>
          <div className="min-h-0 flex-1"><DiaryFrame projectSlug={diaryProject.slug} preferActive={diaryPreferActive} diaryFile={diaryFile} /></div>
        </section>
      )}

      {runningDetailEntry && (
        <RunningDetail entry={runningDetailEntry} onClose={() => setRunningDetailId(null)} />
      )}
    </div>
  );
}
