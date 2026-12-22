import { mobileCredential } from '../services/accountSession';
import { fetchWithDeadline, withDeadline } from './requestDeadline.js';
import { mobileBuildsUnifiedHistoryUrl } from './release-history-url';
import type { MobileAgentLaunchOperation } from './agentSessionLaunch.js';
import { mapServerEntry } from './queueEntryMapper.js';

export { mapServerEntry } from './queueEntryMapper.js';

const BASE_URL = window.location.origin;

export interface MobileNode {
  nodeId: string;
  nodeLabel: string;
  platform: string;
  online: boolean;
  isLocal: boolean;
  mobileUrl: string | null;
}
// General request transport deadline, not an Agent Session startup deadline.
// Measured 2026-09-10 with two mobile-route rows held for 1,600ms and 15,050ms:
// the accepted operation response completed before either hold, then polling observed
// the authoritative result. Launch duration is reported by operation.elapsedMs.
export const API_REQUEST_TIMEOUT_MS = 15_000;
export const BOOT_AUTH_TIMEOUT_MS = 8_000;
const AUTH_ERROR_KEY = 'orbit-auth-error';

const getToken = mobileCredential;

function clearAuth() {
  if (mobileCredential()?.startsWith('mob_')) {
    window.dispatchEvent(new Event('orbit:machine-unavailable'));
    return;
  }
  localStorage.removeItem('orbit-token');
  document.cookie = 'orbit-token=; path=/; max-age=0; SameSite=Strict';
  sessionStorage.setItem(AUTH_ERROR_KEY, 'invalid_token');
  window.dispatchEvent(new Event('orbit:auth-invalidated'));
}

type TokenValidationResult = {
  valid: boolean;
  reason?: 'invalid_token' | 'timeout' | 'unreachable' | 'server_error' | 'malformed';
  invalidated?: boolean;
};

let validationInFlight: Promise<TokenValidationResult> | null = null;
let validationToken: string | null = null;
const consecutiveInvalidTokens = new Map<string, number>();

async function validateSavedToken(token = getToken()): Promise<TokenValidationResult> {
  if (!token) return { valid: false, reason: 'invalid_token' };
  if (validationInFlight && validationToken === token) return validationInFlight;

  validationToken = token;
  validationInFlight = (async () => {
    try {
      const res = await fetchWithTimeout(`${BASE_URL}/api/auth/validate-token`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }, BOOT_AUTH_TIMEOUT_MS);
      const body = await res.json().catch(() => null) as { ok?: unknown; error?: unknown } | null;
      if (res.ok && body?.ok === true) {
        consecutiveInvalidTokens.delete(token);
        return { valid: true };
      }
      if (res.status === 401 && body?.error === 'invalid_token') {
        const failures = (consecutiveInvalidTokens.get(token) ?? 0) + 1;
        consecutiveInvalidTokens.set(token, failures);
        if (failures >= 2 && getToken() === token) {
          clearAuth();
          return { valid: false, reason: 'invalid_token', invalidated: true };
        }
        return { valid: false, reason: 'invalid_token' };
      }
      return { valid: false, reason: body ? 'server_error' : 'malformed' };
    } catch (error) {
      if (error instanceof ApiTimeoutError) return { valid: false, reason: 'timeout' };
      return { valid: false, reason: 'unreachable' };
    }
  })();

  try {
    return await validationInFlight;
  } finally {
    validationInFlight = null;
    validationToken = null;
  }
}

export class ApiTimeoutError extends Error {
  timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`);
    this.name = 'ApiTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export async function fetchWithTimeout(input: RequestInfo | URL, options: RequestInit = {}, timeoutMs = API_REQUEST_TIMEOUT_MS): Promise<Response> {
  try { return await fetchWithDeadline(input, options, timeoutMs); }
  catch (error) {
    if (error instanceof Error && /timed out/.test(error.message)) throw new ApiTimeoutError(timeoutMs);
    throw error;
  }
}

export class ApiHttpError extends Error {
  status: number;
  body: Record<string, unknown>;

  constructor(status: number, statusText: string, body: Record<string, unknown> = {}) {
    super(String(body.error || body.message || `${status} ${statusText}`));
    this.name = 'ApiHttpError';
    this.status = status;
    this.body = body;
  }
}

function isSafeToRetry(options: RequestInit): boolean {
  const method = (options.method ?? 'GET').toUpperCase();
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
}

async function rejectUnauthorized(token: string | null): Promise<never> {
  await validateSavedToken(token);
  throw new ApiHttpError(401, 'Unauthorized');
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> || {}),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const method = String(options.method ?? 'GET').toUpperCase();
  if (path.startsWith('/boards') && path !== '/boards/acceptance' && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const acceptanceResponse = await fetchWithTimeout(`${BASE_URL}/boards/acceptance`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ method, path: new URL(path, BASE_URL).pathname }),
    });
    const acceptanceBody = await acceptanceResponse.json().catch(() => ({})) as Record<string, unknown>;
    if (!acceptanceResponse.ok || typeof acceptanceBody.acceptance !== 'string') {
      throw new ApiHttpError(acceptanceResponse.status, acceptanceResponse.statusText, acceptanceBody);
    }
    headers['X-Orbit-Board-Acceptance'] = acceptanceBody.acceptance;
  }

  const send = () => fetchWithTimeout(`${BASE_URL}${path}`, { ...options, headers });
  let res = await send();
  if (res.status === 401) {
    const validation = await validateSavedToken(token);
    if (validation.valid && isSafeToRetry(options)) res = await send();
    if (res.status === 401) {
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      throw new ApiHttpError(401, res.statusText, body);
    }
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as Record<string, unknown>;
    throw new ApiHttpError(res.status, res.statusText, body);
  }
  const buffer = await res.arrayBuffer();
  const decoder = new TextDecoder('utf-8');
  const text = decoder.decode(buffer);
  if (!text.trim()) return undefined as T;
  return JSON.parse(text);
}

async function requestOptional<T>(path: string): Promise<T | null> {
  const token = getToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const send = () => fetchWithTimeout(`${BASE_URL}${path}`, { headers });
  let res = await send();
  if (res.status === 401) {
    const validation = await validateSavedToken(token);
    if (validation.valid) res = await send();
    if (res.status === 401) {
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      throw new ApiHttpError(401, res.statusText, body);
    }
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as Record<string, unknown>;
    throw new ApiHttpError(res.status, res.statusText, body);
  }
  const buffer = await res.arrayBuffer();
  const decoder = new TextDecoder('utf-8');
  const text = decoder.decode(buffer);
  if (!text.trim()) return null;
  return JSON.parse(text);
}

async function requestText(path: string): Promise<string> {
  const token = getToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const send = () => fetchWithTimeout(`${BASE_URL}${path}`, { headers });
  let res = await send();
  if (res.status === 401) {
    const validation = await validateSavedToken(token);
    if (validation.valid) res = await send();
    if (res.status === 401) {
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      throw new ApiHttpError(401, res.statusText, body);
    }
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as Record<string, unknown>;
    throw new ApiHttpError(res.status, res.statusText, body);
  }
  return res.text();
}

export interface Project {
  slug: string;
  name: string;
  color?: string;
  status?: string;
  group?: string;
  path?: string;
  diaryPath?: string;
  mobileBuilds?: MobileBuildsCapability | null;
  _projectSettings?: Record<string, unknown>;
}

export interface MobileBuildPlatformCapability {
  available?: boolean;
  framework?: string;
  supported?: boolean;
  unsupportedReason?: string | null;
  requiresMac?: boolean;
  target?: string;
  shipTarget?: string;
  releaseTarget?: string;
  targets?: unknown;
  buildStrategies?: unknown;
}

export interface MobileBuildsCapability {
  android?: MobileBuildPlatformCapability;
  ios?: MobileBuildPlatformCapability;
  fastlane?: {
    detected?: boolean;
    lanes?: string[];
  };
}

export type DispatchUploadIntent = 'build_only' | 'upload' | 'testflight';
export type DispatchMobileBuildAction = 'ios-build' | 'ios-ship';

interface UnifiedMobileBuildBase {
  _pbKey: string;
  id: string | number;
  project?: string;
  target?: string;
  platform?: string;
  status?: string;
  status_message?: string | null;
  snapshot_digest?: string | null;
  started_at?: string;
  artifact_path?: string;
  artifactExists?: boolean;
  result?: string;
  error_message?: string | null;
  version?: string | null;
  build_number?: number | string | null;
  source?: 'local' | 'remote' | string;
  sourceNodeId?: string;
  sourceNodeLabel?: string;
  node?: string;
  [key: string]: unknown;
}

export type UnifiedMobileBuild =
  | (UnifiedMobileBuildBase & {
      engine: 'legacy';
      ended_at?: string | null;
      timestamp?: string;
      created_at?: string;
      duration_ms?: number;
      exit_code?: number | null;
    })
  | (UnifiedMobileBuildBase & {
      engine: 'dispatch';
      finished_at?: string | null;
      live?: { running?: boolean; startedAt?: string } | null;
      verify_result?: string;
      verify_output?: string | null;
      upload_intent?: DispatchUploadIntent;
      upload_outcome?: string;
      upload_message?: string;
    });

export interface MobileBuildsUnifiedResponse {
  ok: boolean;
  project?: string;
  builds: UnifiedMobileBuild[];
  degraded?: boolean;
  mode?: string;
  sources?: {
    legacy?: { available?: boolean; count?: number; error?: string };
    dispatch?: { available?: boolean; count?: number; error?: string };
    remote?: {
      available?: boolean;
      count?: number;
      nodes?: Array<{ nodeId: string; nodeLabel?: string; available?: boolean; count?: number; error?: string }>;
      error?: string;
    };
  };
}

export interface DispatchBuild {
  id: string | number;
  project?: string;
  target?: string;
  platform?: string;
  status?: string;
  status_message?: string | null;
  snapshot_digest?: string | null;
  node?: string;
  started_at?: string;
  finished_at?: string | null;
  artifact_path?: string;
  artifactExists?: boolean;
  verify_result?: string;
  upload_intent?: DispatchUploadIntent;
  upload_outcome?: string;
  upload_message?: string;
  live?: { running?: boolean; startedAt?: string } | null;
  [key: string]: unknown;
}

export interface DispatchMobileMac {
  nodeId: string;
  nodeLabel?: string;
  platform?: string;
  online?: boolean;
}

export interface DispatchMobileCapability {
  online?: boolean;
  projectAvailable?: boolean;
  iosProjectAvailable?: boolean;
  toolchainReady?: boolean;
  iosBuildConfigured?: boolean;
  iosShipConfigured?: boolean;
  reason?: string;
  [key: string]: unknown;
}

export interface DispatchBuildStartResponse {
  buildId: string;
  logPath?: string;
  targetNodeId?: string;
  action?: DispatchMobileBuildAction;
  reused?: boolean;
  status?: string;
  statusMessage?: string | null;
  snapshotDigest?: string | null;
}

export interface CompletionReportIntegrity {
  flagged: boolean;
  displayWarning?: boolean;
  marker?: string | null;
  headline?: string | null;
  presentationHeadline?: string | null;
  safeSummary?: string | null;
  templateResidue?: boolean;
  commitMismatch?: boolean;
  commitUnresolved?: boolean;
  verdictInferred?: boolean;
  reportedCommit?: string | null;
  verifiedCommit?: string | null;
  verificationContract?: {
    required: boolean;
    applicable?: boolean;
    predatesContract?: boolean;
    complete: boolean;
    contractSatisfied: boolean;
    canShip: boolean;
    state?: 'verification_passed' | 'verification_reported' | 'verification_failed' | 'verification_unreported' | 'pre_contract' | null;
    answeredCount?: number;
    checkedCount?: number;
    needsOperatorCount?: number;
    totalCount?: number;
    summary?: string;
    items: Array<{
      item: string;
      status: 'pass' | 'fail' | 'timeout' | 'spawn-failure' | 'queue-starvation' | 'not-run' | 'unreported';
      evidence?: string;
      answered?: boolean;
      provenance?: 'orbit' | 'agent';
      command?: string | null;
      exitCode?: number | null;
      durationMs?: number | null;
      outcome?: string;
      executed?: boolean;
    }>;
  } | null;
  suppressConflictingStatus?: boolean;
  presentationIssues?: Array<{ code?: string; message?: string }>;
  issues?: Array<{ code?: string; message?: string }>;
}

export interface PromptCommitDisplay {
  visible: boolean;
  state: 'verified' | 'unverified';
  hash: string | null;
  linkHash: string | null;
  label: string;
  provenance: {
    label: 'Pre-integration commit';
    hash: string;
    differsFromVerified: boolean;
  } | null;
}

export interface QueueEntry {
  id: string;
  project: string;
  prompt: string;
  /** The hot feed intentionally omitted this row's full prompt body. */
  contentOmitted?: boolean;
  status: string;
  /** Server-authoritative Pipeline placement; never infer it from status. */
  section: string;
  dispatchEligibility?: {
    eligible: boolean;
    reason?: string | null;
    authority?: string | null;
  } | null;
  approvalProvenance?: string | null;
  approvalReconciliation?: {
    state: 'stale' | 'invalid';
    reason: string;
    message: string;
  } | null;
  queueDisplay?: {
    contract: string;
    state: 'waiting' | 'active' | 'blocked';
    position: number | null;
    label: string;
    gate: {
      code: string;
      label: string;
      nextAction?: string | null;
    } | null;
  } | null;
  title?: string;
  number?: number | string;
  sessionId?: string;
  promptNumber?: number | string;
  queueRowId?: number | string;
  /** Project-relative diary file resolved by the server for this queue row. */
  diaryFile?: string | null;
  description?: string;
  slug?: string;
  complexity?: string;
  model?: string;
  needsInput?: boolean;
  created?: string;
  updated?: string;
  startedAt?: string;
  completedAt?: string;
  sourceNode?: string | null;
  notes?: string;
  reportIntegrity?: CompletionReportIntegrity | null;
  commitDisplay?: PromptCommitDisplay | null;
  terminalReason?: {
    state?: string;
    reason?: string;
    headline?: string;
    evidence?: Record<string, unknown>;
    [key: string]: unknown;
  } | null;
  retryFailureClass?: {
    classification?: 'runner_side_failure' | 'task_side_failure' | string;
    label?: string;
    detail?: string;
    failedProvider?: string | null;
  } | null;
  verdictCorrection?: {
    oldVerdict?: string | null;
    newVerdict?: string | null;
    reason?: string | null;
    message?: string | null;
  } | null;
  isFallback?: boolean;
  fallbackFrom?: number | string | null;
  fallbackAttempt?: number;
  authoritativePromptNumber?: number | string | null;
  retryRecovery?: {
    attempt?: boolean;
    attemptNumber?: number;
    originalPromptNumber?: number | string | null;
    state?: string;
    evidenceKind?: string | null;
    commit?: string | null;
    stashRef?: string | null;
    stashSha?: string | null;
    stashFiles?: string[];
    matchedBy?: string | null;
  } | null;
  retryLineage?: {
    kind?: string;
    parentQueueRowId?: number | string | null;
    originalPromptNumber?: number | string | null;
    attemptNumber?: number;
    state?: string;
  } | null;
  retrySuperseded?: {
    retryQueueRowId?: number | string | null;
    retryPromptNumber?: number | string | null;
    attemptNumber?: number;
    kind?: string;
    originalStatus?: string;
    originalPromptNumber?: number | string | null;
  } | null;
  reviewVerdict?: string | null;
  reviewText?: string | null;
  reviewAck?: boolean;
  reviewSkipped?: boolean;
  requiresReviewAck?: boolean;
  reviewReconcileOriginal?: string | null;
  /**
   * Server-authoritative Errors disposition (src/pipeline-error-authority.js).
   * A row retried — manually or by Orbit's own automatic retry cycle —
   * resolves here with `replacedByQueueId` set; the Errors filter below must
   * defer to this rather than re-deriving "actionable" from `status` alone,
   * which can still read stale FAILED for a row that has already been retried.
   */
  pipelineOutcome?: {
    kind?: string;
    actionAvailable?: boolean;
    replacedByQueueId?: number | string | null;
    replacedByPromptNumber?: number | string | null;
    [key: string]: unknown;
  } | null;
  metadata?: unknown;
}

export type ApolloReviewDecisionState = 'unresolved' | 'accepted' | 'rejected';

export interface ApolloReviewDecision {
  findingId: string;
  state: ApolloReviewDecisionState;
  rejectionReason?: string | null;
  override?: boolean;
}

export interface ApolloReviewPatch {
  anchor: string;
  replacement: string;
}

export interface QueueAllSnapshot {
  entries: QueueEntry[];
  dataVersion: number;
  updatedAt: string | null;
}

export type PushNotificationCategory = 'prompt_completed' | 'diary_update' | 'queue_update';

export interface PushPreferences {
  prompt_completed: boolean;
  diary_update: boolean;
  queue_update: boolean;
}

export interface PushSubscriptionPayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  categories: PushPreferences;
}

export interface PushServerSubscription {
  id: string;
  preferences: PushPreferences;
  createdAt?: string;
  updatedAt?: string;
  lastSuccessAt?: string | null;
  lastErrorCode?: string | null;
  failureCount?: number;
}

export interface PushSubscriptionResponse {
  subscription: PushServerSubscription | null;
}

export type ApolloPersonality = 'collaborative' | 'professional' | 'casual' | 'pirate';

export interface OrbitSettings {
  apolloPersonality?: ApolloPersonality;
}

export interface CompletionEntry {
  number: number | string;
  title: string;
  status: string;
  date: string;
  commit?: string;
  commitDisplay?: PromptCommitDisplay | null;
  files?: string[];
  changedFiles?: string[];
  notes?: string;
  reportIntegrity?: CompletionReportIntegrity | null;
  agentReport?: {
    status?: string | null;
    summary?: string | null;
    notes?: string | null;
    source?: 'result-file' | 'database' | string;
  } | null;
  summarySource?: 'agent' | 'git-derived' | 'none';
  verdictEvidenceSource?: string | null;
  verdictReason?: string | null;
  logExcerpt?: string | null;
  model?: string;
  qaResult?: {
    state?: string;
    failCount?: number;
    [key: string]: unknown;
  } | string | null;
  qaEnabledDate?: string | null;
  checks?: {
    semantic_diff?: CompletionCheck | null;
    presence_check?: CompletionCheck | null;
    totalFindings?: number;
    highFindings?: number;
    mediumFindings?: number;
    worstSeverity?: string | null;
    clean?: boolean;
  } | null;
  terminalReason?: {
    state?: string;
    headline?: string;
    evidence?: Record<string, unknown>;
    provisional?: boolean;
    [key: string]: unknown;
  } | null;
  reviewVerdict?: string | null;
  reviewText?: string | null;
  reviewAck?: boolean;
  reviewSkipped?: boolean;
  requiresReviewAck?: boolean;
  reviewReconcileOriginal?: string | null;
  hasAgentLog?: boolean;
  queueRowId?: string | number | null;
}

export interface CompletionLogResponse {
  found: boolean;
  code?: string;
  message?: string;
  error?: string;
  content?: string;
  truncated?: boolean;
  omittedBytes?: number;
  queueRowId?: string | number | null;
}

export interface NodeInfo {
  nodeName?: string;
}

export interface CompletionCheck {
  source?: string;
  status?: string;
  outcome?: string;
  findingCount?: number;
  severity?: string | null;
  summary?: string;
  createdAt?: string | null;
}

export interface ProjectDocFile {
  path: string;
  content: string;
  language?: string;
}

export interface ContextFileEntry {
  name: string;
  filename: string;
  title: string;
  sizeBytes: number;
  lastModified: string;
  source?: string;
}

export interface GitStatus {
  isRepo?: boolean;
  branch?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
  staged?: string[];
  modified?: string[];
  untracked?: string[];
  conflictStatus?: string;
}

export interface GitCommit {
  hash?: string;
  shortHash?: string;
  message?: string;
  subject?: string;
  author?: string;
  date?: string;
}

export interface DeployHealth {
  provider?: string | null;
  status?: string;
  checkedAt?: string;
  message?: string;
  code?: string;
  url?: string;
  service?: string;
  [key: string]: unknown;
}

export interface MobileBuild {
  id?: string | number;
  project?: string;
  target?: string;
  status?: string;
  started_at?: string;
  ended_at?: string | null;
  timestamp?: string;
  created_at?: string;
  duration_ms?: number;
  exit_code?: number | null;
  artifact_path?: string;
  artifactExists?: boolean;
  result?: string;
  [key: string]: unknown;
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'model' | 'system';
  content: string;
}

export interface Conversation {
  id: string;
  project: string;
  model?: string;
  provider?: string;
  title?: string;
  preview?: string;
  created: string;
  updated?: string;
  updatedAt?: number;
  timestamp?: string;
  messageCount?: number;
  starred: boolean;
  folder: string | null;
  messages: ChatMessage[];
}

export interface ApolloFolder {
  id: string;
  name: string;
  color: string;
}

export interface GeneratedImage {
  id: string;
  url: string;
  prompt: string;
  provider: string;
  model: string;
  timestamp: string;
}

export interface GenerateImageResponse {
  results: GeneratedImage[];
  error?: string;
}

export interface LibraryItem {
  id: string;
  type: 'image' | 'video' | 'icon';
  url: string;
  thumbnail_url: string;
  prompt: string;
  provider: string;
  model: string;
  timestamp: string;
  project: string;
}

export interface GeneratedIcon {
  name: string;
  id: string;
  url: string;
}

export interface GenerateIconsResponse {
  results: GeneratedIcon[];
  errors: { name: string; error: string }[];
}

export interface TranscribeAvailableResponse {
  available: boolean;
}

export interface TranscribeResponse {
  transcript: string;
}

export interface ApolloTtsEnvelope {
  ok?: boolean;
  status?: string;
  error?: string;
  data?: {
    audioStreamUrl?: string;
    sessionId?: string;
  };
}

export interface VideoEvent {
  type: 'started' | 'polling' | 'done' | 'error';
  status?: string;
  elapsed?: number;
  elapsedLabel?: string;
  videoUrl?: string;
  message?: string;
  insufficientCredits?: boolean;
}

export interface QARun {
  id: string;
  project: string;
  timestamp: string;
  status: string;
  results?: QAResult[];
}

export interface QAResult {
  script: string;
  passed: boolean;
  output?: string;
  error?: string;
}

function mapServerProject(item: Record<string, unknown>): Project {
  const normalizeProjectStatus = (value: unknown): string => {
    const normalized = String(value ?? 'active').trim().toLowerCase();
    if (normalized === 'paused') return 'paused';
    if (normalized === 'shipped') return 'shipped';
    return 'active';
  };

  return {
    slug: String(item.slug ?? item.name ?? ''),
    name: String(item.display_name ?? item.name ?? item.slug ?? ''),
    color: item.color as string | undefined,
    status: normalizeProjectStatus(item.status ?? item.project_status ?? 'active'),
    group: item.group == null || item.group === '' ? undefined : String(item.group),
    path: item.path as string | undefined,
    diaryPath: typeof (item.diaryPath ?? (item._projectSettings as Record<string, unknown> | undefined)?.diaryPath) === 'string'
      ? String(item.diaryPath ?? (item._projectSettings as Record<string, unknown> | undefined)?.diaryPath)
      : undefined,
    mobileBuilds: (item.mobileBuilds ?? null) as MobileBuildsCapability | null,
    _projectSettings: item._projectSettings as Record<string, unknown> | undefined,
  };
}

function mapServerCompletion(item: Record<string, unknown>): CompletionEntry {
  const changedFiles = [item.changedFiles, item.filesChanged, item.changed_files, item.files]
    .find((value) => Array.isArray(value)) as unknown[] | undefined;
  return {
    number: String(item.number ?? '').trim(),
    title: String(item.description ?? item.title ?? ''),
    status: String(item.status ?? ''),
    date: String(item.date ?? item.timestamp ?? ''),
    commit: item.commit as string | undefined,
    commitDisplay: (item.commitDisplay ?? item.commit_display ?? null) as PromptCommitDisplay | null,
    files: Array.isArray(item.files) ? item.files.map(String).filter(Boolean) : undefined,
    changedFiles: changedFiles ? changedFiles.map(String).filter(Boolean) : undefined,
    notes: item.notes as string | undefined,
    reportIntegrity: (item.reportIntegrity ?? item.report_integrity ?? null) as CompletionReportIntegrity | null,
    agentReport: (item.agentReport ?? item.agent_report ?? null) as CompletionEntry['agentReport'],
    summarySource: (item.summarySource ?? item.summary_source ?? 'none') as CompletionEntry['summarySource'],
    verdictEvidenceSource: (item.verdictEvidenceSource ?? item.verdict_evidence_source ?? null) as string | null,
    verdictReason: (item.verdictReason ?? item.verdict_reason ?? null) as string | null,
    logExcerpt: (item.logExcerpt ?? item.log_excerpt ?? null) as string | null,
    model: item.model as string | undefined,
    qaResult: (item.qa_result ?? item.qaResult ?? null) as CompletionEntry['qaResult'],
    qaEnabledDate: (item.qa_enabled_date ?? item.qaEnabledDate ?? null) as string | null,
    checks: (item.checks ?? null) as CompletionEntry['checks'],
    terminalReason: (item.terminalReason ?? null) as CompletionEntry['terminalReason'],
    reviewVerdict: (item.reviewVerdict ?? item.review_verdict ?? null) as string | null,
    reviewText: (item.reviewText ?? item.review_text ?? null) as string | null,
    reviewAck: isReviewFlagSet(item.reviewAck ?? item.review_ack),
    reviewSkipped: isReviewFlagSet(item.reviewSkipped ?? item.review_skipped),
    requiresReviewAck: isReviewFlagSet(item.requiresReviewAck ?? item.requires_review_ack),
    reviewReconcileOriginal: (item.reviewReconcileOriginal ?? item.review_reconcile_original ?? null) as string | null,
    hasAgentLog: item.hasAgentLog === true,
    queueRowId: (item.queueRowId ?? item.queue_row_id ?? null) as string | number | null,
  };
}

function isReviewFlagSet(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function mapServerQARun(item: Record<string, unknown>): QARun {
  const results = Array.isArray(item.results) ? item.results : [];
  return {
    id: String(item.id ?? ''),
    project: String(item.project ?? ''),
    timestamp: String(item.started_at ?? item.timestamp ?? ''),
    status: (item.fail_count as number) > 0 ? 'failed' : 'passed',
    results: results.map((r: Record<string, unknown>) => ({
      script: String(r.script_name ?? r.script ?? ''),
      passed: r.result === 'pass' || r.passed === true,
      output: r.output as string | undefined,
      error: (r.stderr ?? r.error) as string | undefined,
    })),
  };
}

export interface ShippingHealth {
  health: {
    terminalRows: number;
    notCleanRows: number;
    notCleanRate: number;
    recantRate: number;
    divergingRows: number;
    slotAccounting: {
      active: boolean;
      liveCount: number;
      statusCount: number;
      consecutivePolls: number;
    };
  };
  divergences: Array<{ queueRowId: number; promptNumber: string | number | null; diverging: boolean; sources: Record<string, unknown> }>;
}

function mapServerConversation(item: Record<string, unknown>, fallbackProject = ''): Conversation {
  const rawFolder = item.folder ?? item.folder_id;
  const rawUpdatedAt = Number(item.updated_at ?? item.updatedAt ?? NaN);
  const rawCreatedAt = Number(item.created_at ?? NaN);
  return {
    id: String(item.id ?? ''),
    project: String(item.project ?? item.project_slug ?? fallbackProject),
    title: String(item.title ?? item.preview ?? 'Conversation'),
    preview: item.preview as string | undefined,
    model: item.model as string | undefined,
    provider: item.provider as string | undefined,
    created: String(item.created ?? item.timestamp ?? item.created_at ?? item.updated ?? ''),
    updated: (item.updated as string | undefined) ?? (Number.isFinite(rawUpdatedAt) ? String(rawUpdatedAt) : undefined),
    updatedAt: Number.isFinite(rawUpdatedAt) ? rawUpdatedAt : (Number.isFinite(rawCreatedAt) ? rawCreatedAt : undefined),
    timestamp: item.timestamp as string | undefined,
    messageCount: Number(item.messageCount ?? item.message_count ?? 0),
    starred: item.starred === true || item.starred === 1 || item.starred === 'true',
    folder: rawFolder == null || rawFolder === '' ? null : String(rawFolder),
    messages: Array.isArray(item.messages) ? item.messages as ChatMessage[] : [],
  };
}

function mapApolloFolder(item: Record<string, unknown>): ApolloFolder {
  return {
    id: String(item.id ?? ''),
    name: String(item.name ?? 'Folder'),
    color: String(item.color ?? '#00897B'),
  };
}

function audioExtensionFromMime(mimeType: string): string {
  const clean = mimeType.toLowerCase();
  if (clean.includes('mp4')) return 'mp4';
  if (clean.includes('webm')) return 'webm';
  if (clean.includes('ogg')) return 'ogg';
  if (clean.includes('wav')) return 'wav';
  if (clean.includes('mpeg') || clean.includes('mp3')) return 'mp3';
  return 'audio';
}

export function isRetryableQueueEntry(entry: Pick<QueueEntry, 'status'> & { needsInput?: boolean }): boolean {
  const status = String(entry?.status || '').trim().toLowerCase();
  return status === 'stalled'
    || status === 'failed'
    || status === 'partial'
    || (status === 'needs_input' && entry?.needsInput === false);
}

export interface MobileAgentSessionSummary {
  sessionId: string;
  projectId: string;
  projectName: string;
  title?: string | null;
  workspacePath?: string | null;
  agentLabel: string;
  nodeLabel?: string;
  channelMode: 'pty' | 'structured';
  conversationAvailable: boolean;
  startedAt: string;
  alive: boolean;
  viewers: number;
  leaseHolder: 'desktop' | 'mobile' | null;
}

export interface MobileAgentSessionsResponse {
  sessions: MobileAgentSessionSummary[];
  mobileViewer: 'BLOCKED' | 'REMOTE_VIEWER_PROVED';
  mobileLaunch: 'BLOCKED' | 'REMOTE_LAUNCH_PROVED';
  phase: 'REMOTE_LAUNCH';
  canLaunch: boolean;
  rawTerminalAvailable: false;
}

export interface MobileAgentChoice {
  runnerId: string;
  label: string;
  vendor: string;
  launchable: boolean;
  needs: string[];
  structured: boolean;
}

export interface MobileAgentModel {
  id: string;
  displayName: string;
}

export interface MobileAgentSetup {
  lastUsed?: { workspace?: string | null };
  // Full Access and vendor-policy lines the sheet shows before "Agree and start". (#8063)
  access?: { disclosures?: string[] };
}

export interface PhoneApprovalKey {
  enrollmentId: string;
  label: string;
  origin: string;
  status: 'awaiting-desktop' | 'active';
  fingerprint: string;
  createdAt: string;
  expiresAt: string | null;
  activatedAt: string | null;
}

export interface PhoneApprovalKeys { ok: boolean; origins: string[]; keys: PhoneApprovalKey[] }

export interface PhoneCredentialDescriptor { type: 'public-key'; id: string }

export interface PhoneEnrollmentBegin {
  ok: boolean;
  enrollmentId: string;
  expiresAt: string;
  publicKey: {
    rp: { id: string; name: string };
    user: { id: string; name: string; displayName: string };
    challenge: string;
    pubKeyCredParams: { type: 'public-key'; alg: number }[];
    authenticatorSelection: AuthenticatorSelectionCriteria;
    attestation: AttestationConveyancePreference;
    timeout: number;
    excludeCredentials: PhoneCredentialDescriptor[];
  };
}

export interface PhoneEnrollmentCredential {
  credentialId: string;
  publicKey: string;
  publicKeyAlgorithm: number;
  authenticatorData: string;
  clientDataJSON: string;
}

export interface PhoneEnrollmentFinish { ok: boolean; enrollmentId: string; pairingCode: string; expiresAt: string }

export interface PhoneApprovalTarget { project: string; rowId: number }

export interface PhoneApprovalRow {
  id: number;
  number: string | null;
  title: string;
  content: string;
  complexity: string | null;
  status: string;
  effect: 'approve-and-run' | 'preapprove';
  dependencies: string | null;
  reviewVerdict: string | null;
  stagedOperation: { type: string; path: string } | null;
  coordinatorSubtasks: number | null;
  security: boolean;
  hash: string;
}

export interface PhoneApprovalChallenge {
  ok: boolean;
  challengeId: string;
  challenge: string;
  expiresAt: string;
  subjectHash: string;
  batches: { project: string; projectName: string; rows: PhoneApprovalRow[] }[];
}

export interface PhoneSessionChallenge {
  ok: boolean;
  challengeId: string;
  expiresAt: string;
  publicKey: {
    challenge: string;
    rpId: string;
    userVerification: UserVerificationRequirement;
    timeout: number;
    allowCredentials: PhoneCredentialDescriptor[];
  };
}

export interface PhoneApprovalAssertion {
  credentialId: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

export interface PhoneApprovalResult { ok: boolean; approved: { project: string; rowIds: number[] }[] }

export interface DispatchApprovedResult {
  ok: boolean;
  approved?: boolean;
  preApproved?: boolean;
  launched?: boolean;
  preparing?: boolean;
  settled?: boolean;
  launchMessage?: string;
  error?: string;
}

export const api = {
  getMobileAgentSessions: (): Promise<MobileAgentSessionsResponse> =>
    request<MobileAgentSessionsResponse>('/api/mobile/agent-sessions'),

  getMobileAgentSessionChrome: (sessionId: string): Promise<Record<string, unknown>> =>
    request<Record<string, unknown>>(`/api/mobile/agent-sessions/${encodeURIComponent(sessionId)}/chrome`),

  getMobileAgentChoices: (): Promise<{ agents: MobileAgentChoice[] }> =>
    request<{ agents: MobileAgentChoice[] }>('/api/mobile/agent-sessions/agents'),

  getMobileAgentSetup: (): Promise<MobileAgentSetup> =>
    request<MobileAgentSetup>('/api/mobile/agent-sessions/setup'),

  getMobileAgentModels: (agentId: string): Promise<{ models: MobileAgentModel[]; reason?: string }> =>
    request<{ models: MobileAgentModel[]; reason?: string }>(`/api/mobile/agent-sessions/runner-models?agentId=${encodeURIComponent(agentId)}`),

  launchMobileAgentSession: (body: Record<string, unknown>): Promise<MobileAgentLaunchOperation> =>
    request<MobileAgentLaunchOperation>('/api/mobile/agent-sessions', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getMobileAgentSessionLaunch: (operationId: string): Promise<MobileAgentLaunchOperation> =>
    request<MobileAgentLaunchOperation>(`/api/mobile/agent-sessions/launches/${encodeURIComponent(operationId)}`),

  handoffMobileAgentSession: (sessionId: string, body: Record<string, unknown> = {}): Promise<{ ok?: boolean; newSessionId?: string; error?: string; reason?: string }> =>
    request<{ ok?: boolean; newSessionId?: string; error?: string; reason?: string }>(`/api/mobile/agent-sessions/${encodeURIComponent(sessionId)}/handoff`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  dismissMobileAgentSessionHandoff: (sessionId: string): Promise<{ ok?: boolean }> =>
    request<{ ok?: boolean }>(`/api/mobile/agent-sessions/${encodeURIComponent(sessionId)}/handoff/dismiss`, { method: 'POST' }),

  getPushPublicKey: async (): Promise<string> => {
    const data = await request<{ publicKey?: string; public_key?: string; vapidPublicKey?: string }>('/api/mobile/push/public-key');
    const publicKey = data.publicKey ?? data.public_key ?? data.vapidPublicKey;
    if (!publicKey) throw new Error('Push notification public key is unavailable');
    return publicKey;
  },

  subscribePush: (subscription: PushSubscriptionPayload): Promise<PushSubscriptionResponse> =>
    request<PushSubscriptionResponse>('/api/mobile/push/subscriptions', {
      method: 'POST',
      body: JSON.stringify(subscription),
    }),

  getPushStatus: (subscriptionId: string): Promise<PushSubscriptionResponse> =>
    request<PushSubscriptionResponse>(`/api/mobile/push/status?subscriptionId=${encodeURIComponent(subscriptionId)}`),

  updatePushPreferences: (subscriptionId: string, categories: PushPreferences): Promise<PushSubscriptionResponse> =>
    request<PushSubscriptionResponse>(`/api/mobile/push/subscriptions/${encodeURIComponent(subscriptionId)}/preferences`, {
      method: 'PATCH',
      body: JSON.stringify({ categories }),
    }),

  removePushSubscription: (subscriptionId: string): Promise<void> =>
    request<void>(`/api/mobile/push/subscriptions/${encodeURIComponent(subscriptionId)}`, { method: 'DELETE' }),

  sendPushTest: (subscriptionId: string, category: PushNotificationCategory): Promise<void> =>
    request<void>('/api/mobile/push/test', {
      method: 'POST',
      body: JSON.stringify({ subscriptionId, category }),
    }),

  getProjects: async (): Promise<Project[]> => {
    const data = await request<{ projects?: Record<string, unknown>[] } | Record<string, unknown>[]>('/projects');
    const arr = Array.isArray(data) ? data : ((data as { projects?: Record<string, unknown>[] }).projects ?? []);
    return arr.map(mapServerProject);
  },

  getQueueAllSnapshot: async (options: { fresh?: boolean } = {}): Promise<QueueAllSnapshot> => {
    const fresh = options.fresh ? `&refresh=${encodeURIComponent(String(Date.now()))}` : '';
    const raw = await request<Record<string, unknown>>(`/queue/all?days=1${fresh}`, {
      cache: options.fresh ? 'no-store' : 'default',
    });
    const data = Array.isArray(raw) ? raw : (Array.isArray((raw as any)?.items) ? (raw as any).items : []);
    const dataVersion = Number((raw as { dataVersion?: unknown })?.dataVersion);
    return {
      entries: (data as Record<string, unknown>[]).map(mapServerEntry),
      dataVersion: Number.isSafeInteger(dataVersion) && dataVersion >= 0 ? dataVersion : 0,
      updatedAt: typeof (raw as { updatedAt?: unknown })?.updatedAt === 'string'
        ? (raw as { updatedAt: string }).updatedAt
        : null,
    };
  },

  getQueueAll: async (): Promise<QueueEntry[]> => {
    const snapshot = await api.getQueueAllSnapshot();
    return snapshot.entries;
  },

  getQueue: async (project: string): Promise<QueueEntry[]> => {
    const data = await request<Record<string, unknown>[]>(`/queue/${encodeURIComponent(project)}`);
    return (Array.isArray(data) ? data : []).map(mapServerEntry);
  },

  // Keep the hot /queue/all feed compact. The full prompt is intentionally
  // fetched only when an operator expands this exact queue row.
  getQueueEntryContent: async (project: string, entry: Pick<QueueEntry, 'id' | 'queueRowId'>): Promise<string> => {
    const rowId = String(entry.queueRowId ?? entry.id);
    const data = await request<{ id?: string | number; content?: unknown }>(
      `/queue/${encodeURIComponent(project)}/${encodeURIComponent(rowId)}/content`,
      { cache: 'no-store' },
    );
    if (String(data?.id ?? '') !== rowId) {
      throw new Error('Prompt detail response did not match the requested queue row.');
    }
    return typeof data.content === 'string' ? data.content : String(data.content ?? '');
  },

  getQueuePause: () =>
    request<{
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
    }>('/api/queue/pause'),

  setQueuePaused: (paused: boolean, project?: string) =>
    request<{ success: boolean; paused: boolean }>('/api/queue/pause', {
      method: 'POST',
      body: JSON.stringify({ paused, ...(project ? { project } : {}) }),
    }),

  cancelPrompt: (id: string) =>
    request<void>(`/queue/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Live CLI output only streams to the phone while this lease is held.
  // `catchUp` returns the recent ANSI-free output tail for a freshly opened window.
  watchSessionOutput: (project: string, sessionId: string, catchUp: boolean) =>
    request<{ ok: boolean; expiresAt: number; tail?: string }>(
      `/agent/sessions/${encodeURIComponent(project)}/${encodeURIComponent(sessionId)}/mobile-watch${catchUp ? '?tail=1' : ''}`,
      { method: 'POST' },
    ),

  unwatchSessionOutput: (project: string, sessionId: string) =>
    request<{ ok: boolean }>(
      `/agent/sessions/${encodeURIComponent(project)}/${encodeURIComponent(sessionId)}/mobile-watch`,
      { method: 'DELETE' },
    ),

  // #8055 — phone passkey approval. These calls carry WebAuthn ceremonies only;
  // the server grants nothing without a user-verified passkey signature.
  phoneApprovalKeys: () => request<PhoneApprovalKeys>('/api/phone-approval/keys'),

  beginPhoneEnrollment: (label: string) =>
    request<PhoneEnrollmentBegin>('/api/phone-approval/enrollments', { method: 'POST', body: JSON.stringify({ label }) }),

  finishPhoneEnrollment: (enrollmentId: string, credential: PhoneEnrollmentCredential) =>
    request<PhoneEnrollmentFinish>(`/api/phone-approval/enrollments/${encodeURIComponent(enrollmentId)}/credential`, {
      method: 'POST',
      body: JSON.stringify(credential),
    }),

  removePhoneApprovalKey: (enrollmentId: string) =>
    request<{ ok: boolean }>(`/api/phone-approval/keys/${encodeURIComponent(enrollmentId)}`, { method: 'DELETE' }),

  requestPhoneApprovalChallenge: (targets: PhoneApprovalTarget[]) =>
    request<PhoneApprovalChallenge>('/api/phone-approval/challenges', { method: 'POST', body: JSON.stringify({ targets }) }),

  approvePhoneChallenge: (challengeId: string, approval: { sessionId: string; signature: string }) =>
    request<PhoneApprovalResult>(`/api/phone-approval/challenges/${encodeURIComponent(challengeId)}/approve`, {
      method: 'POST',
      body: JSON.stringify(approval),
    }),

  beginPhoneSession: (sessionPublicKey: string, duration: string) =>
    request<PhoneSessionChallenge>('/api/phone-approval/sessions', { method: 'POST', body: JSON.stringify({ sessionPublicKey, duration }) }),

  openPhoneSession: (challengeId: string, assertion: PhoneApprovalAssertion) =>
    request<{ ok: boolean; sessionId: string; expiresAt: string; untilLocked?: boolean }>(`/api/phone-approval/sessions/${encodeURIComponent(challengeId)}`, {
      method: 'POST',
      body: JSON.stringify(assertion),
    }),

  endPhoneSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/phone-approval/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),

  // Consumes the committed approval; it cannot approve anything by itself.
  dispatchApprovedEntry: (project: string, rowId: number) =>
    request<DispatchApprovedResult>(`/queue/${encodeURIComponent(project)}/${encodeURIComponent(String(rowId))}/dispatch-approved`, {
      method: 'POST',
    }),

  unqueueEntry: (project: string, entry: { id: string; queueRowId?: string | number }) =>
    request<{ ok: boolean; status?: string }>(`/queue/${encodeURIComponent(project)}/${encodeURIComponent(String(entry.queueRowId ?? entry.id))}/unqueue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-orbit-surface': 'mobile', 'x-orbit-actor': 'operator' },
      body: JSON.stringify({}),
    }),

  cancelEntry: (project: string, entry: { id: string; queueRowId?: string | number }) =>
    request<void>(`/queue/${encodeURIComponent(project)}/${encodeURIComponent(String(entry.queueRowId ?? entry.id))}/cancel`, {
      method: 'POST',
    }),

  editPromptContent: async (
    project: string,
    entry: Pick<QueueEntry, 'id' | 'queueRowId'>,
    content: string,
    baseContent: string,
  ) => {
    const bytes = new TextEncoder().encode(baseContent);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const expectedContentHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const rowId = String(entry.queueRowId ?? entry.id);
    return request<void>(`/queue/${encodeURIComponent(project)}/${encodeURIComponent(rowId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ content, expected_content_hash: expectedContentHash }),
    });
  },

  setComplexity: (id: string | number, complexity: string) =>
    request<{ ok: boolean; metadata?: Record<string, unknown> }>(`/api/prompts/${encodeURIComponent(String(id))}/metadata`, {
      method: 'PATCH',
      body: JSON.stringify({ metadata: { complexity } }),
    }),

  saveApolloReviewDecisions: (
    id: string | number,
    decisions: ApolloReviewDecision[],
    stagedPatches: ApolloReviewPatch[],
  ) => request<{ ok: boolean; applied: boolean; entry: Record<string, unknown> }>(
    `/api/prompts/${encodeURIComponent(String(id))}/apollo-review-decisions`,
    {
      method: 'POST',
      body: JSON.stringify({ decisions, stagedPatches }),
    },
  ),

  saveApolloReviewDecision: (id: string | number, decision: ApolloReviewDecision) =>
    request<{ ok: boolean; applied: boolean; entry: Record<string, unknown> }>(
      `/api/prompts/${encodeURIComponent(String(id))}/apollo-review-decisions`,
      { method: 'POST', body: JSON.stringify({ decision }) },
    ),

  applyApolloReviewPatches: (id: string | number, stagedPatches: ApolloReviewPatch[]) =>
    request<{ ok: boolean; applied: boolean; entry: Record<string, unknown> }>(
      `/api/prompts/${encodeURIComponent(String(id))}/apollo-review-decisions`,
      { method: 'POST', body: JSON.stringify({ stagedPatches }) },
    ),

  getRetryModelPicker: () =>
    request<{ providers: Array<{ provider: string; models: string[] }> }>('/api/models/retry-picker'),

  retryEntry: (id: string, model?: string | null) =>
    request<{
      ok: boolean;
      queueRowId: number;
      successorQueueRowId?: number;
      retryOfQueueRowId: number;
      resultingState: string;
      fenceState?: string;
      nextAction?: string;
      attemptIdentity?: string;
      idempotent?: boolean;
      // #7571 — the retry response names the model the successor will run: a
      // `model:` line in the prompt content is the author's instruction, and
      // otherwise the current tier decides at launch.
      successorModel?: string | null;
      successorModelSource?: 'content-tag' | 'tier' | 'operator';
      successorModelMessage?: string;
    }>(`/queue/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      ...(typeof model === 'string' && model.trim() ? { body: JSON.stringify({ model: model.trim() }) } : {}),
    }),

  approveTriageSalvage: (id: string | number) =>
    request<{ ok: boolean; status: string; commit: string; files?: string[] }>(
      `/api/queue/${encodeURIComponent(String(id))}/approve-triage-salvage`,
      {
        method: 'POST',
        body: JSON.stringify({ confirm: true }),
      },
    ),

  requestDeepReview: (id: string | number) =>
    request<{ ok: boolean; queueRowId: number; promptNumber?: number | null }>(
      `/api/queue/${encodeURIComponent(String(id))}/request-deep-review`,
      {
        method: 'POST',
        body: JSON.stringify({ confirm: true }),
      },
    ),

  queuePrompt: (project: string, content: string) =>
    request<{ id?: number; assignedNumber?: number; content?: string }>(
      `/prompt/${encodeURIComponent(project)}`,
      {
        method: 'POST',
        body: JSON.stringify({ content }),
      },
    ),

  getCompletions: async (project: string): Promise<CompletionEntry[]> => {
    const data = await request<{ entries?: Record<string, unknown>[] } | Record<string, unknown>[]>(`/completions/${encodeURIComponent(project)}`);
    const arr = Array.isArray(data) ? data : ((data as { entries?: Record<string, unknown>[] }).entries ?? []);
    return arr.map(mapServerCompletion);
  },

  getCompletionLog: (
    project: string,
    number: string | number,
    queueRowId?: string | number | null,
    raw = false,
  ): Promise<CompletionLogResponse> => {
    const params = new URLSearchParams();
    if (queueRowId != null && String(queueRowId).trim()) params.set('queueRowId', String(queueRowId));
    const query = params.toString();
    const endpoint = raw ? 'raw-log' : 'log';
    return request<CompletionLogResponse>(
      `/api/completions/${encodeURIComponent(project)}/${encodeURIComponent(String(number))}/${endpoint}${query ? `?${query}` : ''}`,
    );
  },

  getNodeInfo: (): Promise<NodeInfo> => request<NodeInfo>('/api/node/info'),
  switchMachine: (destination: string): Promise<{ ticket: string; nonce: string; source: string; origin: string }> =>
    request('/api/mobile/account/switch', { method: 'POST', body: JSON.stringify({ destination }) }),
  getMobileNodes: (): Promise<{ nodes: MobileNode[]; relayConnected: boolean; discoveryError?: string | null }> => request('/api/mobile/nodes'),

  getProjectDocFile: async (project: string, path: string): Promise<ProjectDocFile | null> => {
    const data = await requestOptional<{ content?: string; language?: string; tooBig?: boolean; binary?: boolean }>(
      `/files/${encodeURIComponent(project)}/content?path=${encodeURIComponent(path)}`,
    );
    if (!data || typeof data.content !== 'string' || data.tooBig || data.binary) return null;
    return { path, content: data.content, language: data.language };
  },

  getGitStatus: (project: string): Promise<GitStatus> =>
    request<GitStatus>(`/git/${encodeURIComponent(project)}/status`),

  getGitLog: async (project: string, limit = 8, offset = 0): Promise<GitCommit[]> => {
    const data = await request<{ commits?: GitCommit[] } | GitCommit[]>(
      `/git/${encodeURIComponent(project)}/log?limit=${encodeURIComponent(String(limit))}&offset=${encodeURIComponent(String(offset))}`,
    );
    return Array.isArray(data) ? data : (Array.isArray(data.commits) ? data.commits : []);
  },

  getDeployHealth: (project: string): Promise<DeployHealth> =>
    request<DeployHealth>(`/deploy/health/${encodeURIComponent(project)}`),

  getMobileBuilds: async (project: string): Promise<MobileBuild[]> => {
    const data = await request<MobileBuild[] | { builds?: MobileBuild[] }>(`/api/projects/${encodeURIComponent(project)}/mobile-builds`);
    return Array.isArray(data) ? data : (Array.isArray(data.builds) ? data.builds : []);
  },

  cancelDispatchBuild: (buildId: string): Promise<void> =>
    request<void>(`/release/build/${encodeURIComponent(buildId)}/cancel`, { method: 'POST' }),

  cancelRemoteDispatchBuild: (nodeId: string, buildId: string): Promise<void> =>
    request<void>(`/release/remote-build/${encodeURIComponent(nodeId)}/${encodeURIComponent(buildId)}/cancel`, { method: 'POST' }),

  mobileBuildStreamUrl: (project: string, buildId: string): string => {
    const token = getToken();
    const params = token ? `?token=${encodeURIComponent(token)}` : '';
    return `${BASE_URL}/api/projects/${encodeURIComponent(project)}/mobile-build/${encodeURIComponent(buildId)}/stream${params}`;
  },

  getShippingHealth: (): Promise<ShippingHealth> => request<ShippingHealth>('/api/queue/shipping-health'),

  getMobileBuildsUnified: async (project: string): Promise<MobileBuildsUnifiedResponse> => {
    const data = await request<MobileBuildsUnifiedResponse>(mobileBuildsUnifiedHistoryUrl(project));
    return {
      ...data,
      builds: Array.isArray(data.builds)
        ? data.builds.filter((build) => (
            typeof build?._pbKey === 'string'
            && (build.engine === 'legacy' || build.engine === 'dispatch')
          ))
        : [],
    };
  },

  getDispatchBuild: async (buildId: string): Promise<DispatchBuild> => {
    const data = await request<{ ok: boolean; build: DispatchBuild }>(`/release/build/${encodeURIComponent(buildId)}`);
    return data.build;
  },

  getDispatchBuildLog: (buildId: string, lines = 120): Promise<string> => {
    const boundedLines = Math.max(1, Math.min(1000, Math.trunc(lines) || 120));
    return requestText(`/release/build/${encodeURIComponent(buildId)}/log?lines=${encodeURIComponent(String(boundedLines))}`);
  },

  startDispatchBuild: async (
    project: string,
    target: string,
    uploadIntent: DispatchUploadIntent,
  ): Promise<DispatchBuildStartResponse> => {
    const data = await request<Record<string, unknown>>(`/release/build/${encodeURIComponent(project)}`, {
      method: 'POST',
      body: JSON.stringify({ target, uploadIntent }),
    });
    return {
      buildId: String(data.buildId ?? ''),
      logPath: data.logPath as string | undefined,
      status: data.status as string | undefined,
      statusMessage: data.statusMessage as string | null | undefined,
      snapshotDigest: data.snapshotDigest as string | null | undefined,
    };
  },

  getDispatchMobileMacs: async (project: string): Promise<DispatchMobileMac[]> => {
    const data = await request<{ ok: boolean; macs?: DispatchMobileMac[] }>(`/release/mobile-macs/${encodeURIComponent(project)}`);
    return Array.isArray(data.macs) ? data.macs : [];
  },

  getDispatchMobileCapability: async (nodeId: string, project: string): Promise<DispatchMobileCapability> => {
    const data = await request<{ ok: boolean; capability: DispatchMobileCapability }>(
      `/release/mobile-capability/${encodeURIComponent(nodeId)}/${encodeURIComponent(project)}`,
    );
    return data.capability;
  },

  startDispatchMobileBuild: async (
    nodeId: string,
    project: string,
    action: DispatchMobileBuildAction,
    numbers: { version?: string; buildNumber?: string } = {},
  ): Promise<DispatchBuildStartResponse> => {
    const data = await request<Record<string, unknown>>(
      `/release/mobile-build/${encodeURIComponent(nodeId)}/${encodeURIComponent(project)}`,
      { method: 'POST', body: JSON.stringify({ action, ...numbers }) },
    );
    return {
      buildId: String(data.buildId ?? ''),
      targetNodeId: String(data.targetNodeId ?? nodeId),
      action: data.action as DispatchMobileBuildAction | undefined,
      reused: data.reused === true,
      snapshotDigest: data.snapshotDigest as string | null | undefined,
      status: data.status as string | undefined,
      statusMessage: data.statusMessage as string | null | undefined,
    };
  },

  getStatus: (project: string) =>
    request<Record<string, unknown>>(`/status/${encodeURIComponent(project)}`),

  getChatHistory: async (project: string): Promise<Conversation[]> => {
    const data = await request<Record<string, unknown>[] | { conversations?: Record<string, unknown>[] }>('/api/apollo/conversations');
    const arr = Array.isArray(data) ? data : ((data as { conversations?: Record<string, unknown>[] }).conversations ?? []);
    return arr.map((item: Record<string, unknown>) => mapServerConversation(item, project));
  },

  getConversation: async (id: string): Promise<Conversation> => {
    const item = await request<Record<string, unknown>>(`/api/apollo/conversations/${encodeURIComponent(id)}`);
    return mapServerConversation({ ...item, id: item.id ?? id });
  },

  createConversation: async (project: string, messages: ChatMessage[] = []): Promise<Conversation> => {
    const item = await request<Record<string, unknown>>('/api/apollo/conversations', {
      method: 'POST', body: JSON.stringify({ project, messages }),
    });
    return mapServerConversation(item, project);
  },

  saveConversation: async (project: string, id: string, messages: ChatMessage[], updatedAt?: number): Promise<Conversation> => {
    const item = await request<Record<string, unknown>>(`/api/apollo/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ project_slug: project, messages, ...(updatedAt != null ? { updated_at: updatedAt } : {}) }),
    });
    return mapServerConversation({ ...(item || {}), id: item?.id ?? id, project_slug: item?.project_slug ?? project }, project);
  },

  renameConversation: async (project: string, id: string, title: string, updatedAt?: number): Promise<Conversation> => {
    const item = await request<Record<string, unknown>>(`/api/apollo/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title, ...(updatedAt != null ? { updated_at: updatedAt } : {}) }),
    });
    return mapServerConversation({ ...(item || {}), id: item?.id ?? id, title, project_slug: item?.project_slug ?? project }, project);
  },

  handoffConversation: async (project: string, id: string): Promise<Conversation> => {
    const item = await request<Record<string, unknown>>(`/api/apollo/conversations/${encodeURIComponent(id)}/handoff`, {
      method: 'POST', body: JSON.stringify({ project }),
    });
    return mapServerConversation(item, project);
  },

  listFolders: async (): Promise<ApolloFolder[]> => {
    const data = await request<Record<string, unknown>[]>('/apollo/folders');
    return (Array.isArray(data) ? data : []).map(mapApolloFolder);
  },

  createFolder: (name: string, color: string): Promise<ApolloFolder> =>
    request<Record<string, unknown>>('/apollo/folders', {
      method: 'POST',
      body: JSON.stringify({ name, color }),
    }).then(mapApolloFolder),

  patchFolder: (id: string, patch: { name?: string; color?: string }): Promise<ApolloFolder> =>
    request<Record<string, unknown>>(`/apollo/folders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }).then(mapApolloFolder),

  deleteFolder: (id: string): Promise<void> =>
    request<void>(`/apollo/folders/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  patchConversationMeta: (
    project: string,
    id: string,
    meta: { starred?: boolean; folder?: string | null; title?: string; updated_at?: number },
  ): Promise<Conversation> =>
    request<Record<string, unknown>>(`/api/apollo/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ project_slug: project, starred: meta.starred, folder_id: meta.folder, title: meta.title, ...(meta.updated_at != null ? { updated_at: meta.updated_at } : {}) }),
    }).then((item) => mapServerConversation({ ...(item || {}), id: item?.id ?? id }, project)),

  deleteConversation: (_project: string, id: string): Promise<void> =>
    request<void>(`/api/apollo/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getQAHistory: async (project: string): Promise<QARun[]> => {
    const data = await request<Record<string, unknown>[]>(`/qa/history/${encodeURIComponent(project)}`);
    return (Array.isArray(data) ? data : []).map(mapServerQARun);
  },

  transcribeAvailable: async (): Promise<boolean> => {
    const body = await request<TranscribeAvailableResponse>('/api/mobile/transcribe/available');
    return body.available === true;
  },

  transcribeAudio: async (audio: Blob, mimeType: string): Promise<TranscribeResponse> => {
    const token = getToken();
    const formData = new FormData();
    const typedAudio = audio.type === mimeType ? audio : new Blob([audio], { type: mimeType });
    formData.append('audio', typedAudio, `apollo-recording.${audioExtensionFromMime(mimeType)}`);

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetchWithTimeout(`${BASE_URL}/api/mobile/transcribe`, {
      method: 'POST',
      headers,
      body: formData,
    });

    if (res.status === 401) await rejectUnauthorized(token);
    const body = await res.json().catch(() => ({})) as { transcript?: string; error?: string };
    if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
    return { transcript: String(body.transcript || '') };
  },

  speakApollo: async (text: string, sessionOrOptions?: string | { sessionId?: string; signal?: AbortSignal }): Promise<ApolloTtsEnvelope> => {
    const sessionId = typeof sessionOrOptions === 'string' ? sessionOrOptions : sessionOrOptions?.sessionId;
    const token = getToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetchWithTimeout(`${BASE_URL}/api/apollo/tts/speak`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text, ...(sessionId ? { sessionId } : {}) }),
      signal: typeof sessionOrOptions === 'string' ? undefined : sessionOrOptions?.signal,
    });

    if (res.status === 401) await rejectUnauthorized(token);
    const body = await res.json().catch(() => ({})) as ApolloTtsEnvelope;
    if (!res.ok && body.status !== 'failed_recoverable') {
      throw new Error(body.error || `${res.status} ${res.statusText}`);
    }
    return body;
  },

  bargeInApolloTts: async (sessionId: string, played: number, total: number): Promise<void> => {
    const token = getToken();
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const params = new URLSearchParams({
      sessionId,
      barge_in: 'true',
      played: String(Number.isFinite(played) ? played : 0),
      total: String(Number.isFinite(total) ? total : 0),
    });
    const res = await fetchWithTimeout(`${BASE_URL}/api/apollo/tts/stream?${params}`, {
      method: 'DELETE',
      headers,
    });
    if (res.status === 401) await rejectUnauthorized(token);
  },

  streamChat: async function* (project: string, messages: ChatMessage[], conversationId?: string) {
    const token = getToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetchWithTimeout(`${BASE_URL}/api/apollo/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        project,
        messages,
        stream: true,
        _apollo: true,
        ...(conversationId ? { id: conversationId, conversationId } : {}),
      }),
    });

    if (res.status === 401) await rejectUnauthorized(token);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    if (!res.body) return;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
    while (true) {
      const { done, value } = await withDeadline(() => reader.read(), 60_000, 'The stream stopped responding. Please retry.', () => { void reader.cancel().catch(() => {}); });
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6);
          if (data === '[DONE]') return;
          let event: any;
          try {
            event = JSON.parse(data);
          } catch {
            // Server errors are JSON SSE events. Do not turn them into assistant
            // text, or the UI cannot stop its loading state and offer a retry.
            if (data.startsWith('{')) throw new Error('Mobile chat returned an invalid stream event. Please retry.');
            yield { content: data };
            continue;
          }
          if (event.type === 'error') throw new Error(String(event.message || 'Mobile chat stream failed.'));
          yield event;
        }
      }
    }
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  },

  streamVideo: async function* (
    prompt: string,
    provider: string,
    duration: number = 5,
    aspectRatio: string = '16:9',
    signal?: AbortSignal
  ): AsyncGenerator<VideoEvent> {
    const token = getToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetchWithTimeout(`${BASE_URL}/api/mobile/video-generate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt, provider, duration, aspectRatio }),
      signal,
    });

    if (res.status === 401) await rejectUnauthorized(token);
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error || `${res.status} ${res.statusText}`);
    }
    if (!res.body) return;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
    while (true) {
      const { done, value } = await withDeadline(() => reader.read(), 60_000, 'The stream stopped responding. Please retry.', () => { void reader.cancel().catch(() => {}); });
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            yield JSON.parse(line.slice(6)) as VideoEvent;
          } catch { /* ignore */ }
        }
      }
    }

    } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }

    if (buffer.startsWith('data: ')) {
      try { yield JSON.parse(buffer.slice(6)) as VideoEvent; } catch { /* ignore */ }
    }
  },

  validateToken: async (): Promise<TokenValidationResult> => {
    return validateSavedToken();
  },

  restartServer: async (): Promise<{ ok: boolean; path?: 'graceful' | 'forceful'; error?: string }> => {
    const token = getToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    try {
      let res = await fetchWithTimeout(`${BASE_URL}/wake/restart`, { method: 'POST', headers });
      // Older tunnel configurations route only the exact /wake path. Keep the
      // independent Wake Receiver path available until those configs are refreshed.
      if (res.status === 404) {
        res = await fetchWithTimeout(`${BASE_URL}/wake?action=restart`, { method: 'POST', headers });
      }
      const body = await res.json().catch(() => ({})) as { path?: 'graceful' | 'forceful'; error?: string };
      return { ok: res.ok, ...body };
    } catch {
      return { ok: false, error: 'Could not reach the Wake Receiver' };
    }
  },

  checkHealth: async (): Promise<boolean> => {
    const token = getToken();
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    try {
      const res = await fetchWithTimeout(`${BASE_URL}/health`, { headers });
      if (!res.ok) return false;
      const body = await res.json().catch(() => ({}));
      return body.ok === true;
    } catch {
      return false;
    }
  },

  generateImage: async (prompt: string, provider: string, variations: number): Promise<GenerateImageResponse> => {
    const token = getToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetchWithTimeout(`${BASE_URL}/api/mobile/image-generate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt, provider, variations }),
    });
    if (res.status === 401) await rejectUnauthorized(token);
    const body = await res.json().catch(() => ({})) as { error?: string; results?: GeneratedImage[] };
    if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
    return body as GenerateImageResponse;
  },

  generateIcons: async (icons: string[]): Promise<GenerateIconsResponse> => {
    const token = getToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetchWithTimeout(`${BASE_URL}/api/mobile/icons-generate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ icons }),
    });
    if (res.status === 401) await rejectUnauthorized(token);
    const body = await res.json().catch(() => ({})) as { error?: string; results?: GeneratedIcon[]; errors?: { name: string; error: string }[] };
    if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
    return { results: body.results ?? [], errors: body.errors ?? [] };
  },

  getLibrary: async (type: 'all' | 'images' | 'videos' | 'icons' = 'all', limit = 50): Promise<LibraryItem[]> => {
    const params = new URLSearchParams({ type, limit: String(limit) });
    const body = await request<{ items: LibraryItem[] }>(`/api/mobile/library?${params}`);
    return body.items ?? [];
  },

  getSettings: (): Promise<OrbitSettings> => request<OrbitSettings>('/config/settings'),

  updateSettings: (updates: Partial<OrbitSettings>): Promise<OrbitSettings> => request<OrbitSettings>('/config/settings', {
    method: 'POST',
    body: JSON.stringify(updates),
  }),

  listContextFiles: async (project: string): Promise<ContextFileEntry[]> => {
    const data = await requestOptional<{ files?: ContextFileEntry[] }>(`/context/${encodeURIComponent(project)}/index`);
    return Array.isArray(data?.files) ? (data.files as ContextFileEntry[]) : [];
  },

  getContextFile: (project: string, name: string): Promise<string> =>
    requestText(`/context/${encodeURIComponent(project)}/${encodeURIComponent(name)}`),
};
