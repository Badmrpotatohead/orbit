# Twins kit

Run a user flow against real API handlers, a fresh Postgres database and local HTTP services. The kit runs in a project's Node process and on GitHub Actions. **Assert what a person would notice**: a student receives the booking email, a teacher sees the recording, or a second booking is refused.

## Adopt the kit

Copy this directory into your repository, for example at `tools/twins-kit`. Add `"@orbit/twins-kit": "file:tools/twins-kit"` to the project's dev dependencies and update its lockfile in your normal dependency workflow. Use Node 24 or newer. The AWS emulator uses Node's Zstandard support. The kit declares `pg` and pins `emulate` to 0.15.0.

Keep the project's schema, fixtures and authentication helpers beside its flows. Set `E2E_PG_URL` to a disposable Postgres 16 server on loopback with permission to create databases. A project that needs pgvector also needs a Postgres image with that extension. Each harness creates its own database, applies the supplied SQL and drops it on shutdown.

Add this script to the consuming project's package manifest:

```json
{
  "scripts": {
    "test:e2e": "node --import @orbit/twins-kit/register.mjs --test --test-timeout=120000 tests/e2e/*.e2e.mjs"
  }
}
```

In the project's pull-request workflow, run the job on a Linux runner:

```yaml
on: pull_request
jobs:
  flows:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        ports: ['5432:5432']
        env:
          POSTGRES_PASSWORD: fixture
        options: --health-cmd pg_isready --health-interval 5s --health-timeout 5s --health-retries 10
    env:
      E2E_PG_URL: postgres://postgres:fixture@127.0.0.1:5432/postgres
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npm run test:e2e
```

Use the project's own dependency setup for any separately packaged worker. Select the flows job as a required check in the project's branch settings.

## Write a flow

This example assumes a booking API that accepts the project's test identity header and sends a confirmation via Resend. A project-owned seed helper prepares a bookable slot.

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from '@orbit/twins-kit';
import { seedOpenSlot } from './fixtures.mjs';

test('a student receives a confirmation after booking', async t => {
  const h = await startHarness({
    schema: new URL('./schema/schema.sql', import.meta.url),
    env: { RESEND_API_KEY: 're_e2e', ALLOW_TEST_AUTH: 'true' },
  });
  t.after(h.stop);
  const slot = await seedOpenSlot(h);
  const booked = await h.post('student-fixture', '/api/bookings', { slotId: slot.id });
  assert.equal(booked.status, 201);
  const emails = await h.twins.emailsTo('student@example.test');
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /booking confirmed/i);
});
```

`startHarness` returns `db`, `query`, `twins`, `api`, `worker`, `bucket`, `call`, `get/post/put/patch/del` and `stop`. Each API call returns `{ status, data, headers }`. Pass `null` for a signed-out user. Run simultaneous harnesses in separate test processes because handlers read `process.env`. Shutdown restores previous environment values.

| Project setting | Harness option |
| --- | --- |
| API files and rewrites | `root` defaults to the working directory. The server reads local `/api/` destinations in `vercel.json`, including named and wildcard captures, and calls `api/*.js` handlers. Conditional rewrites are skipped. |
| Startup data | Pass an async `seed(harness)` or call project seed helpers with `h.query` inside a flow. |
| Test credentials and flags | `env` accepts an object or a function of `{ db, twins, buckets }`. Supply fixture values for the services your app uses. A null value removes an inherited variable during the flow. |
| Environment names | `databaseEnv`, `apiUrlEnv` and `workerUrlEnv` default to `DATABASE_URL`, `APP_BASE_URL` and `WORKER_WAKE_URL`. |
| User identity | `userHeaders(uid)` returns the project's test auth headers. The default uses `x-test-uid`. |
| Object storage | `buckets: ['recordings']` creates buckets on start and reset. `h.bucket` is the first name. Supply the project's bucket name and fake S3 credentials in `env`. |
| Worker | Supply `worker: { cwd, entry, ready, portEnv, env }`. The kit preloads the same routing guard, waits for the log marker and stops the process during cleanup. Defaults are `Health server listening` and `PORT`. |
| Waiting for outcomes | `eventually(fn, { what })` polls until the callback returns a truthy value. |

For BLC adoption, keep its teacher/student seed helpers and its test-only environment values in the project adapter. Pass the recordings bucket, the Railway worker's directory and entry point, and the existing schema. `makeToneWebm(seconds, { ffmpeg })` accepts the worker's FFmpeg binary.

## Route and inspect services

The preload redirects ESM imports of `@neondatabase/serverless` to the pg-backed tagged-template and transaction shim. It checks fetch, both HTTP request modules and outgoing Node TCP connections, including connections made while following redirects. A refused host raises `E2E_BLOCKED_HOST`. Preload it before application code in each Node process that runs real handlers.

`E2E_TWINS` maps an exact hostname or dot-prefixed suffix to a local HTTP origin. The harness populates Resend, Anthropic, Whisper, S3 and R2. Pass additional entries in `hostMap`, for example a Book preset's hostname mapped to its `url`. For regional S3 include the regional endpoint and its dot-prefixed suffix. Virtual-hosted S3 and R2 requests use the bucket in the local path. Loopback connections pass through.

- Read Resend mail with `twins.emails()` or `emailsTo(address)`. Read an uploaded object with `getObject(bucket, key)`.
- Use `twins.setAiRules([{ id, match, reply }])` and `twins.aiCalls()` for Claude. Set Whisper's transcript with `twins.whisper.respondWith({ text, duration, segments })`, or pass a function of the call count.
- Start presets individually with `startStoreTwin(secrets)`, `startReachTwin(secrets)`, `startCrewTwin(keys)`, `startPeopleTwin(secrets, db)` or `startDailyTwin(apiKey, domain)`. Register their `close` methods in teardown. Store, Reach and People take org IDs mapped to secrets. Crew takes org IDs mapped to key buffers. People queries the Book member, staff and occurrence tables through `db.query`. Daily uses bearer authentication.
- Store can add products, simulate a price change and send signed payment events. Reach records delivered emails and can reject a recipient. Crew tracks staffing requests and signs its replies. People filters notes by visibility. Daily records rooms and token permissions. Each preset retains its service's failure modes and response shape.
- `startRouteServer({ 'POST /path': handler }, { origin })` serves Fetch-style inbound webhooks for callbacks. `startApiServer({ root })` and `startWorker(options)` are also usable separately.

For a new HMAC service, call `defineSignedTwin({ secret, handle })`. The helper records `calls` and `rejected`, supports `setMode('ok' | 'reject' | 'down')` and signs replies including errors. By default it expects a hex SHA-256 HMAC in `x-twin-signature` over newline-separated method, request path and UTF-8 body. Replies add the status between path and body. Customize the contract with `header`, `requestMessage(request)` and `replyMessage(request, status, serializedBody)`. Implement the twin's signing contract independently of the app's signer.

## Refresh a schema

From the consuming project, set `SCHEMA_SOURCE_URL` to a read-only connection and run:

```sh
node tools/twins-kit/schema/refresh-from-db.mjs tests/e2e/schema
```

The refresh reads public table columns, primary and unique constraints, standalone unique indexes and checks in one read-only catalog transaction. It skips backup, removed and orphan tables. It writes `catalog.json` and `schema.sql` to the supplied project directory. It reads no application rows. Pass any required extension names after the directory, for example `vector unaccent pgcrypto` for BLC. For other backup naming conventions the exported `refreshFromDb` accepts a `skip` regular expression.

To rebuild offline, run `node tools/twins-kit/schema/build-schema.mjs tests/e2e/schema` with the same extensions. It also accepts BLC's original `tables.txt`, `constraints.txt`, `unique-indexes.sql` and `checks.txt` snapshot. Project-specific types, functions, foreign keys and other DDL outside the extractor's scope belong in the project's schema setup.

The starting contracts come from `blc-app` PR 12 (`7da4da38`) and `studioanchor-book` PR 36 (`9ca79924`).
