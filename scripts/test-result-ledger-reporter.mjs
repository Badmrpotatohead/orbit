import { appendFileSync } from 'node:fs';

// The normal spec reporter owns human-readable output. This quiet side-channel
// gives the wrapper a durable per-test result record after each run.
export default async function* recordTestResults(source) {
  const eventLog = process.env.ORBIT_TEST_EVENT_LOG;
  for await (const event of source) {
    if (event.type === 'test:pass' || event.type === 'test:fail') {
      const data = event.data ?? {};
      if (eventLog) {
        appendFileSync(eventLog, `${JSON.stringify({
          status: event.type === 'test:pass' ? 'pass' : 'fail',
          file: data.file ?? data.details?.file ?? null,
          name: data.name ?? data.details?.name ?? null,
        })}\n`);
      }
    }
    yield '';
  }
}
