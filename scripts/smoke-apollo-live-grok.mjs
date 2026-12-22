import { createGrokMeetingAgent, prepareGrokMeetingHome } from '../src/plugins/meeting-grok-agent.js';
import { createMeetingAssistant } from '../src/plugins/meeting-assistant.js';
import { randomUUID } from 'node:crypto';

// Setup creates only the fixed private configuration, never credentials.
if (process.argv.includes('--prepare')) {
  const { home } = await prepareGrokMeetingHome();
  console.log(`Private Grok Build home prepared: ${home}`);
} else {
  const agent = createGrokMeetingAgent();
  const status = agent.getStatus();
  if (!status.available) {
    console.log('NOT-RUN: read-only Grok Build smoke; private CLI credentials or binary unavailable.');
  } else {
    const service = createMeetingAssistant({ externalAgents: { 'grok-build': agent } });
    const answer = await service.ask({ sessionId: 'grok-smoke-' + randomUUID(), turnId: 'smoke:1',
      agent: 'grok-build', kind: 'reply', message: 'Briefly explain the release constraint stated in this transcript.',
      segments: [{ id: 's1', text: 'Release requires assigning an owner.', isFinal: true }], history: [],
      signal: AbortSignal.timeout(60000) });
    if (!answer.text || !answer.sourceSegmentIds.includes('s1')) throw new Error('Read-only smoke did not return a validated transcript answer');
    console.log('PASS: read-only Grok Build smoke; validated transcript reply, no project tools or mutations.');
  }
}
