// Agent Sessions owns this child's input, identity and termination. It speaks
// the existing structured channel; it is not a second session supervisor.
import { createInterface } from 'node:readline';
import { createRetainedReviewApi } from './review-api-adapter.js';

const modelIndex = process.argv.indexOf('--model');
const api = createRetainedReviewApi({ apiKey: process.env.ORBIT_REVIEW_API_KEY, model: process.argv[modelIndex + 1] });
delete process.env.ORBIT_REVIEW_API_KEY;
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
emit({ type: 'system', subtype: 'init', session_id: api.conversationId });
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', async line => {
  let turnId = null;
  try {
    if (line.length > 2 * 1024 * 1024) throw new Error('oversized');
    const frame = JSON.parse(line);
    const blocks = frame.message?.content;
    if (frame.type !== 'user' || !Array.isArray(blocks) || blocks.length !== 1 || blocks[0].type !== 'text') throw new Error('invalid');
    const text = blocks[0].text;
    const request = JSON.parse(text);
    turnId = request.turnId;
    const result = await api.turn(text);
    emit({ type: 'result', subtype: 'success', session_id: api.conversationId, turn_id: turnId,
      structured_output: result.result, usage: result.usage, model: result.model });
  } catch {
    emit({ type: 'result', subtype: 'error', is_error: true, turn_id: turnId, result: 'Review did not complete. No automatic retry was made.' });
  }
});
input.on('close', () => { api.close(); process.exit(0); });
