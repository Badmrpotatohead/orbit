// The desktop fold is deliberately DOM-free. Bundle that exact implementation into
// the PWA so both viewers render the same governed frame vocabulary and trust rules.
import '../../../src/modules/agent-session-conversation.js';

export interface ConversationItem {
  id: string;
  kind: 'user' | 'prose' | 'tool' | 'ask' | 'notice' | 'separator';
  text?: string;
  tone?: string;
  detail?: string;
  name?: string | null;
  input?: unknown;
  result?: unknown;
  expanded?: boolean;
  ask?: { requestId: string; displayName?: string; toolName?: string; preview?: string; input?: unknown };
  status?: string;
  reason?: string | null;
  undelivered?: boolean;
  delivery?: 'uncertain';
  handoffMarker?: string;
  linkSessionId?: string | null;
  linkLabel?: string;
}

/** Display copy for one refused viewer action. Built by the shared model. */
export interface RefusalCopy {
  action: string;
  reason: string;
  tone: string;
  headline: string;
  detail: string | null;
  canTakeControl: boolean;
}

export interface ConversationState {
  items: ConversationItem[];
  inputBlocked: string | null;
  linkState: 'connected' | 'unreachable' | 'runtime-gone';
  interruptOutstanding: boolean;
  ended: boolean;
  rateLimit: unknown;
  context: { pct?: number | null; measured?: boolean } | null;
  continuation: { sessionId: string; title: string } | null;
}

export interface ConversationModel {
  createConversation(): ConversationState;
  // `restoreText` is present only on `message-refused`: the text of the turn the
  // broker refused, so the composer can be refilled instead of the operator losing it.
  reduceFrame(state: ConversationState, frame: Record<string, unknown>): { handled: boolean; restoreText?: string | null; refusal?: RefusalCopy };
  appendUserTurn(state: ConversationState, text: string): void;
  settleAsk(state: ConversationState, requestId: string, decision: 'allow' | 'deny'): ConversationItem | null;
  revertLastAnswerAttempt(state: ConversationState): { ask: ConversationItem; decision: string } | null;
  describeRefusal(action: string, reason: unknown): RefusalCopy;
  toolCardLabel(item: ConversationItem): string;
  toolCardMeta(item: ConversationItem): string | null;
  toolCardStatus(item: ConversationItem): string;
  toolRawText(item: ConversationItem): string;
  appendHandoffPointer(state: ConversationState, handoff: Record<string, unknown>): ConversationItem | null;
}

export function agentSessionConversationModel(): ConversationModel {
  const model = (globalThis as typeof globalThis & { OrbitAgentSessionConversation?: ConversationModel })
    .OrbitAgentSessionConversation;
  if (!model) throw new Error('Agent Session conversation renderer is unavailable.');
  return model;
}
