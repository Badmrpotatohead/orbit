// Orbit demo mode — Memtrace panel (incl. daemon at 127.0.0.1:3030) fixtures + scenes. Owner: features workstream.
//
// Two surfaces, both synthetic:
//   1. The native "Code Intelligence" drawer (src/modules/memtrace-panel.js, sidebar button "Memtrace") and the
//      pipeline's Code Impact Check. They read Orbit's own /api/memtrace/* routes and the daemon's
//      http://127.0.0.1:3030/api/repos, all answered below.
//   2. Memtrace mode (top bar "Memtrace"). The dashboard embeds the DAEMON'S OWN UI in an <iframe src=3030>, which
//      the shim cannot intercept. We answer the iframe with a `srcdoc` stand-in instead (see "frame stand-in"
//      below): a dark, self-contained page modelled on what the website already shows of Memtrace (History Ready,
//      Live, Graph / Fleet / Cortex tabs, the Context efficiency page) with symbol search, blast radius, co-change
//      and decisions over the demo cast (acme-web, acme-api, pocket-notes). Nothing in here is real data.
//
// State lives in __demo.state.memtrace. Scenes: memtrace, memtrace-impact, memtrace-cochange, memtrace-decisions,
// memtrace-fleet, memtrace-activity, memtrace-panel, memtrace-cochange-settings, memtrace-activity-lookups.
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo) return;
  const S = demo.state;
  const fx = demo.fixtures;
  const U = S.util || {
    iso: (m = 0) => new Date(Date.now() - m * 60000).toISOString(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
  const iso = U.iso;
  const sleep = U.sleep;
  const DAEMON = 'http://127.0.0.1:3030';
  const VERSION = '1.1.2';

  // ── the index (what the daemon "knows") ───────────────────────────────────
  const REPOS = [
    { id: 'acme-web', name: 'Acme Web', path: 'C:\\Projects\\acme-web', lang: 'TypeScript', nodes: 4812, edges: 11964, files: 612, headMin: 3, indexMin: 41, color: '#38bdf8' },
    { id: 'acme-api', name: 'Acme API', path: 'C:\\Projects\\acme-api', lang: 'TypeScript', nodes: 3206, edges: 7418, files: 388, headMin: 11, indexMin: 128, color: '#fbbf24' },
    { id: 'pocket-notes', name: 'Pocket Notes', path: 'C:\\Projects\\pocket-notes', lang: 'TypeScript', nodes: 1548, edges: 3672, files: 241, headMin: 26, indexMin: 312, color: '#34d399' },
  ];
  const TOTAL_NODES = REPOS.reduce((a, r) => a + r.nodes, 0);
  const TOTAL_EDGES = REPOS.reduce((a, r) => a + r.edges, 0);
  const DAEMON_PID = 18420;

  // kind: component | hook | function | class | method | route | test
  const SYMS = {
    'acme-web': [
      ['UserList', 'component', 'src/components/UserList.tsx', 18, 'function UserList({ users, onSelect }: UserListProps): JSX.Element'],
      ['UserListRow', 'component', 'src/components/UserListRow.tsx', 12, 'function UserListRow({ user, selected }: RowProps): JSX.Element'],
      ['Avatar', 'component', 'src/components/Avatar.tsx', 9, 'function Avatar({ src, name, size = 32 }: AvatarProps): JSX.Element'],
      ['useSettingsTheme', 'hook', 'src/hooks/useSettingsTheme.ts', 14, 'function useSettingsTheme(): { theme: ThemeMode; setTheme(m: ThemeMode): void; tokens: ThemeTokens }'],
      ['ThemeProvider', 'component', 'src/components/ThemeProvider.tsx', 22, 'function ThemeProvider({ children }: PropsWithChildren): JSX.Element'],
      ['resolveThemeTokens', 'function', 'src/lib/theme/tokens.ts', 41, 'function resolveThemeTokens(mode: ThemeMode, prefersDark: boolean): ThemeTokens'],
      ['ThemeToggle', 'component', 'src/components/ThemeToggle.tsx', 11, 'function ThemeToggle(): JSX.Element'],
      ['SettingsSheet', 'component', 'src/components/settings/SettingsSheet.tsx', 30, 'function SettingsSheet({ open, onClose }: SheetProps): JSX.Element'],
      ['AccountSettingsPage', 'component', 'src/pages/account/settings.tsx', 27, 'export default function AccountSettingsPage(): JSX.Element'],
      ['AdminUsersPage', 'component', 'src/pages/admin/users.tsx', 19, 'export default function AdminUsersPage(): JSX.Element'],
      ['Header', 'component', 'src/components/layout/Header.tsx', 19, 'function Header(): JSX.Element'],
      ['AppShell', 'component', 'src/components/layout/AppShell.tsx', 16, 'function AppShell({ children }: PropsWithChildren): JSX.Element'],
      ['App', 'component', 'src/pages/_app.tsx', 9, 'export default function App({ Component, pageProps }: AppProps)'],
      ['useSettingsStore', 'hook', 'src/store/settingsStore.ts', 16, 'const useSettingsStore = create<SettingsState>()(persist(...))'],
      ['getSession', 'function', 'src/lib/auth/session.ts', 20, 'async function getSession(req?: IncomingMessage): Promise<Session | null>'],
      ['fetchWithRetry', 'function', 'src/lib/api/fetchWithRetry.ts', 12, 'async function fetchWithRetry(url: string, init?: RequestInit, opts?: RetryOptions): Promise<Response>'],
      ['useOrders', 'hook', 'src/features/orders/useOrders.ts', 15, 'function useOrders(cursor?: string): UseQueryResult<OrderPage>'],
      ['OrderHistory', 'component', 'src/features/orders/OrderHistory.tsx', 24, 'function OrderHistory(): JSX.Element'],
      ['OrdersPage', 'component', 'src/pages/orders/index.tsx', 14, 'export default function OrdersPage(): JSX.Element'],
      ['submitOrder', 'function', 'src/features/checkout/submitOrder.ts', 20, 'async function submitOrder(cart: Cart, address: Address): Promise<Order>'],
      ['CheckoutForm', 'component', 'src/features/checkout/CheckoutForm.tsx', 33, 'function CheckoutForm({ cart }: CheckoutFormProps): JSX.Element'],
      ['CheckoutPage', 'component', 'src/pages/checkout.tsx', 12, 'export default function CheckoutPage(): JSX.Element'],
      ['validateAddress', 'function', 'src/features/checkout/validateAddress.ts', 31, 'function validateAddress(a: Address): AddressErrors'],
      ['useProductSearch', 'hook', 'src/features/search/useProductSearch.ts', 17, 'function useProductSearch(q: string): UseQueryResult<SearchHit[]>'],
      ['SearchBox', 'component', 'src/features/search/SearchBox.tsx', 21, 'function SearchBox(): JSX.Element'],
      ['useLogin', 'hook', 'src/features/auth/useLogin.ts', 13, 'function useLogin(): UseMutationResult<Session, ApiError, Credentials>'],
      ['LoginForm', 'component', 'src/features/auth/LoginForm.tsx', 26, 'function LoginForm(): JSX.Element'],
      ['LoginPage', 'component', 'src/pages/login.tsx', 10, 'export default function LoginPage(): JSX.Element'],
      ['UserList.test', 'test', 'src/components/UserList.test.tsx', 1, 'describe("UserList")'],
      ['useSettingsTheme.test', 'test', 'src/hooks/useSettingsTheme.test.ts', 1, 'describe("useSettingsTheme")'],
    ],
    'acme-api': [
      ['RateLimiter', 'class', 'src/middleware/RateLimiter.ts', 14, 'class RateLimiter { constructor(opts: RateLimiterOptions) }'],
      ['RateLimiter.consume', 'method', 'src/middleware/RateLimiter.ts', 38, 'async consume(key: string, cost = 1): Promise<ConsumeResult>'],
      ['RateLimiter.reset', 'method', 'src/middleware/RateLimiter.ts', 71, 'async reset(key: string): Promise<void>'],
      ['tokenBucket.refill', 'function', 'src/middleware/tokenBucket.ts', 9, 'function refill(bucket: Bucket, now: number): Bucket'],
      ['rateLimitMiddleware', 'function', 'src/middleware/rateLimit.ts', 12, 'function rateLimitMiddleware(cfg: LimitConfig): RequestHandler'],
      ['authenticate', 'function', 'src/middleware/authenticate.ts', 20, 'async function authenticate(req: Request, res: Response, next: NextFunction)'],
      ['searchProducts', 'route', 'src/routes/search.ts', 22, 'GET /v1/search'],
      ['createOrder', 'route', 'src/routes/orders.ts', 44, 'POST /v1/orders'],
      ['listOrders', 'route', 'src/routes/orders.ts', 88, 'GET /v1/orders'],
      ['handleWebhook', 'route', 'src/routes/webhooks.ts', 31, 'POST /webhooks/payments'],
      ['adminResetLimits', 'route', 'src/routes/admin.ts', 57, 'POST /admin/limits/reset'],
      ['verifySignature', 'function', 'src/lib/webhooks/verifySignature.ts', 9, 'function verifySignature(payload: Buffer, header: string, secret: string): boolean'],
      ['OrderService.place', 'method', 'src/services/OrderService.ts', 52, 'async place(input: PlaceOrderInput): Promise<Order>'],
      ['OrderService.list', 'method', 'src/services/OrderService.ts', 97, 'async list(customerId: string, cursor?: string): Promise<OrderPage>'],
      ['OrderService.markPaid', 'method', 'src/services/OrderService.ts', 138, 'async markPaid(orderId: string, ref: string): Promise<void>'],
      ['getPool', 'function', 'src/db/pool.ts', 11, 'function getPool(): Pool'],
      ['withTransaction', 'function', 'src/db/transaction.ts', 18, 'async function withTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>'],
      ['redisIncr', 'function', 'src/lib/redis.ts', 21, 'async function redisIncr(key: string, by: number, ttlMs: number): Promise<number>'],
      ['encodeCursor', 'function', 'src/lib/pagination.ts', 8, 'function encodeCursor(row: { id: string; createdAt: Date }): string'],
      ['registerRoutes', 'function', 'src/server/registerRoutes.ts', 15, 'function registerRoutes(app: Express): void'],
      ['startServer', 'function', 'src/server/index.ts', 12, 'async function startServer(port: number): Promise<Server>'],
      ['RateLimiter.test', 'test', 'test/middleware/RateLimiter.test.ts', 1, 'describe("RateLimiter")'],
      ['orders.test', 'test', 'test/routes/orders.test.ts', 1, 'describe("orders routes")'],
      ['webhooks.test', 'test', 'test/routes/webhooks.test.ts', 1, 'describe("payment webhooks")'],
    ],
    'pocket-notes': [
      ['syncConflictBanner', 'function', 'src/sync/syncConflictBanner.ts', 17, 'function syncConflictBanner(conflict: NoteConflict, host: BannerHost): BannerHandle'],
      ['SyncEngine.push', 'method', 'src/sync/SyncEngine.ts', 64, 'async push(batch: NoteChange[]): Promise<PushResult>'],
      ['SyncEngine.pull', 'method', 'src/sync/SyncEngine.ts', 112, 'async pull(since: number): Promise<PullResult>'],
      ['mergeNoteConflict', 'function', 'src/sync/mergeNoteConflict.ts', 23, 'function mergeNoteConflict(local: Note, remote: Note): MergeOutcome'],
      ['NoteListScreen', 'component', 'src/screens/NoteListScreen.tsx', 31, 'function NoteListScreen({ navigation }: ScreenProps): JSX.Element'],
      ['useNotes', 'hook', 'src/hooks/useNotes.ts', 12, 'function useNotes(): { notes: Note[]; refresh(): Promise<void> }'],
      ['NoteRepository.save', 'method', 'src/data/NoteRepository.ts', 44, 'async save(note: Note): Promise<void>'],
      ['ConflictBanner', 'component', 'src/components/ConflictBanner.tsx', 15, 'function ConflictBanner({ conflict }: BannerProps): JSX.Element'],
      ['SwipeableNoteRow', 'component', 'src/components/SwipeableNoteRow.tsx', 20, 'function SwipeableNoteRow({ note, onArchive }: RowProps): JSX.Element'],
      ['NotesApp', 'component', 'src/App.tsx', 14, 'export default function NotesApp(): JSX.Element'],
      ['mergeNoteConflict.test', 'test', 'src/sync/mergeNoteConflict.test.ts', 1, 'describe("mergeNoteConflict")'],
      ['syncConflictBanner.test', 'test', 'src/sync/syncConflictBanner.test.ts', 1, 'describe("syncConflictBanner")'],
    ],
  };
  // caller>callee,callee  (names within a repo)
  const EDGES = {
    'acme-web': [
      'App>AppShell', 'AppShell>Header,ThemeProvider', 'Header>ThemeToggle,SearchBox,getSession', 'ThemeToggle>useSettingsTheme',
      'ThemeProvider>useSettingsStore,resolveThemeTokens', 'useSettingsTheme>useSettingsStore,resolveThemeTokens',
      'SettingsSheet>useSettingsTheme,useSettingsStore', 'AccountSettingsPage>SettingsSheet,useSettingsTheme,useSettingsStore,getSession,UserList',
      'AdminUsersPage>UserList,getSession', 'UserList>UserListRow', 'UserListRow>Avatar', 'Avatar>useSettingsTheme',
      'OrdersPage>OrderHistory,getSession', 'OrderHistory>useOrders', 'useOrders>fetchWithRetry',
      'CheckoutPage>CheckoutForm', 'CheckoutForm>submitOrder,validateAddress', 'submitOrder>fetchWithRetry',
      'SearchBox>useProductSearch', 'useProductSearch>fetchWithRetry', 'LoginPage>LoginForm', 'LoginForm>useLogin', 'useLogin>fetchWithRetry',
      'UserList.test>UserList', 'useSettingsTheme.test>useSettingsTheme',
    ],
    'acme-api': [
      'startServer>registerRoutes',
      'registerRoutes>rateLimitMiddleware,authenticate,createOrder,listOrders,handleWebhook,searchProducts,adminResetLimits',
      'rateLimitMiddleware>RateLimiter.consume', 'authenticate>RateLimiter.consume,getPool', 'searchProducts>RateLimiter.consume,getPool',
      'createOrder>OrderService.place,RateLimiter.consume', 'listOrders>OrderService.list',
      'handleWebhook>verifySignature,OrderService.markPaid,RateLimiter.consume',
      'OrderService.place>withTransaction,getPool', 'OrderService.list>getPool,encodeCursor', 'OrderService.markPaid>withTransaction',
      'withTransaction>getPool', 'RateLimiter.consume>tokenBucket.refill,redisIncr', 'RateLimiter.reset>redisIncr',
      'adminResetLimits>RateLimiter.reset', 'RateLimiter.test>RateLimiter.consume,RateLimiter.reset',
      'orders.test>createOrder', 'webhooks.test>handleWebhook',
    ],
    'pocket-notes': [
      'NotesApp>NoteListScreen', 'NoteListScreen>useNotes,ConflictBanner,SwipeableNoteRow', 'useNotes>SyncEngine.pull,SyncEngine.push,NoteRepository.save',
      'SyncEngine.pull>mergeNoteConflict,NoteRepository.save', 'SyncEngine.push>NoteRepository.save', 'mergeNoteConflict>syncConflictBanner',
      'ConflictBanner>syncConflictBanner', 'SwipeableNoteRow>NoteRepository.save',
      'mergeNoteConflict.test>mergeNoteConflict', 'syncConflictBanner.test>syncConflictBanner',
    ],
  };
  // cross-repo HTTP edges: [fromId, toId, endpoint]
  const XEDGES = [
    ['acme-web:submitOrder', 'acme-api:createOrder', 'POST /v1/orders'],
    ['acme-web:useOrders', 'acme-api:listOrders', 'GET /v1/orders'],
    ['acme-web:useProductSearch', 'acme-api:searchProducts', 'GET /v1/search'],
    ['acme-web:useLogin', 'acme-api:authenticate', 'POST /v1/auth/login'],
  ];
  const PROCESSES = [
    { name: 'POST /v1/orders', repo: 'acme-api', steps: ['acme-api:registerRoutes', 'acme-api:rateLimitMiddleware', 'acme-api:authenticate', 'acme-api:createOrder', 'acme-api:OrderService.place', 'acme-api:withTransaction'] },
    { name: 'GET /v1/search', repo: 'acme-api', steps: ['acme-api:registerRoutes', 'acme-api:rateLimitMiddleware', 'acme-api:searchProducts', 'acme-api:getPool'] },
    { name: 'POST /webhooks/payments', repo: 'acme-api', steps: ['acme-api:registerRoutes', 'acme-api:handleWebhook', 'acme-api:verifySignature', 'acme-api:OrderService.markPaid', 'acme-api:RateLimiter.consume'] },
    { name: 'POST /v1/auth/login', repo: 'acme-api', steps: ['acme-api:registerRoutes', 'acme-api:authenticate', 'acme-api:RateLimiter.consume'] },
    { name: 'Checkout submit', repo: 'acme-web', steps: ['acme-web:CheckoutPage', 'acme-web:CheckoutForm', 'acme-web:submitOrder', 'acme-web:fetchWithRetry'] },
    { name: 'Theme change', repo: 'acme-web', steps: ['acme-web:ThemeToggle', 'acme-web:useSettingsTheme', 'acme-web:useSettingsStore', 'acme-web:ThemeProvider'] },
    { name: 'Account settings render', repo: 'acme-web', steps: ['acme-web:AccountSettingsPage', 'acme-web:SettingsSheet', 'acme-web:useSettingsTheme', 'acme-web:UserList'] },
    { name: 'Team list render', repo: 'acme-web', steps: ['acme-web:AdminUsersPage', 'acme-web:UserList', 'acme-web:UserListRow', 'acme-web:Avatar'] },
    { name: 'Note sync', repo: 'pocket-notes', steps: ['pocket-notes:useNotes', 'pocket-notes:SyncEngine.pull', 'pocket-notes:mergeNoteConflict', 'pocket-notes:syncConflictBanner'] },
    { name: 'Edit and save a note', repo: 'pocket-notes', steps: ['pocket-notes:NoteListScreen', 'pocket-notes:useNotes', 'pocket-notes:NoteRepository.save', 'pocket-notes:SyncEngine.push'] },
  ];
  const COMMUNITIES = {
    'acme-web': [['settings and theming', 64], ['user directory', 41], ['checkout flow', 58], ['order history', 37], ['search', 29], ['auth', 33]],
    'acme-api': [['rate limiting', 27], ['order pipeline', 62], ['payment webhooks', 34], ['db access', 25], ['routing', 19]],
    'pocket-notes': [['sync engine', 39], ['note editor', 44], ['conflict handling', 21], ['storage', 28]],
  };
  // symbol id (repo:name) → co-change rows / decisions. Anything not listed is derived from its neighbours.
  const COCHANGE = {
    'acme-api:RateLimiter.consume': [
      ['src/middleware/tokenBucket.ts', 'acme-api', 82, 31, 38, 'src', '2d'],
      ['src/middleware/rateLimit.ts', 'acme-api', 71, 27, 38, 'src', '2d'],
      ['test/middleware/RateLimiter.test.ts', 'acme-api', 66, 25, 38, 'test', '2d'],
      ['config/rateLimits.json', 'acme-api', 55, 21, 38, 'config', '9d'],
      ['src/routes/search.ts', 'acme-api', 42, 16, 38, 'src', '9d'],
      ['docs/api/rate-limits.md', 'acme-api', 24, 9, 38, 'doc', '19d'],
      ['src/lib/api/fetchWithRetry.ts', 'acme-web', 18, 7, 38, 'cross-repo', '9d'],
    ],
    'acme-web:useSettingsTheme': [
      ['src/components/ThemeProvider.tsx', 'acme-web', 74, 20, 27, 'src', '1h'],
      ['src/lib/theme/tokens.ts', 'acme-web', 68, 18, 27, 'src', '1h'],
      ['src/components/settings/SettingsSheet.tsx', 'acme-web', 52, 14, 27, 'src', '1h'],
      ['src/hooks/useSettingsTheme.test.ts', 'acme-web', 48, 13, 27, 'test', '1h'],
      ['tailwind.config.ts', 'acme-web', 41, 11, 27, 'config', '3d'],
      ['src/styles/globals.css', 'acme-web', 33, 9, 27, 'style', '3d'],
    ],
    'acme-web:UserList': [
      ['src/components/UserListRow.tsx', 'acme-web', 77, 17, 22, 'src', '1d'],
      ['src/components/UserList.test.tsx', 'acme-web', 63, 14, 22, 'test', '1d'],
      ['src/components/Avatar.tsx', 'acme-web', 59, 13, 22, 'src', '1d'],
      ['src/components/UserList.stories.tsx', 'acme-web', 38, 8, 22, 'doc', '6d'],
      ['src/pages/admin/users.tsx', 'acme-web', 32, 7, 22, 'src', '6d'],
    ],
    'pocket-notes:syncConflictBanner': [
      ['src/sync/mergeNoteConflict.ts', 'pocket-notes', 80, 12, 15, 'src', '4h'],
      ['src/components/ConflictBanner.tsx', 'pocket-notes', 66, 10, 15, 'src', '4h'],
      ['src/sync/SyncEngine.ts', 'pocket-notes', 60, 9, 15, 'src', '4h'],
      ['src/sync/syncConflictBanner.test.ts', 'pocket-notes', 53, 8, 15, 'test', '4h'],
      ['src/i18n/en.json', 'pocket-notes', 29, 4, 15, 'config', '4h'],
    ],
  };
  const DECISIONS = {
    'acme-api:RateLimiter.consume': [
      ['Token bucket, not fixed window, for public endpoints', 'Fixed windows let a client burst twice the limit across a window boundary. Token bucket with per-key refill smooths that out and keeps one code path for every route.', 'Prompt #88', 'a41c9e2', '2 weeks ago', 'architecture'],
      ['Rate-limit keys are hashed API keys, falling back to the client IP', 'Never key on user id: logged-out traffic needs a limit too, and ids leak into logs and Redis dumps.', 'Prompt #88', 'a41c9e2', '2 weeks ago', 'security'],
      ['Every 429 carries Retry-After and clients must honor it', 'Retry storms from the web client were the original incident. The header is the contract; fetchWithRetry reads it.', 'Chat · Apollo', '7d3b0f1', '9 days ago', 'convention'],
      ['Routes never talk to Redis directly', 'All counter access goes through RateLimiter so limits, metrics and test doubles stay in one place.', 'Prompt #85', '5e08d6c', '3 weeks ago', 'convention'],
    ],
    'acme-web:useSettingsTheme': [
      ['Theme preference lives in settingsStore, never raw localStorage', 'Persisting in two places caused a flash of the wrong theme on first paint. The store is the single writer; the hook only reads.', 'Prompt #97', 'c92d4aa', '5 weeks ago', 'architecture'],
      ['Components use resolved tokens, no hard-coded hex', 'Dark mode shipped by swapping token values. A hex literal in a component is a dark-mode bug waiting to happen.', 'Prompt #143', 'running', 'today', 'convention'],
    ],
    'acme-web:UserList': [
      ['Virtualize any list that can exceed 100 rows', 'Admin accounts with 5k+ users froze the tab. UserList uses react-window above the threshold.', 'Prompt #119', 'b7e1f30', '4 weeks ago', 'performance'],
      ['Avatars are initials-first, image second', 'No layout shift while images load, and no broken-image boxes for users without a photo.', 'Prompt #142', '9f2a6d1', 'today', 'convention'],
    ],
    'pocket-notes:syncConflictBanner': [
      ['Never silently drop the local edit on a sync conflict', 'The banner always offers Keep mine, Use theirs and Merge. A losing version is stored for 30 days.', 'Prompt #57', '3d90be7', 'today', 'architecture'],
      ['Conflict copy is shown inline, not in a modal', 'Modals interrupt typing. The banner sits above the note and never steals focus.', 'Prompt #57', '3d90be7', 'today', 'convention'],
    ],
  };
  const REPO_DECISIONS = {
    'acme-web': [['Server components for read-only pages', 'Anything without client state renders on the server; client islands stay small.', 'Prompt #61', '1c7a8e4', '2 months ago', 'architecture']],
    'acme-api': [['Postgres access only through withTransaction', 'Keeps connection handling and rollbacks in one place.', 'Prompt #44', '8be2c05', '2 months ago', 'convention']],
    'pocket-notes': [['Offline-first: the local database is the source of truth', 'The UI never waits on the network; sync reconciles in the background.', 'Prompt #12', 'e04b7d9', '3 months ago', 'architecture']],
  };
  const FLEET = {
    intents: [
      { agent: 'Claude · coordinator #12, S3', repo: 'acme-web', branch: 'coord/12/sub/s3', intent: 'Wire UserList to the paginated /api/users endpoint', symbols: ['UserList', 'UserListRow', 'useUsers'], state: 'editing', mins: 7 },
      { agent: 'Claude · coordinator #12, S4', repo: 'acme-web', branch: 'coord/12/sub/s4', intent: 'Migrate settings forms to react-hook-form', symbols: ['SettingsSheet', 'useSettingsStore'], state: 'editing', mins: 6 },
      { agent: 'Claude · prompt #143', repo: 'acme-web', branch: 'orbit/q9001', intent: 'Dark-mode tokens for the settings sheet', symbols: ['useSettingsTheme', 'resolveThemeTokens', 'tokens.ts'], state: 'editing', mins: 2 },
      { agent: 'Claude · coordinator #13, S2', repo: 'acme-api', branch: 'coord/13/sub/s2', intent: 'Guard the order routes with RateLimiter.consume', symbols: ['RateLimiter.consume', 'createOrder'], state: 'testing', mins: 11 },
    ],
    episodes: [
      ['#142 Add avatar component to user list', 'acme-web', 14, 'shipped', 12],
      ['#88 Rate-limit the public search endpoint', 'acme-api', 22, 'shipped', 45],
      ['#57 Offline sync conflict banner', 'pocket-notes', 17, 'partial', 95],
      ['#141 Checkout: inline address validation errors', 'acme-web', 9, 'shipped', 150],
      ['#87 Add OpenAPI examples for /v1/customers', 'acme-api', 6, 'shipped', 205],
      ['#140 Lazy-load product gallery images', 'acme-web', 5, 'shipped', 1560],
    ],
  };
  const LOOKUPS = [
    ['find_code', 'acme-web', 'settings theme toggle', 38, 6.4, 412],
    ['get_impact', 'acme-api', 'RateLimiter.consume', 112, 22.8, 1940],
    ['find_symbol', 'acme-web', 'UserList', 21, 1.9, 148],
    ['recall_decisions', 'acme-api', 'rate limit keys', 64, 3.2, 233],
    ['get_cochange', 'acme-web', 'useSettingsTheme', 47, 4.1, 287],
    ['find_code', 'pocket-notes', 'sync conflict', 33, 5.2, 366],
    ['get_symbol_context', 'acme-web', 'ThemeProvider', 29, 7.8, 521],
    ['detect_changes', 'acme-web', 'working tree', 86, 9.6, 802],
    ['get_impact', 'acme-web', 'resolveThemeTokens', 94, 14.3, 1205],
    ['find_code', 'acme-api', 'cursor pagination', 41, 5.9, 398],
  ];

  // ── shared state ──────────────────────────────────────────────────────────
  const MT = (S.memtrace = S.memtrace || {});
  MT.repos = REPOS;
  MT.frame = MT.frame || { view: 'graph', repo: 'all', q: '', sel: null, tab: 'impact', kind: 'all' };
  MT.version = VERSION;

  // ── daemon + Orbit routes ─────────────────────────────────────────────────
  const repoRows = () => REPOS.map((r) => ({
    repo_id: r.id, id: r.id, display_name: r.name, name: r.name, path: r.path, workspace_path: r.path,
    nodeCount: r.nodes, edgeCount: r.edges, node_count: r.nodes, edge_count: r.edges, file_count: r.files,
    language: r.lang, languages: [r.lang],
    last_indexed_at: iso(r.indexMin), graph_head_at: iso(r.headMin), updated_at: iso(r.headMin),
    state: 'indexed', watching: true,
  }));
  const freshness = () => ({
    repositories: REPOS.map((r) => ({ repoId: r.id, repo_id: r.id, path: r.path, state: 'current', graphHeadAt: iso(r.headMin), explanation: 'Graph is current with the working tree.' })),
  });
  const registration = () => ({
    workspacePath: 'C:\\Projects', running: false, active: false, lastAttemptAt: iso(60 * 40), nextRetryAt: null, activeJob: null, queueLength: 0,
    lastError: null, attempts: 1, maxAttempts: 5, registeredCount: REPOS.length, missingCount: 0, unsearchableCount: 0, targetedReindexCount: 0,
    excludedCount: 0, deferred: false, deferReason: null, excludePatterns: ['node_modules', 'dist', '.next', '.orbit'], excludeSupported: true, excludeSupportWarned: false,
  });
  fx['GET ' + DAEMON + '/api/repos'] = () => repoRows();
  fx['GET ' + DAEMON + '/api/graph/nodes'] = (ctx) => ({ repo_id: ctx.url && ctx.url.searchParams.get('repo_id'), total: TOTAL_NODES });
  fx['GET ' + DAEMON + '/api/graph/edges'] = (ctx) => ({ repo_id: ctx.url && ctx.url.searchParams.get('repo_id'), total: TOTAL_EDGES });
  fx['GET ' + DAEMON + '/api/session/stats'] = () => ({ allTime: { costSavedUsd: 1284.6, queriesServed: 9412 }, session: { costSavedUsd: 1019.4, queriesServed: 7480 }, sessionScopeAvailable: true });
  demo.route('GET', /^\/api\/memtrace\/index-evidence$/, () => ({ searchable: true, source: 'search' }));

  fx['GET /api/memtrace/status'] = () => ({
    checkedAt: iso(0), status: 'query-ready', statusStaleAsOf: null,
    port: { value: 'listening on 127.0.0.1:3030', ownerPid: DAEMON_PID, ownerProcessName: 'memtrace', staleAsOf: null },
    daemon: { pid: DAEMON_PID, alive: true, ownership: 'orbit-spawned', startedAt: iso(60 * 41 + 12), uptimeSeconds: (60 * 41 + 12) * 60, staleAsOf: null },
    helpers: { count: 2, staleAsOf: null }, recovery: { state: 'healthy', staleAsOf: null },
    workspace: { path: 'C:\\Projects', repoId: 'acme-web', staleAsOf: null }, killLogLines: [], livenessState: 'alive', registration: registration(),
  });
  fx['GET /api/memtrace/state'] = () => ({
    running: true, ready: true, degraded: false, reposLoaded: true, reposLoading: false, status: 'query-ready', stopped: false, initializing: false,
    unavailable: false, pid: DAEMON_PID, endpoint: DAEMON, tools: 42, searchToolName: 'find_code', repo_id: 'acme-web', repoCount: REPOS.length,
    reposError: null, lastError: null, retryAt: 0, retryFailures: 0, serverVersion: VERSION, workspaceMode: 'parent', workspaceName: null,
    workspacePath: 'C:\\Projects',
    quarantine: { active: false, storeId: null, reason: null, reasons: [], metrics: null, updatedAt: null, stores: [] },
    registration: registration(), workspaceMismatch: null, repos: repoRows(), idleDetectionReliable: true, idle: false, activeSearches: 0, activeImpactChecks: 0,
    enabled: true, memtraceGovernanceIntakeEnabled: true, expectedMemdbPath: 'C:\\Projects\\.memdb', freshness: freshness(),
    processInfo: { ownerProcessPid: 9120, updatedAt: iso(1), pid: DAEMON_PID, ownedBySpawn: true, status: 'alive', freshness: freshness() },
    spawnEnv: { degraded: false, breakerState: 'closed', consecutiveFailures: 0, retryAfterMs: 0, openedUntil: 0 }, memtraceDegraded: false,
  });
  fx['GET /api/memtrace/config'] = () => ({
    enabled: true, workspaceMode: 'parent', workspaceName: null, workspacePath: 'C:\\Projects', defaultWorkspacePath: 'C:\\Projects', projectsRoot: 'C:\\Projects',
    migration: { localMemdbPath: 'C:\\Projects\\acme-web\\.memdb', parentMemdbPath: 'C:\\Projects\\.memdb', localExists: false, parentExists: true, importAvailable: false },
  });
  fx['GET /api/memtrace/process-info'] = () => ({
    pid: DAEMON_PID, rss: 1288490188, uptime: (60 * 41 + 12) * 60, startedAt: iso(60 * 41 + 12), alive: true, endpoint: DAEMON, workspacePath: 'C:\\Projects', updatedAt: iso(0),
  });
  fx['GET /api/memtrace/recovery-diagnostics'] = () => ({
    portStatus: 'healthy_memtrace', ownerPid: DAEMON_PID, ownerProcessName: 'memtrace', stalePid: false, knownMemtraceChildCount: 2, recoverable: false, refusalReason: null,
    killedProcessTargets: [], runtimeFiles: [], processDetails: { owner: { pid: DAEMON_PID, processName: 'memtrace', path: 'X:\\Profiles\\demo\\.memtrace\\bin\\memtrace.exe', parentPid: 9120, commandLine: 'memtrace serve --port 3030' }, knownChildren: [] },
    health: { state: 'healthy', healthy: true, reason: 'ok' }, lastRecoveryAttempt: null,
  });
  fx['GET /api/memtrace/savings'] = () => ({
    allTime: { costSavedUsd: 1284.6, queriesServed: 9412 }, session: { costSavedUsd: 1019.4, queriesServed: 7480 }, sessionScopeAvailable: true,
    daemonPid: DAEMON_PID, sessionStart: iso(60 * 41 + 12), source: 'session-ledger',
  });
  fx['GET /api/memtrace/db-size'] = () => ({ size: 861290496, status: 'ok', label: '821 MB', path: 'C:\\Projects\\.memdb', updatedAt: iso(0), error: null, intervalMs: 60000, polling: true, quarantine: { active: false } });
  fx['GET /api/memtrace/cleanup-tools'] = { tools: ['clean_episodes', 'clean_stale_records', 'reset_db'], cleanEpisodes: true, cleanStaleRecords: true };
  fx['GET /api/memtrace/logs'] = () => {
    const t = (m, s) => new Date(Date.now() - (m * 60 + s) * 1000).toISOString().slice(11, 19);
    return { lines: [
      `${t(26, 4)} [memtrace] watcher: pocket-notes graph head advanced (4 files, 31 symbols)`,
      `${t(21, 40)} [memtrace] query find_code repo=acme-api q="cursor pagination" 10 results in 41ms`,
      `${t(14, 9)} [memtrace] query get_impact repo=acme-api symbol=RateLimiter.consume 38 nodes in 112ms`,
      `${t(11, 2)} [memtrace] watcher: acme-api graph head advanced (2 files, 17 symbols)`,
      `${t(8, 51)} [memtrace] query recall_decisions repo=acme-api q="rate limit keys" 4 results in 64ms`,
      `${t(5, 33)} [memtrace] embeddings ready: 41 new symbols queued, 0 pending`,
      `${t(3, 14)} [memtrace] watcher: acme-web graph head advanced (5 files, 58 symbols)`,
      `${t(1, 58)} [memtrace] query get_cochange repo=acme-web symbol=useSettingsTheme 6 files in 47ms`,
      `${t(0, 41)} [memtrace] query find_code repo=acme-web q="settings theme toggle" 12 results in 38ms`,
      `${t(0, 12)} [memtrace] fleet: intent published by coordinator-12/s3 (3 symbols, no overlap)`,
    ] };
  };
  // Orbit's system flags: without these the pipeline's Code Impact Check reads "Memtrace is off".
  const prevFlags = fx['GET /api/system-flags'];
  fx['GET /api/system-flags'] = (ctx) => ({
    ...((typeof prevFlags === 'function' ? prevFlags(ctx) : prevFlags) || {}),
    memtraceEnabled: true, memtraceReady: true, memtracePreflightDisabled: false, codeImpactCheckEnabled: true, blastRadiusGuardEnabled: true,
    memtraceFleetObserverEnabled: true, memtraceFleetObserverAvailable: true, memtracePreflightEnvOverride: false, memtraceRailMode: 'nudge',
    autoUpdateMemtrace: true, memtraceCpuGovernorEnabled: true, memtraceDesktopReceiptsEnabled: false, geminiDisabled: false, geminiDisabledReasons: {},
  });

  // Simulated writes: Reindex / Register finish a moment later with the same SSE events the real server sends.
  const finishLater = (event, slug) => setTimeout(() => demo.sse.emit({ type: event, event, slug, phase: 'complete' }), 1600);
  demo.route('POST', /^\/api\/memtrace\/(reindex|register)$/, (ctx) => {
    const slug = (ctx.body && (ctx.body.slug || ctx.body.project)) || 'acme-web';
    finishLater(ctx.match[1] === 'register' ? 'memtrace-registration-progress' : 'memtrace-reindex-progress', slug);
    return { ok: true, started: true };
  });
  demo.route('POST', /^\/api\/memtrace\/(config|projects-root-notice\/dismiss|update|recover|cleanup\/.+)$/, () => ({ ok: true, demo: true }));
  demo.route('PATCH', /^\/api\/settings$/, () => ({ ok: true }));

  // ── pipeline: Code Impact Check on approvals ──────────────────────────────
  const PREFLIGHTS = {
    'acme-api': { risk: 'medium', summary: 'Touches the orders list path: 6 direct callers and one downstream client (acme-web OrderHistory) in the blast radius.',
      likelyFiles: ['src/routes/orders.ts', 'src/services/OrderService.ts', 'src/lib/pagination.ts', 'src/db/queries/orders.ts'],
      likelySymbols: ['listOrders', 'OrderService.list', 'encodeCursor', 'buildOrdersQuery'],
      governingDecisions: [{ title: 'Cursor tokens are opaque base64url; never expose row ids (prompt #71)' }], warnings: [] },
    'acme-web': { risk: 'low', summary: 'Contained to the settings sheet and theme tokens; 3 direct callers.',
      likelyFiles: ['src/components/settings/SettingsSheet.tsx', 'src/lib/theme/tokens.ts'], likelySymbols: ['SettingsSheet', 'resolveThemeTokens', 'useSettingsTheme'],
      governingDecisions: [{ title: 'Components use resolved tokens, no hard-coded hex (prompt #143)' }], warnings: [] },
    'pocket-notes': { risk: 'low', summary: 'Local to the note list screen.', likelyFiles: ['src/screens/NoteListScreen.tsx', 'src/components/SwipeableNoteRow.tsx'],
      likelySymbols: ['NoteListScreen', 'SwipeableNoteRow'], governingDecisions: [], warnings: [] },
  };
  function patchPreflight() {
    try {
      const items = S.queue && S.queue.items;
      if (!Array.isArray(items)) return;
      for (const row of items) {
        if (row && row.status === 'pending_approval' && !row.preflight_json) {
          const p = PREFLIGHTS[row.project] || PREFLIGHTS['acme-web'];
          row.preflight_json = { status: 'ok', repoId: row.project, communities: [], blastRadius: null, impactedFiles: p.likelyFiles, ...p };
        }
      }
    } catch { /* cosmetic */ }
  }
  patchPreflight();
  setInterval(patchPreflight, 2500);

  // ── frame stand-in: the daemon UI as a srcdoc ─────────────────────────────
  // The dashboard's Memtrace mode does `frame.src = 'http://127.0.0.1:3030'`. demo-chrome.js rewrites that to a
  // srcdoc before the browser requests it (src setter, setAttribute and innerHTML), using the page handler below.
  const isDaemon = (raw) => { try { return new URL(String(raw), location.href).origin === DAEMON; } catch { return false; } };
  const onDaemon = (u) => { try { return u.origin === DAEMON; } catch { return false; } };
  demo.page(onDaemon, () => frameHtml());
  // "Open Code Graph" in a project window opens the daemon in a new window; give it the same stand-in.
  try {
    const realOpen = window.open.bind(window);
    window.open = function demoOpen(url, ...rest) {
      if (url && isDaemon(url)) {
        try { const repo = new URL(String(url)).searchParams.get('repo'); if (repo) MT.frame = { ...MT.frame, repo: REPOS.some((r) => r.id === repo) ? repo : 'all', view: 'graph' }; } catch { /* keep frame state */ }
        const w = realOpen('about:blank', ...rest.slice(0, 1));
        try { if (w) { w.document.open(); w.document.write(frameHtml()); w.document.close(); } } catch { /* popup blocked */ }
        return w;
      }
      return realOpen(url, ...rest);
    };
  } catch { /* leave window.open alone */ }

  function frameData() {
    const symbols = []; const edges = [];
    for (const repo of REPOS) {
      for (const [name, kind, file, line, sig] of SYMS[repo.id]) symbols.push({ id: `${repo.id}:${name}`, repo: repo.id, kind, name, file, line, sig });
      for (const rule of EDGES[repo.id]) {
        const [from, to] = rule.split('>');
        for (const callee of to.split(',')) edges.push([`${repo.id}:${from}`, `${repo.id}:${callee}`, null]);
      }
    }
    for (const x of XEDGES) edges.push([x[0], x[1], x[2]]);
    return {
      now: Date.now(), repos: REPOS.map((r) => ({ ...r, headAt: Date.now() - r.headMin * 60000, indexAt: Date.now() - r.indexMin * 60000 })),
      symbols, edges, processes: PROCESSES, communities: COMMUNITIES, cochange: COCHANGE, decisions: DECISIONS, repoDecisions: REPO_DECISIONS,
      fleet: FLEET, lookups: LOOKUPS, version: VERSION, frame: MT.frame,
      totals: { nodes: TOTAL_NODES, edges: TOTAL_EDGES, files: REPOS.reduce((a, r) => a + r.files, 0) },
      impact: { dollars: 1019.4, tokens: 101.9, queries: 7480, deliveredMb: 48.9, sourceMb: 1536, hours: 74, multiple: 31 },
    };
  }

  const FRAME_CSS = `
  :root{--bg:#050908;--panel:#0a1211;--panel2:#0d1716;--line:rgba(130,215,185,.11);--line2:rgba(130,215,185,.2);--tx:#e8f4f0;--mut:#8da39d;--dim:#5c726c;
    --teal:#2dd4bf;--lime:#b5ec4a;--violet:#9b87f5;--pink:#e46bd0;--amber:#f5b942;--red:#f2675c;--blue:#5ab4ff;
    --mono:'Geist Mono','JetBrains Mono',ui-monospace,SFMono-Regular,Consolas,monospace;--sans:'Geist','Inter',system-ui,-apple-system,'Segoe UI',sans-serif}
  *{box-sizing:border-box}
  html,body{height:100%;margin:0;background:var(--bg);color:var(--tx);font:13px/1.5 var(--sans);overflow:hidden}
  body{background:radial-gradient(1100px 520px at 18% -8%,rgba(45,212,191,.09),transparent 60%),radial-gradient(900px 520px at 100% 0%,rgba(181,236,74,.06),transparent 55%),var(--bg)}
  button{font:inherit;color:inherit;cursor:pointer}
  ::-webkit-scrollbar{width:8px;height:8px}::-webkit-scrollbar-thumb{background:rgba(130,215,185,.16);border-radius:8px}::-webkit-scrollbar-track{background:transparent}
  .app{display:flex;flex-direction:column;height:100%}
  .top{height:58px;flex:none;display:flex;align-items:center;gap:10px;padding:0 14px;border-bottom:1px solid var(--line);background:rgba(5,9,8,.78);backdrop-filter:blur(6px)}
  .grow{flex:1}
  .icb{width:34px;height:34px;display:grid;place-items:center;border-radius:50%;border:1px solid var(--line2);background:rgba(255,255,255,.015);color:var(--mut)}
  .icb:hover{color:var(--tx);border-color:rgba(130,215,185,.4)}
  .pill{display:inline-flex;align-items:center;gap:8px;height:36px;padding:0 15px;border-radius:999px;border:1px solid var(--line2);background:rgba(255,255,255,.015);font:700 12.5px var(--mono);letter-spacing:.04em;white-space:nowrap}
  .pill.ready{color:var(--tx)}.pill.ready svg{color:var(--lime)}
  .pill.install{font-size:10.5px;letter-spacing:.14em;color:var(--mut)}
  .pill.live{font:700 13px var(--sans);letter-spacing:0;cursor:pointer}
  .pill.live i{width:9px;height:9px;border-radius:50%;background:var(--teal);box-shadow:0 0 0 0 rgba(45,212,191,.6);animation:pulse 2.2s infinite}
  @keyframes pulse{70%{box-shadow:0 0 0 8px rgba(45,212,191,0)}100%{box-shadow:0 0 0 0 rgba(45,212,191,0)}}
  .tabs{display:flex;gap:4px;padding:4px;border:1px solid var(--line2);border-radius:18px;background:rgba(255,255,255,.012)}
  .tab{display:flex;align-items:center;gap:9px;height:36px;padding:0 14px 0 6px;border:0;border-radius:14px;background:transparent;font-weight:650;font-size:14px;color:var(--mut)}
  .tab .ti{width:28px;height:28px;border-radius:10px;display:grid;place-items:center}
  .tab.on{color:var(--tx);background:rgba(255,255,255,.04)}
  .tab[data-v=graph] .ti{background:rgba(45,212,191,.16);color:var(--teal)}.tab[data-v=fleet] .ti{background:rgba(155,135,245,.16);color:var(--violet)}.tab[data-v=cortex] .ti{background:rgba(228,107,208,.16);color:var(--pink)}
  .body{flex:1;display:flex;min-height:0}
  .side{width:318px;flex:none;border-right:1px solid var(--line);display:flex;flex-direction:column;min-height:0;background:rgba(5,9,8,.4)}
  .sec{padding:16px 16px 6px}
  .lbl{font:700 10px var(--mono);letter-spacing:.17em;text-transform:uppercase;color:var(--teal)}
  .lbl.m{color:var(--dim)}
  .repo{display:flex;align-items:center;gap:10px;padding:9px 10px;margin-top:6px;border:1px solid transparent;border-radius:12px;cursor:pointer}
  .repo:hover{background:rgba(255,255,255,.025)}.repo.on{background:rgba(45,212,191,.07);border-color:rgba(45,212,191,.28)}
  .repo .sw{width:9px;height:9px;border-radius:3px;flex:none}
  .repo b{font-weight:650;font-size:13px}.repo .sub{font:11px var(--mono);color:var(--mut);margin-top:1px}
  .repo .cur{margin-left:auto;font:700 9px var(--mono);letter-spacing:.12em;color:var(--lime);border:1px solid rgba(181,236,74,.3);border-radius:999px;padding:2px 7px}
  .search{margin:8px 16px 0;display:flex;align-items:center;gap:10px;height:42px;padding:0 13px;border:1px solid var(--line2);border-radius:13px;background:rgba(255,255,255,.02)}
  .search:focus-within{border-color:rgba(45,212,191,.55);box-shadow:0 0 0 3px rgba(45,212,191,.09)}
  .search input{flex:1;min-width:0;background:transparent;border:0;outline:0;color:var(--tx);font:13.5px var(--sans)}
  .search input::placeholder{color:var(--dim)}
  .search kbd{font:10px var(--mono);color:var(--dim);border:1px solid var(--line2);border-radius:5px;padding:1px 6px}
  .chips{display:flex;flex-wrap:wrap;gap:6px;padding:10px 16px 6px}
  .chip{height:25px;padding:0 10px;border-radius:999px;border:1px solid var(--line2);background:transparent;font:600 11px var(--mono);color:var(--mut)}
  .chip.on{color:var(--teal);border-color:rgba(45,212,191,.45);background:rgba(45,212,191,.08)}
  .meta{padding:2px 16px 8px;font:11px var(--mono);color:var(--dim);display:flex;gap:8px;white-space:nowrap}
  .results{flex:1;min-height:0;overflow:auto;padding:0 10px 14px}
  .hit{display:block;width:100%;text-align:left;padding:9px 10px;margin:2px 0;border:1px solid transparent;border-radius:12px;background:transparent}
  .hit:hover{background:rgba(255,255,255,.03)}.hit.on{background:rgba(45,212,191,.08);border-color:rgba(45,212,191,.3)}
  .hit .r1{display:flex;align-items:center;gap:8px}.hit .nm{font:650 13px var(--mono);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .hit .nm mark{background:transparent;color:var(--lime)}
  .hit .r2{display:flex;align-items:center;gap:8px;margin-top:3px;font:11px var(--mono);color:var(--dim);white-space:nowrap}
  .hit .path{overflow:hidden;text-overflow:ellipsis;min-width:0}
  .hit .sc{margin-left:auto;display:flex;align-items:center;gap:6px;font:10.5px var(--mono);color:var(--mut);flex:none}
  .bar{display:inline-block;height:4px;border-radius:4px;background:rgba(255,255,255,.07);overflow:hidden;vertical-align:middle}.bar i{display:block;height:100%;border-radius:4px;background:var(--teal)}
  .kind{flex:none;font:700 9px var(--mono);letter-spacing:.08em;text-transform:uppercase;padding:2px 6px;border-radius:6px;border:1px solid}
  .k-component{color:#5eead4;border-color:rgba(94,234,212,.35)}.k-hook{color:var(--violet);border-color:rgba(155,135,245,.4)}.k-function{color:var(--blue);border-color:rgba(90,180,255,.4)}
  .k-class{color:var(--lime);border-color:rgba(181,236,74,.4)}.k-method{color:var(--amber);border-color:rgba(245,185,66,.4)}.k-route{color:var(--pink);border-color:rgba(228,107,208,.4)}.k-test{color:var(--mut);border-color:rgba(141,163,157,.35)}
  .rc{flex:none;width:7px;height:7px;border-radius:2px}
  .main{flex:1;min-width:0;overflow:auto;padding:18px 26px 36px}
  .card{background:linear-gradient(180deg,rgba(255,255,255,.025),rgba(255,255,255,.008));border:1px solid var(--line);border-radius:20px}
  .pad{padding:18px 20px}
  .row{display:flex;align-items:center}
  .h1{font:600 44px/1.06 var(--sans);letter-spacing:-.025em;margin:6px 0 10px}
  .lead{color:var(--mut);max-width:680px;font-size:14.5px;line-height:1.6}
  .kpis{display:grid;grid-template-columns:repeat(6,1fr);gap:10px;margin:12px 0}
  .kpi{padding:10px 14px;border-radius:14px;border:1px solid var(--line);background:rgba(255,255,255,.015)}
  .kpi .v{font:600 25px/1.05 var(--mono);letter-spacing:-.02em;margin-top:6px}.kpi .s{font:10.5px var(--mono);color:var(--dim);margin-top:3px}
  .stab{display:flex;gap:6px;margin:10px 0 12px;border-bottom:1px solid var(--line)}
  .stab button{height:36px;padding:0 14px;border:0;border-bottom:2px solid transparent;background:transparent;font-weight:650;color:var(--mut);margin-bottom:-1px}
  .stab button.on{color:var(--tx);border-bottom-color:var(--teal)}
  .stab button span{font:11px var(--mono);color:var(--dim);margin-left:6px}
  .risk{font:800 10.5px var(--mono);letter-spacing:.12em;padding:4px 10px;border-radius:999px;border:1px solid}
  .risk.high{color:var(--red);border-color:rgba(242,103,92,.5);background:rgba(242,103,92,.08)}.risk.medium{color:var(--amber);border-color:rgba(245,185,66,.5);background:rgba(245,185,66,.08)}.risk.low{color:var(--lime);border-color:rgba(181,236,74,.45);background:rgba(181,236,74,.07)}
  .sig{font:12px/1.5 var(--mono);color:#b9ccc6;background:rgba(0,0,0,.28);border:1px solid var(--line);border-radius:11px;padding:7px 13px;margin-top:9px;overflow:auto;white-space:nowrap}
  .sig em{font-style:normal;color:var(--teal)}
  .grid2{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:12px}
  .ilist{max-height:372px;overflow:auto;padding:2px 8px 10px}
  .ig{font:700 10px var(--mono);letter-spacing:.14em;color:var(--dim);padding:12px 10px 6px;display:flex;gap:8px;align-items:center}
  .ig b{color:var(--tx);font-weight:700}
  .ir{display:flex;align-items:center;gap:9px;padding:6px 10px;border-radius:9px;cursor:pointer}.ir:hover{background:rgba(255,255,255,.035)}
  .ir .n{font:600 12px var(--mono);white-space:nowrap}.ir .f{font:10.5px var(--mono);color:var(--dim);margin-left:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:46%}
  .tag{white-space:nowrap;flex:none;font:700 9px var(--mono);letter-spacing:.08em;padding:1px 6px;border-radius:5px;border:1px solid var(--line2);color:var(--mut);text-transform:uppercase}
  .tag.x{color:var(--amber);border-color:rgba(245,185,66,.4)}.tag.t{color:var(--mut)}
  .procs{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
  .proc{padding:7px 12px;border:1px solid var(--line2);border-radius:12px;font:600 12px var(--mono);background:rgba(255,255,255,.015)}.proc small{display:block;color:var(--dim);font-weight:500;font-size:10.5px;margin-top:2px}
  table{width:100%;border-collapse:collapse}th{font:700 10px var(--mono);letter-spacing:.14em;color:var(--dim);text-align:left;padding:10px 14px;text-transform:uppercase;border-bottom:1px solid var(--line)}
  td{padding:11px 14px;border-bottom:1px solid var(--line);font:12.5px var(--mono);vertical-align:middle}tr:last-child td{border-bottom:0}
  .pbar{display:flex;align-items:center;gap:10px;min-width:170px}.pbar .bar{width:110px;height:6px}.pbar b{font-weight:700;min-width:36px}
  .dec{padding:16px 18px;border-radius:16px;border:1px solid var(--line);background:rgba(255,255,255,.015);margin-bottom:12px}
  .dec h4{margin:0 0 6px;font:650 15px var(--sans)}.dec p{margin:0;color:var(--mut);font-size:13px;line-height:1.6}
  .dec .src{display:flex;gap:10px;align-items:center;margin-top:12px;font:11px var(--mono);color:var(--dim);flex-wrap:wrap}
  .dec .src b{color:var(--pink);font-weight:650}
  .cat{font:700 9.5px var(--mono);letter-spacing:.1em;text-transform:uppercase;padding:2px 8px;border-radius:999px;border:1px solid var(--line2);color:var(--mut)}
  .cols{display:grid;grid-template-columns:1fr 1fr;gap:14px}
  .eyebrow{font:700 10px var(--mono);letter-spacing:.17em;text-transform:uppercase;color:var(--teal)}
  .seg{display:inline-flex;gap:4px;padding:4px;border:1px solid var(--line2);border-radius:14px}.seg button{height:34px;padding:0 14px;border:0;border-radius:10px;background:transparent;font:700 11px var(--mono);letter-spacing:.12em;color:var(--mut)}.seg button.on{background:rgba(45,212,191,.1);color:var(--teal)}
  .impact{padding:26px 28px;border-radius:24px;border:1px solid rgba(181,236,74,.16);background:radial-gradient(700px 240px at 8% 0%,rgba(181,236,74,.1),transparent 65%),linear-gradient(180deg,rgba(255,255,255,.02),rgba(255,255,255,.005));display:grid;grid-template-columns:minmax(300px,.8fr) 1fr;gap:34px;margin-top:22px}
  .big{font:600 92px/1 var(--sans);letter-spacing:-.045em;color:var(--lime);margin:10px 0 6px;font-variant-numeric:tabular-nums}
  .track{height:12px;border-radius:12px;background:rgba(255,255,255,.07);overflow:hidden;margin:12px 0}.track i{display:block;height:100%;width:3.2%;border-radius:12px;background:linear-gradient(90deg,var(--teal),#7ff0e0)}
  .trio{display:grid;grid-template-columns:1.1fr .8fr 1fr;gap:14px;margin-top:16px}
  .num{font:600 70px/1 var(--sans);letter-spacing:-.04em;margin:12px 0 10px}.num.lime{color:var(--lime);font-size:52px}
  .rate{display:flex;justify-content:space-between;align-items:center;padding:12px 14px;border:1px solid var(--line);border-radius:12px;font-size:12px;color:var(--mut);margin-top:8px}.rate b{color:var(--tx);font:700 12px var(--mono)}
  .ovr{display:grid;grid-template-columns:1.5fr 1fr;gap:14px}
  .hub{display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:12px;cursor:pointer}.hub:hover{background:rgba(255,255,255,.035)}
  .hub .d{margin-left:auto;font:11px var(--mono);color:var(--dim)}
  .comm{display:inline-flex;align-items:center;gap:8px;margin:4px 6px 4px 0;padding:6px 11px;border-radius:999px;border:1px solid var(--line2);font:600 11.5px var(--mono);color:var(--mut)}.comm b{color:var(--tx)}
  .empty{display:grid;place-items:center;height:140px;color:var(--dim);font:12px var(--mono)}
  svg text{font-family:var(--mono)}
  .lbtn{background:transparent;border:0;color:var(--teal);font:700 11px var(--mono);letter-spacing:.1em;padding:0}
  .ep{display:grid;grid-template-columns:30px 1fr auto auto;gap:12px;align-items:center;padding:12px 4px;border-bottom:1px solid var(--line)}.ep:last-child{border-bottom:0}
  .state{font:700 9.5px var(--mono);letter-spacing:.1em;text-transform:uppercase;padding:3px 9px;border-radius:999px;border:1px solid}
  .state.editing{color:var(--teal);border-color:rgba(45,212,191,.45);background:rgba(45,212,191,.07)}.state.testing{color:var(--violet);border-color:rgba(155,135,245,.5);background:rgba(155,135,245,.07)}
  .state.shipped{color:var(--lime);border-color:rgba(181,236,74,.4)}.state.partial{color:var(--amber);border-color:rgba(245,185,66,.45)}
  @media (max-width:1180px){.side{width:290px}.kpis{grid-template-columns:repeat(3,1fr)}.grid2,.trio,.impact,.ovr,.cols{grid-template-columns:1fr}.h1{font-size:40px}.big{font-size:70px}}
  `;

  // Runs INSIDE the srcdoc (serialised with Function#toString): no outer-scope references allowed.
  function frameMain(D) {
    const $ = (s, r) => (r || document).querySelector(s);
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const fmt = (n) => Number(n).toLocaleString('en-US');
    const ago = (t) => { const m = Math.max(0, Math.round((D.now - t) / 60000)); return m < 1 ? 'just now' : m < 60 ? m + 'm ago' : m < 1440 ? Math.round(m / 60) + 'h ago' : Math.round(m / 1440) + 'd ago'; };
    const st = D.frame;
    const persist = () => { try { parent.__demo.state.memtrace.frame = st; } catch (e) { /* standalone */ } };
    const byId = new Map(D.symbols.map((s) => [s.id, s]));
    const repoBy = new Map(D.repos.map((r) => [r.id, r]));
    const fwd = new Map(); const rev = new Map(); const xl = new Map();
    for (const [a, b, x] of D.edges) {
      if (!fwd.has(a)) fwd.set(a, []); fwd.get(a).push(b);
      if (!rev.has(b)) rev.set(b, []); rev.get(b).push(a);
      if (x) xl.set(a + '>' + b, x);
    }
    const ICON = {
      check: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12.5l3 3 5-6"/></svg>',
      gh: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 19c-4 1.3-4-2-6-2.5M15 21v-3.2a2.8 2.8 0 0 0-.8-2.2c2.7-.3 5.5-1.3 5.5-6a4.7 4.7 0 0 0-1.3-3.2 4.4 4.4 0 0 0-.1-3.2s-1-.3-3.3 1.3a11.4 11.4 0 0 0-6 0C6.7 2.9 5.7 3.2 5.7 3.2a4.4 4.4 0 0 0-.1 3.2A4.7 4.7 0 0 0 4.3 9.6c0 4.6 2.8 5.7 5.5 6a2.8 2.8 0 0 0-.8 2.2V21"/></svg>',
      ext: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
      graph: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.2"/><circle cx="18" cy="6" r="2.2"/><circle cx="12" cy="18" r="2.2"/><path d="M7.7 7.4l3 8.6M16.3 7.4l-3 8.6M8.2 6h7.6"/></svg>',
      fleet: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="5" rx="1.2"/><rect x="3" y="16" width="6" height="5" rx="1.2"/><rect x="15" y="16" width="6" height="5" rx="1.2"/><path d="M12 8v4M6 16v-4h12v4"/></svg>',
      cortex: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v10M8 10c2-1 6-1 8 0M8 14c2 1 6 1 8 0"/></svg>',
      refresh: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/></svg>',
      sun: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
      chev: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
      search: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--dim)" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
    };
    const KC = { component: '#5eead4', hook: '#9b87f5', function: '#5ab4ff', class: '#b5ec4a', method: '#f5b942', route: '#e46bd0', test: '#8da39d' };

    // ── graph maths ────────────────────────────────────────────────────────
    function impactOf(id) {
      const depth = new Map([[id, 0]]); const parent = new Map(); const levels = [[id], [], [], [], [], []];
      let frontier = [id];
      for (let d = 1; d <= 5 && frontier.length; d++) {
        const next = [];
        for (const n of frontier) for (const c of (rev.get(n) || [])) if (!depth.has(c)) { depth.set(c, d); parent.set(c, n); next.push(c); levels[d].push(c); }
        frontier = next;
      }
      const all = [...depth.keys()].filter((k) => k !== id);
      const repos = new Set(all.map((k) => byId.get(k).repo)); repos.add(byId.get(id).repo);
      const tests = all.filter((k) => byId.get(k).kind === 'test');
      const cross = all.filter((k) => byId.get(k).repo !== byId.get(id).repo);
      return { depth, parent, levels, all, repos, tests, cross };
    }
    const riskOf = (imp) => { const d1 = imp.levels[1].filter((k) => byId.get(k).kind !== 'test').length; return d1 >= 5 || imp.cross.length >= 3 ? 'high' : d1 >= 3 ? 'medium' : 'low'; };
    const procsOf = (id, imp) => D.processes.filter((p) => p.steps.includes(id) || p.steps.some((s) => imp.depth.has(s)));
    const hl = (name, q) => { if (!q) return esc(name); const i = name.toLowerCase().indexOf(q.toLowerCase()); return i < 0 ? esc(name) : esc(name.slice(0, i)) + '<mark>' + esc(name.slice(i, i + q.length)) + '</mark>' + esc(name.slice(i + q.length)); };
    const degree = (id) => (fwd.get(id) || []).length + (rev.get(id) || []).length;
    function search(q, repo, kind) {
      const terms = q.toLowerCase().split(/[\s._/-]+/).filter(Boolean);
      const out = [];
      for (const s of D.symbols) {
        if (repo !== 'all' && s.repo !== repo) continue;
        if (kind !== 'all' && s.kind !== kind) continue;
        let score = 0;
        if (!terms.length) score = 0.4 + Math.min(0.5, degree(s.id) / 12);
        else {
          const hay = (s.name + ' ' + s.file).toLowerCase(); const nm = s.name.toLowerCase();
          let hit = 0;
          for (const t of terms) { if (nm.startsWith(t)) hit += 1; else if (nm.includes(t)) hit += 0.8; else if (hay.includes(t)) hit += 0.45; else if (s.sig.toLowerCase().includes(t)) hit += 0.25; }
          if (!hit) continue;
          score = Math.min(0.99, 0.28 + 0.62 * (hit / terms.length) + (nm === terms.join('') ? 0.1 : 0) + Math.min(0.06, degree(s.id) / 100));
        }
        out.push({ s, score });
      }
      return out.sort((a, b) => b.score - a.score || a.s.name.length - b.s.name.length);
    }

    // ── chrome ──────────────────────────────────────────────────────────────
    const top = () => `<header class="top">
      <button class="icb" title="Collapse">${ICON.chev}</button>
      <span class="pill ready">${ICON.check}History Ready</span><span class="grow"></span>
      <span class="pill install">${ICON.gh}INSTALL APP ${ICON.ext}</span>
      <span class="pill live" data-v="activity"><i></i>Live</span>
      <nav class="tabs">${[['graph', 'Graph'], ['fleet', 'Fleet'], ['cortex', 'Cortex']].map(([v, l]) => `<button class="tab ${st.view === v ? 'on' : ''}" data-v="${v}"><span class="ti">${ICON[v]}</span>${l}</button>`).join('')}</nav>
      <button class="icb">${ICON.refresh}</button><button class="icb">${ICON.sun}</button></header>`;

    function mount() {
      document.body.innerHTML = `<div class="app">${top()}<div class="body" id="body"></div></div>`;
      document.querySelectorAll('[data-v]').forEach((b) => b.addEventListener('click', () => api.view(b.dataset.v)));
      renderBody();
    }
    function renderBody() {
      const body = $('#body');
      document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.dataset.v === st.view));
      if (st.view === 'graph') {
        if (!$('#side')) body.innerHTML = '<aside class="side" id="side"></aside><main class="main" id="main"></main>';
        renderSide(); renderMain();
      } else {
        body.innerHTML = '<main class="main" id="main"></main>';
        ({ fleet: renderFleet, cortex: renderCortex, activity: renderActivity }[st.view] || renderFleet)();
      }
      persist();
    }

    // ── graph view: sidebar ─────────────────────────────────────────────────
    function renderSide() {
      const side = $('#side');
      const kinds = ['all', 'function', 'component', 'hook', 'class', 'method', 'route'];
      side.innerHTML = `<div class="sec"><div class="lbl">Indexed repositories</div>
        <div class="repo ${st.repo === 'all' ? 'on' : ''}" data-r="all"><span class="sw" style="background:linear-gradient(135deg,#38bdf8,#fbbf24,#34d399)"></span><div><b>All repositories</b><div class="sub">${fmt(D.totals.nodes)} nodes &middot; ${fmt(D.totals.edges)} edges</div></div></div>
        ${D.repos.map((r) => `<div class="repo ${st.repo === r.id ? 'on' : ''}" data-r="${r.id}"><span class="sw" style="background:${r.color}"></span><div><b>${esc(r.name)}</b><div class="sub">${fmt(r.nodes)} nodes &middot; ${fmt(r.edges)} edges</div></div><span class="cur" title="graph head ${ago(r.headAt)}">CURRENT</span></div>`).join('')}</div>
        <div class="sec" style="padding-bottom:0"><div class="lbl">Search the graph</div></div>
        <label class="search">${ICON.search}<input id="q" placeholder="Symbol, file path, or a question in plain English" autocomplete="off" spellcheck="false" value="${esc(st.q)}"><kbd>/</kbd></label>
        <div class="chips">${kinds.map((k) => `<button class="chip ${st.kind === k ? 'on' : ''}" data-k="${k}">${k}</button>`).join('')}</div>
        <div class="meta" id="smeta"></div><div class="results" id="results"></div>`;
      side.querySelectorAll('[data-r]').forEach((e) => e.addEventListener('click', () => { st.repo = e.dataset.r; renderSide(); persist(); }));
      side.querySelectorAll('[data-k]').forEach((e) => e.addEventListener('click', () => { st.kind = e.dataset.k; renderSide(); persist(); }));
      $('#q').addEventListener('input', (e) => { st.q = e.target.value; renderResults(); persist(); });
      renderResults();
    }
    let lastMs = 38;
    function renderResults() {
      const hits = search(st.q, st.repo, st.kind); lastMs = 18 + ((st.q.length * 7) % 29) + hits.length % 5;
      $('#smeta').innerHTML = `<span>${hits.length} result${hits.length === 1 ? '' : 's'}</span><span>&middot;</span><span>${lastMs} ms</span><span>&middot;</span><span>hybrid</span>`;
      $('#results').innerHTML = hits.length ? hits.slice(0, 40).map(({ s, score }) => `<button class="hit ${st.sel === s.id ? 'on' : ''}" data-id="${esc(s.id)}">
        <div class="r1"><span class="rc" style="background:${repoBy.get(s.repo).color}"></span><span class="nm">${hl(s.name, (st.q.split(/\s+/).filter(Boolean)[0]) || '')}</span><span class="kind k-${s.kind}">${s.kind}</span></div>
        <div class="r2"><span class="path">${esc(s.file)}:${s.line}</span><span class="sc"><span class="bar" style="width:46px"><i style="width:${Math.round(score * 100)}%"></i></span>${score.toFixed(2)}</span></div></button>`).join('')
        : '<div class="empty">No symbols match this query.</div>';
      document.querySelectorAll('#results .hit').forEach((e) => e.addEventListener('click', () => api.select(e.dataset.id)));
    }

    // ── graph view: main ────────────────────────────────────────────────────
    function renderMain() { if (st.sel && byId.has(st.sel)) renderDetail(st.sel); else renderOverview(); }

    function renderOverview() {
      const main = $('#main');
      const hubs = D.symbols.filter((s) => s.kind !== 'test' && (st.repo === 'all' || s.repo === st.repo)).sort((a, b) => degree(b.id) - degree(a.id)).slice(0, 8);
      const comms = Object.entries(D.communities).filter(([r]) => st.repo === 'all' || r === st.repo);
      main.innerHTML = `<div class="eyebrow">Code graph</div><div class="h1">Everything your agents can ask about.</div>
        <p class="lead">Memtrace keeps a live graph of every symbol, call and import across your projects, plus the history and decisions behind them. Search on the left, or pick a hub to see its blast radius.</p>
        <div class="kpis" style="grid-template-columns:repeat(4,1fr)">
          <div class="kpi"><div class="lbl m">Nodes</div><div class="v">${fmt(D.totals.nodes)}</div><div class="s">symbols, files, modules</div></div>
          <div class="kpi"><div class="lbl m">Edges</div><div class="v">${fmt(D.totals.edges)}</div><div class="s">calls, imports, types</div></div>
          <div class="kpi"><div class="lbl m">Files</div><div class="v">${fmt(D.totals.files)}</div><div class="s">across ${D.repos.length} repositories</div></div>
          <div class="kpi"><div class="lbl m">Graph head</div><div class="v" style="color:var(--lime)">${ago(Math.max(...D.repos.map((r) => r.headAt)))}</div><div class="s">watching the working tree</div></div></div>
        <div class="ovr"><div class="card pad" style="padding:14px 14px 8px"><div class="row" style="justify-content:space-between;padding:0 6px"><span class="lbl">Constellation</span><span class="lbl m">${D.symbols.length} of ${fmt(D.totals.nodes)} nodes shown</span></div><svg id="const" viewBox="0 0 860 400" style="width:100%;display:block"></svg></div>
        <div class="card pad"><div class="lbl">Most connected</div><div style="margin-top:8px">${hubs.map((s) => `<div class="hub" data-id="${esc(s.id)}"><span class="rc" style="background:${repoBy.get(s.repo).color}"></span><span style="font:600 12.5px var(--mono)">${esc(s.name)}</span><span class="kind k-${s.kind}">${s.kind}</span><span class="d">${degree(s.id)} links</span></div>`).join('')}</div></div></div>
        <div class="card pad" style="margin-top:14px"><div class="lbl">Communities</div><div style="margin-top:8px">${comms.map(([r, list]) => list.map(([n, c]) => `<span class="comm"><i class="rc" style="background:${repoBy.get(r).color}"></i>${esc(n)} <b>${c}</b></span>`).join('')).join('')}</div></div>`;
      main.querySelectorAll('.hub').forEach((e) => e.addEventListener('click', () => api.select(e.dataset.id)));
      drawConstellation();
    }

    function drawConstellation() {
      const svg = $('#const'); if (!svg) return;
      const centers = { 'acme-web': [225, 205, 168], 'acme-api': [575, 130, 128], 'pocket-notes': [655, 305, 96] };
      let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
      const pos = new Map(); const per = {}; const ghost = [];
      D.symbols.forEach((s) => { per[s.repo] = (per[s.repo] || 0) + 1; const i = per[s.repo]; const [cx, cy, R] = centers[s.repo]; const a = i * 2.39996; const r = R * Math.sqrt(i / (SYMN[s.repo] + 1)); pos.set(s.id, [cx + Math.cos(a) * r * 1.3, cy + Math.sin(a) * r * 0.9]); });
      let h = '<defs><radialGradient id="gl"><stop offset="0" stop-color="#2dd4bf" stop-opacity=".2"/><stop offset="1" stop-color="#2dd4bf" stop-opacity="0"/></radialGradient></defs>';
      for (const [r, [cx, cy, R]] of Object.entries(centers)) {
        h += `<ellipse cx="${cx}" cy="${cy}" rx="${R * 1.5}" ry="${R * 1.12}" fill="url(#gl)" opacity=".75"/><text x="${cx}" y="${cy - R * 1.02 - 8}" text-anchor="middle" font-size="10" letter-spacing="2.4" fill="${repoBy.get(r).color}" opacity=".9">${r.toUpperCase()}</text>`;
        const n = Math.round(repoBy.get(r).nodes / 20); const mine = D.symbols.filter((s) => s.repo === r);
        for (let k = 0; k < n; k++) { const a = rnd() * 6.283; const rr = R * Math.pow(rnd(), 0.62); const x = cx + Math.cos(a) * rr * 1.38, y = cy + Math.sin(a) * rr * 0.98; const t = pos.get(mine[Math.floor(rnd() * mine.length)].id); if (k % 3 === 0) h += `<line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${t[0].toFixed(1)}" y2="${t[1].toFixed(1)}" stroke="#6fd9c4" stroke-opacity=".07" stroke-width=".7"/>`; ghost.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(0.9 + rnd() * 1.1).toFixed(1)}" fill="#7ee0cd" fill-opacity="${(0.18 + rnd() * 0.3).toFixed(2)}"/>`); }
      }
      const xs = new Set(D.edges.filter((e) => e[2]).map((e) => e[0] + '>' + e[1]));
      for (const [a, b] of D.edges) { const p = pos.get(a), q = pos.get(b); if (!p || !q) continue; const x = xs.has(a + '>' + b); h += `<line x1="${p[0].toFixed(1)}" y1="${p[1].toFixed(1)}" x2="${q[0].toFixed(1)}" y2="${q[1].toFixed(1)}" stroke="${x ? '#f5b942' : '#6fd9c4'}" stroke-opacity="${x ? .6 : .3}" stroke-width="${x ? 1.3 : .9}"${x ? ' stroke-dasharray="5 4"' : ''}/>`; }
      h += ghost.join('');
      D.symbols.forEach((s, i) => { const p = pos.get(s.id); const r = 3 + Math.min(5, degree(s.id) * 0.75); h += `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${r}" fill="${KC[s.kind]}" fill-opacity=".95"><animate attributeName="opacity" values="1;.5;1" dur="${3 + (i % 5)}s" begin="${(i % 7) * 0.4}s" repeatCount="indefinite"/></circle>`; });
      svg.innerHTML = h;
    }
    const SYMN = {}; D.symbols.forEach((s) => { SYMN[s.repo] = (SYMN[s.repo] || 0) + 1; });

    function layout(id, imp) {
      const W = 700, H = 420, cx = W / 2, cy = H / 2 + 2; const radius = [0, 92, 150, 196]; const ang = new Map([[id, 0]]); const pts = new Map([[id, [cx, cy]]]);
      for (let d = 1; d <= 3; d++) {
        const list = imp.levels[d]; if (!list.length) continue;
        const targets = list.map((n) => { const p = imp.parent.get(n); return { n, t: d === 1 ? 0 : (ang.get(p) || 0) }; });
        if (d === 1) { targets.sort((a, b) => (byId.get(a.n).repo + a.n < byId.get(b.n).repo + b.n ? -1 : 1)); }
        else targets.sort((a, b) => a.t - b.t);
        const m = targets.length; let best = 0, bestCost = Infinity;
        if (d === 1) { best = -Math.PI / 2 - Math.PI / m; }
        else for (let k = 0; k < 72; k++) { const off = (k / 72) * 2 * Math.PI; let cost = 0; targets.forEach((t, i) => { let diff = off + (i * 2 * Math.PI) / m - t.t; diff = Math.atan2(Math.sin(diff), Math.cos(diff)); cost += diff * diff; }); if (cost < bestCost) { bestCost = cost; best = off; } }
        targets.forEach((t, i) => { const a = best + (i * 2 * Math.PI) / m; ang.set(t.n, a); pts.set(t.n, [cx + Math.cos(a) * radius[d] * 1.46, cy + Math.sin(a) * radius[d] * 0.98]); });
      }
      return { pts, W, H, cx, cy, radius };
    }

    function graphSvg(id, imp) {
      const { pts, W, H, cx, cy, radius } = layout(id, imp); const risk = riskOf(imp);
      const shown = new Set(pts.keys()); let edges = '', dots = '', nodes = '', labels = '';
      let k = 0;
      for (const n of shown) {
        if (n === id) continue;
        for (const c of (fwd.get(n) || [])) {
          if (!shown.has(c) || imp.depth.get(c) !== imp.depth.get(n) - 1) continue;
          const [x1, y1] = pts.get(n), [x2, y2] = pts.get(c); const mx = (x1 + x2) / 2 + (y2 - y1) * 0.06, my = (y1 + y2) / 2 - (x2 - x1) * 0.06;
          const x = xl.get(n + '>' + c); const col = x ? '#f5b942' : imp.depth.get(n) === 1 ? '#2dd4bf' : imp.depth.get(n) === 2 ? '#5ab4ff' : '#9b87f5';
          const path = `M${x1.toFixed(1)} ${y1.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
          edges += `<path d="${path}" fill="none" stroke="${col}" stroke-opacity=".38" stroke-width="1.3"${x ? ' stroke-dasharray="5 4"' : ''}/>`;
          dots += `<circle r="2.6" fill="${col}"><animateMotion dur="${(2.6 + (k % 5) * 0.45).toFixed(2)}s" begin="${((k * 0.37) % 3).toFixed(2)}s" repeatCount="indefinite" path="${path}"/></circle>`; k++;
        }
      }
      for (const [n, [x, y]] of pts) {
        const s = byId.get(n); const d = imp.depth.get(n); const col = n === id ? '#b5ec4a' : s.repo !== byId.get(id).repo ? '#f5b942' : d === 1 ? '#2dd4bf' : d === 2 ? '#5ab4ff' : '#9b87f5';
        if (n === id) nodes += `<circle cx="${x}" cy="${y}" r="17" fill="#b5ec4a" fill-opacity=".14"/><circle cx="${x}" cy="${y}" r="9" fill="#b5ec4a"/><circle cx="${x}" cy="${y}" r="3.2" fill="#0a1211"/>`;
        else nodes += `<g class="gn" data-id="${esc(n)}" style="cursor:pointer"><circle cx="${x}" cy="${y}" r="${s.kind === 'test' ? 4.5 : 6.2}" fill="#0a1211" stroke="${col}" stroke-width="2"/>${s.kind === 'test' ? '' : `<circle cx="${x}" cy="${y}" r="2.2" fill="${col}"/>`}</g>`;
        const left = x < cx - 6; const lx = n === id ? x : x + (left ? -12 : 12); const ly = n === id ? y + 32 : y + 3.5;
        const nm = s.name.length > 24 ? s.name.slice(0, 23) + '\u2026' : s.name;
        labels += `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${n === id ? 'middle' : left ? 'end' : 'start'}" font-size="${n === id ? 14 : 11.5}" font-weight="${n === id ? 700 : 500}" fill="${n === id ? '#e8f4f0' : '#b5c9c2'}" stroke="#070d0c" stroke-width="3" paint-order="stroke">${esc(nm)}</text>`;
      }
      const rings = [1, 2, 3].map((d) => imp.levels[d].length ? `<ellipse cx="${cx}" cy="${cy}" rx="${radius[d] * 1.46}" ry="${radius[d] * 0.98}" fill="none" stroke="#7ee0cd" stroke-opacity=".12" stroke-dasharray="3 6"/>` : '').join('');
      const ripple = [0, 1.4, 2.8].map((b) => `<circle cx="${cx}" cy="${cy}" r="12" fill="none" stroke="#b5ec4a" stroke-width="1.4"><animate attributeName="r" from="12" to="230" dur="4.2s" begin="${b}s" repeatCount="indefinite"/><animate attributeName="stroke-opacity" from=".5" to="0" dur="4.2s" begin="${b}s" repeatCount="indefinite"/></circle>`).join('');
      return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;display:block"><defs><radialGradient id="cg"><stop offset="0" stop-color="#b5ec4a" stop-opacity=".16"/><stop offset="1" stop-color="#b5ec4a" stop-opacity="0"/></radialGradient></defs>
        <ellipse cx="${cx}" cy="${cy}" rx="300" ry="195" fill="url(#cg)"/>${rings}${ripple}${edges}${dots}${nodes}${labels}</svg>`;
    }

    function renderDetail(id) {
      const s = byId.get(id); const imp = impactOf(id); const risk = riskOf(imp); const repo = repoBy.get(s.repo);
      const callers = rev.get(id) || [], callees = fwd.get(id) || []; const procs = procsOf(id, imp);
      const co = D.cochange[id] || deriveCochange(s); const dec = D.decisions[id] || deriveDecisions(s);
      const main = $('#main');
      const tabs = [['impact', 'Blast radius', imp.all.length], ['calls', 'Callers and callees', callers.length + callees.length], ['cochange', 'Co-change', co.length], ['decisions', 'Decisions', dec.length]];
      main.innerHTML = `<div class="row" style="gap:10px;font:11.5px var(--mono);color:var(--dim)"><span class="rc" style="background:${repo.color}"></span>${esc(repo.name)} <span>/</span> ${esc(s.file)}:${s.line}</div>
        <div class="row" style="gap:14px;margin-top:6px;flex-wrap:wrap"><span class="kind k-${s.kind}" style="font-size:10.5px;padding:3px 9px">${s.kind}</span><span style="font:650 28px var(--mono);letter-spacing:-.02em">${esc(s.name)}</span><span class="grow"></span><span class="risk ${risk}">${risk.toUpperCase()} RISK</span></div>
        <div class="sig">${esc(s.sig)}</div>
        <div class="kpis"><div class="kpi"><div class="lbl m">Direct callers</div><div class="v">${imp.levels[1].length}</div><div class="s">depth 1</div></div>
          <div class="kpi"><div class="lbl m">Transitive</div><div class="v">${imp.all.length}</div><div class="s">${imp.levels.slice(1).filter((l) => l.length).length} levels deep</div></div>
          <div class="kpi"><div class="lbl m">Processes</div><div class="v">${procs.length}</div><div class="s">execution flows</div></div>
          <div class="kpi"><div class="lbl m">Repositories</div><div class="v">${imp.repos.size}</div><div class="s">${imp.cross.length} cross-repo</div></div>
          <div class="kpi"><div class="lbl m">Tests</div><div class="v">${imp.tests.length}</div><div class="s">in the radius</div></div>
          <div class="kpi"><div class="lbl m">Co-change</div><div class="v">${co.length}</div><div class="s">files</div></div></div>
        <div class="stab" id="stab">${tabs.map(([k, l, n]) => `<button data-t="${k}" class="${st.tab === k ? 'on' : ''}">${l}<span>${n}</span></button>`).join('')}</div><div id="pane"></div>`;
      main.querySelectorAll('#stab button').forEach((b) => b.addEventListener('click', () => api.tab(b.dataset.t)));
      const pane = $('#pane');
      if (st.tab === 'impact') {
        const grp = (d, title) => imp.levels[d].length ? `<div class="ig"><b>${title}</b> ${imp.levels[d].length}</div>` + imp.levels[d].map((n) => { const t = byId.get(n); return `<div class="ir" data-id="${esc(n)}"><span class="rc" style="background:${KC[t.kind]}"></span><span class="n">${esc(t.name)}</span>${t.repo !== s.repo ? '<span class="tag x">' + esc(t.repo.replace('acme-', '')) + '</span>' : ''}${t.kind === 'test' ? '<span class="tag t">test</span>' : ''}<span class="f">${esc(t.file)}</span></div>`; }).join('') : '';
        pane.innerHTML = `<div class="grid2"><div class="card" style="padding:8px 8px 4px"><div class="row" style="justify-content:space-between;padding:10px 14px 0"><span class="lbl">What would this change break?</span><span class="row" style="gap:12px;font:10.5px var(--mono);color:var(--dim)"><span><i class="rc" style="display:inline-block;background:#2dd4bf"></i> direct</span><span><i class="rc" style="display:inline-block;background:#5ab4ff"></i> depth 2</span><span><i class="rc" style="display:inline-block;background:#9b87f5"></i> depth 3</span><span><i class="rc" style="display:inline-block;background:#f5b942"></i> other repo</span></span></div>${graphSvg(id, imp)}</div>
          <div class="card"><div class="lbl" style="padding:16px 18px 0">Impact by depth</div><div class="ilist">${grp(1, 'DEPTH 1 &middot; DIRECT')}${grp(2, 'DEPTH 2')}${grp(3, 'DEPTH 3')}${imp.levels[4].length ? grp(4, 'DEPTH 4') : ''}</div></div></div>
          <div class="cols" style="margin-top:14px"><div class="card pad"><div class="lbl">Processes affected</div><div class="procs">${procs.map((p) => `<span class="proc">${esc(p.name)}<small>${esc(p.repo)} &middot; ${p.steps.length} steps</small></span>`).join('') || '<span class="empty" style="height:40px">No traced processes</span>'}</div></div>
          <div class="card pad"><div class="lbl">Tests to run</div><div class="procs">${imp.tests.map((n) => `<span class="proc">${esc(byId.get(n).name)}<small>${esc(byId.get(n).file)}</small></span>`).join('') || '<span class="empty" style="height:40px">No tests in the blast radius</span>'}</div><div class="row" style="gap:8px;margin-top:14px;font:11.5px var(--mono);color:var(--mut)"><span class="rc" style="background:var(--lime)"></span>Parallel guard: no overlap with 4 running prompts</div></div></div>`;
        pane.querySelectorAll('.ir,.gn').forEach((e) => e.addEventListener('click', () => api.select(e.dataset.id)));
      } else if (st.tab === 'calls') {
        const list = (ids, title) => `<div class="card pad"><div class="lbl">${title} <span style="color:var(--dim)">${ids.length}</span></div><div style="margin-top:6px">${ids.map((n) => { const t = byId.get(n); const x = xl.get(n + '>' + id) || xl.get(id + '>' + n); return `<div class="ir" data-id="${esc(n)}"><span class="rc" style="background:${KC[t.kind]}"></span><span class="n">${esc(t.name)}</span>${x ? '<span class="tag x">' + esc(x) + '</span>' : ''}<span class="f">${esc(t.file)}:${t.line}</span></div>`; }).join('') || '<div class="empty" style="height:80px">None</div>'}</div></div>`;
        pane.innerHTML = `<div class="cols">${list(callers, 'Called by')}${list(callees, 'Calls')}</div>`;
        pane.querySelectorAll('.ir').forEach((e) => e.addEventListener('click', () => api.select(e.dataset.id)));
      } else if (st.tab === 'cochange') {
        pane.innerHTML = `<div class="card"><div class="row" style="justify-content:space-between;padding:16px 18px 6px"><span class="lbl">Files that change together with ${esc(s.name)}</span><span class="lbl m">from git history, ranked by co-occurrence</span></div>
          <table><thead><tr><th>File</th><th>Repository</th><th>Co-change</th><th>Commits</th><th>Kind</th><th>Last together</th></tr></thead><tbody>${co.map(([f, r, p, a, b, k, last]) => `<tr><td>${esc(f)}</td><td style="color:var(--mut)">${esc(r)}</td><td><div class="pbar"><b>${p}%</b><span class="bar"><i style="width:${p}%;background:${p > 70 ? 'var(--lime)' : p > 45 ? 'var(--teal)' : 'var(--blue)'}"></i></span></div></td><td style="color:var(--mut)">${a} of ${b}</td><td><span class="tag ${k === 'cross-repo' ? 'x' : ''}">${esc(k)}</span></td><td style="color:var(--dim)">${esc(last)} ago</td></tr>`).join('')}</tbody></table></div>
          <div class="card pad" style="margin-top:14px;font:12.5px var(--mono);color:var(--mut)">${co.length ? `Editing <b style="color:var(--tx)">${esc(s.name)}</b> without touching <b style="color:var(--lime)">${esc(co[0][0].split('/').pop())}</b> has happened in only ${co[0][4] - co[0][3]} of its last ${co[0][4]} changes.` : ''}</div>`;
      } else {
        pane.innerHTML = dec.map(decCard).join('') || '<div class="empty">No decisions recorded for this symbol.</div>';
      }
    }
    const decCard = ([title, why, src, commit, when, cat]) => `<div class="dec"><div class="row" style="gap:10px;margin-bottom:8px"><span class="cat">${esc(cat)}</span><span class="grow"></span><span class="tag" style="color:var(--lime);border-color:rgba(181,236,74,.4)">active</span></div><h4>${esc(title)}</h4><p>${esc(why)}</p><div class="src"><b>${esc(src)}</b><span>&middot;</span><span>commit ${esc(commit)}</span><span>&middot;</span><span>${esc(when)}</span></div></div>`;
    function deriveCochange(s) {
      const dir = s.file.split('/').slice(0, -1).join('/'); const base = s.file.split('/').pop().replace(/\.(tsx?|jsx?)$/, '');
      const neigh = D.symbols.filter((o) => o.repo === s.repo && o.id !== s.id && o.file !== s.file && (o.file.startsWith(dir) || (rev.get(s.id) || []).includes(o.id) || (fwd.get(s.id) || []).includes(o.id)));
      const seen = new Set(); const rows = [];
      neigh.forEach((o, i) => { if (seen.has(o.file)) return; seen.add(o.file); const p = Math.max(18, 78 - i * 11 - (o.kind === 'test' ? 0 : 3)); const total = 14 + (s.name.length % 9); rows.push([o.file, o.repo, p, Math.round(total * p / 100), total, o.kind === 'test' ? 'test' : 'src', (2 + i * 3) + 'd']); });
      return rows.slice(0, 6);
    }
    function deriveDecisions(s) { return D.repoDecisions[s.repo] || []; }

    // ── fleet ──────────────────────────────────────────────────────────────
    function renderFleet() {
      const f = D.fleet;
      $('#main').innerHTML = `<div class="eyebrow" style="color:var(--violet)">Fleet</div><div class="h1">Agents, side by side.</div>
        <p class="lead">Every agent publishes what it intends to edit before it edits. Memtrace compares the blast radii and surfaces overlap early, while it is still cheap to fix.</p>
        <div class="kpis" style="grid-template-columns:repeat(4,1fr)"><div class="kpi"><div class="lbl m">Active agents</div><div class="v">${f.intents.length}</div><div class="s">across 2 repositories</div></div><div class="kpi"><div class="lbl m">Intents today</div><div class="v">23</div><div class="s">all published before edits</div></div><div class="kpi"><div class="lbl m">Overlaps</div><div class="v" style="color:var(--lime)">0</div><div class="s">blocking</div></div><div class="kpi"><div class="lbl m">Advisories</div><div class="v">1</div><div class="s">read-only overlap</div></div></div>
        <div class="ovr" style="grid-template-columns:1.5fr 1fr"><div class="card pad"><div class="lbl" style="color:var(--violet)">Active intents</div>${f.intents.map((i) => `<div class="ep" style="grid-template-columns:1fr auto"><div><div class="row" style="gap:10px"><span class="rc" style="background:${repoBy.get(i.repo).color}"></span><b style="font-weight:650">${esc(i.intent)}</b></div><div style="font:11px var(--mono);color:var(--dim);margin-top:4px">${esc(i.agent)} &middot; ${esc(i.branch)} &middot; ${i.mins}m</div><div style="margin-top:8px">${i.symbols.map((x) => `<span class="comm" style="margin:2px 6px 2px 0">${esc(x)}</span>`).join('')}</div></div><span class="state ${i.state}">${i.state}</span></div>`).join('')}</div>
        <div><div class="card pad"><div class="lbl" style="color:var(--violet)">Advisory</div><p style="margin:10px 0 0;color:var(--mut);line-height:1.6">Coordinator #12 S4 and prompt #143 both read <b style="font-family:var(--mono);color:var(--tx)">useSettingsStore</b>. Neither writes it, so nothing is blocked. Logged for the review.</p></div>
        <div class="card pad" style="margin-top:14px"><div class="lbl" style="color:var(--violet)">Recent episodes</div>${f.episodes.map((e) => `<div class="ep" style="grid-template-columns:1fr auto auto"><div><div style="font-weight:600;font-size:12.5px">${esc(e[0])}</div><div style="font:10.5px var(--mono);color:var(--dim);margin-top:2px">${esc(e[1])} &middot; ${e[2]} symbols &middot; ${e[4] < 60 ? e[4] + 'm' : Math.round(e[4] / 60) + 'h'} ago</div></div><span class="state ${e[3]}">${e[3]}</span></div>`).join('')}</div></div></div>`;
    }

    // ── cortex (decision memory) ──────────────────────────────────────────
    function renderCortex() {
      const all = [];
      for (const [k, list] of Object.entries(D.decisions)) for (const d of list) all.push({ d, k });
      for (const [r, list] of Object.entries(D.repoDecisions)) for (const d of list) all.push({ d, k: r + ':' });
      const q = (st.q || '').toLowerCase(); const shown = all.filter(({ d }) => !q || (d[0] + d[1]).toLowerCase().includes(q));
      $('#main').innerHTML = `<div class="eyebrow" style="color:var(--pink)">Cortex</div><div class="h1">Why the code looks this way.</div>
        <p class="lead">Decisions, bans and conventions captured from commits, prompts and conversations. Agents recall them before they change code, so the same argument is not re-run.</p>
        <label class="search" style="margin:16px 0 14px;max-width:520px">${ICON.search}<input id="cq" placeholder="Ask: why do we use a token bucket?" value="${esc(st.q)}" autocomplete="off" spellcheck="false"></label>
        <div class="row" style="gap:8px;margin-bottom:14px;flex-wrap:wrap"><span class="comm"><b>${all.length}</b> decisions</span><span class="comm"><b>${all.filter((x) => x.d[5] === 'architecture').length}</b> architecture</span><span class="comm"><b>${all.filter((x) => x.d[5] === 'convention').length}</b> conventions</span><span class="comm"><b>${all.filter((x) => x.d[5] === 'security').length}</b> security</span></div>
        <div id="decs">${shown.map(({ d, k }) => `<div class="dec">${decCard(d).replace(/^<div class="dec">/, '').replace(/<\/div>$/, '')}${k.includes(':') && k.split(':')[1] ? `<div class="src" style="margin-top:8px"><span>governs</span><span style="color:var(--teal)">${esc(k.split(':')[1])}</span></div>` : ''}</div>`).join('') || '<div class="empty">No decisions match.</div>'}</div>`;
      $('#cq').addEventListener('input', (e) => { st.q = e.target.value; const keep = e.target.selectionStart; renderCortexList(all); persist(); });
    }
    function renderCortexList(all) {
      const q = (st.q || '').toLowerCase(); const shown = all.filter(({ d }) => !q || (d[0] + d[1]).toLowerCase().includes(q));
      $('#decs').innerHTML = shown.map(({ d }) => decCard(d)).join('') || '<div class="empty">No decisions match.</div>';
    }

    // ── context efficiency (activity) ─────────────────────────────────────
    function renderActivity() {
      const I = D.impact;
      $('#main').innerHTML = `<div class="row" style="align-items:flex-start;justify-content:space-between"><div><div class="eyebrow">Local usage</div><div class="h1" style="font-size:60px">Context efficiency</div><p class="lead">See each local Memtrace lookup, its response time, and the amount of context returned to the agent.</p></div><div class="seg"><button class="on">ACTIVITY</button><button>METHOD</button></div></div>
        <div class="impact"><div><div class="eyebrow" style="color:var(--lime)">&#9889; Session impact</div><div class="lbl m" style="margin-top:22px">Input cost avoided</div><div class="big">$${fmt(Math.round(I.dollars))}</div><div style="font-weight:700;font-size:15px">${I.tokens.toFixed(1)}M fewer input tokens</div><div style="font:11px var(--mono);color:var(--dim);margin-top:5px">at Anthropic: Claude Sonnet 5.5</div></div>
        <div style="align-self:center;border-left:1px solid var(--line);padding-left:34px"><div class="row" style="justify-content:space-between"><span class="lbl m">Context delivered</span><b style="color:var(--lime);font:700 15px var(--mono)">97% less</b></div><div class="row" style="justify-content:space-between;font-size:12.5px;margin-top:14px"><span>Memtrace <b style="font-family:var(--mono)">${I.deliveredMb} MB</b></span><span style="color:var(--mut);font-size:12px">Source route <span style="font-family:var(--mono)">~${(I.sourceMb / 1024).toFixed(1)} GB</span></span></div><div class="track"><i></i></div><div style="font-size:12px;color:var(--mut)">${fmt(I.queries)} queries answered with 97% less context sent to the agent.</div></div></div>
        <div class="trio"><div class="card pad"><div class="eyebrow">Efficiency</div><div class="num">${I.multiple}&times;</div><div style="color:var(--mut);font-size:13.5px;line-height:1.6">For every <b style="font-family:var(--mono);color:var(--lime)">1 MB</b> Memtrace returned, raw source reading would have put about <b style="font-family:var(--mono);color:var(--lime)">${I.multiple} MB</b> into the agent's context.</div></div>
        <div class="card pad"><div class="eyebrow">Time returned</div><div class="num lime">~${I.hours}h</div><div style="color:var(--mut);font-size:13px;line-height:1.6">Raw-context processing equivalent removed at this ledger's observed Memtrace throughput.</div></div>
        <div class="card pad"><div class="eyebrow">Pricing basis</div><div style="color:var(--mut);font-size:12.5px;line-height:1.6;margin:10px 0">Choose the locally stored input-token rate used by the headline. Opening this page never contacts a third party.</div><div class="rate"><span>Anthropic: Claude Sonnet 5.5</span><b>$3 in / $15 out per 1M</b></div><div class="rate"><span>Anthropic: Claude Opus 5.5</span><b>$15 in / $75 out per 1M</b></div><div class="rate"><span>OpenAI: GPT-6 Luna</span><b>$1 in / $8 out per 1M</b></div></div></div>
        <div class="card" style="margin-top:14px"><div class="row" style="justify-content:space-between;padding:16px 18px 6px"><span class="lbl">Recent lookups</span><span class="lbl m">local &middot; never leaves this machine</span></div><table><thead><tr><th>Tool</th><th>Repository</th><th>Query</th><th>Response</th><th>Context returned</th><th>Source route</th></tr></thead><tbody>${D.lookups.map((l) => `<tr><td style="color:var(--teal)">${esc(l[0])}</td><td style="color:var(--mut)">${esc(l[1])}</td><td>${esc(l[2])}</td><td>${l[3]} ms</td><td>${l[4]} KB</td><td style="color:var(--dim)">${fmt(l[5])} KB</td></tr>`).join('')}</tbody></table></div>`;
    }

    // ── scene / test hooks ─────────────────────────────────────────────────
    const api = window.__mt = {
      state: st,
      view(v) { st.view = v; renderBody(); },
      repo(r) { st.repo = r; if (st.view === 'graph') { renderSide(); } persist(); },
      query(q) { st.q = q; const i = $('#q'); if (i) i.value = q; if (st.view === 'graph') renderResults(); persist(); },
      select(id) { if (!byId.has(id)) return; st.view = 'graph'; st.sel = id; if (st.tab === 'cochange' || st.tab === 'decisions') { /* keep tab */ } renderBody(); const hit = document.querySelector('#results .hit.on'); if (hit && hit.scrollIntoView) hit.scrollIntoView({ block: 'nearest' }); },
      tab(t) { st.tab = t; renderMain(); persist(); },
      async type(q, delay) { for (let i = 1; i <= q.length; i++) { api.query(q.slice(0, i)); await new Promise((r) => setTimeout(r, delay || 70)); } },
    };
    mount();
  }

  function frameHtml() {
    const data = JSON.stringify(frameData()).replace(/</g, '\\u003c');
    return '<!doctype html><html><head><meta charset="utf-8"><title>Memtrace</title><style>' + FRAME_CSS + '</style></head><body></body><script>(' + frameMain.toString() + ')(' + data + ');</script></html>';
  }

  // ── status bootstrap: make the native panel and Memtrace mode come up "indexed" without opening the drawer ──
  let bootDone = false;
  function bootstrapStatus() {
    if (bootDone) return;
    try {
      if (typeof _fetchMemtraceStatus !== 'function' || typeof state === 'undefined' || !state.statuses || !state.statuses.length) return;
      bootDone = true;
      // The real banner shows the running daemon's version; the Electron bridge that reports it is absent in a browser.
      if (typeof _applyMemtraceStatus === 'function' && !_applyMemtraceStatus.__demo) {
        const real = _applyMemtraceStatus;
        const wrapped = function (data) { return real.call(this, data && !data.version ? { ...data, version: VERSION } : data); };
        wrapped.__demo = true;
        // eslint-disable-next-line no-global-assign
        _applyMemtraceStatus = wrapped;
      }
      // Memtrace mode's header template reads s.nodes / s.edges, which _memtraceDisplayStats() no longer returns
      // (it returns nodesHtml / edgesHtml): the desktop app shows "undefined nodes". Fill them in for the demo.
      if (typeof _memtraceDisplayStats === 'function' && !_memtraceDisplayStats.__demo) {
        const realStats = _memtraceDisplayStats;
        const wrappedStats = function () {
          const s = realStats.apply(this, arguments);
          const d = (typeof _memtraceStatusData !== 'undefined' && _memtraceStatusData) || {};
          const v = d.tileData && d.tileData.values;
          return { ...s, nodes: s.nodes != null ? s.nodes : Number(v ? v.nodeCount : d.globalNodeCount || d.nodeCount || 0).toLocaleString(), edges: s.edges != null ? s.edges : Number(v ? v.edgeCount : d.globalEdgeCount || d.edgeCount || 0).toLocaleString() };
        };
        wrappedStats.__demo = true;
        // eslint-disable-next-line no-global-assign
        _memtraceDisplayStats = wrappedStats;
      }
      // Electron's boot path reads /api/system-flags; a browser never does, so the Memtrace toggles stay at their
      // "unknown" defaults. Read them once, as the desktop app would.
      try { if (typeof _checkGeminiDisabledFlag === 'function') _checkGeminiDisabledFlag(); } catch { /* optional */ }
      _fetchMemtraceStatus();
      try { _fetchMemtraceProjectsIndexListSafe(); } catch { /* optional */ }
    } catch { bootDone = false; }
  }
  function _fetchMemtraceProjectsIndexListSafe() { if (typeof _memtraceFetchProjectsIndexList === 'function') _memtraceFetchProjectsIndexList(); }
  const bootTimer = setInterval(() => { bootstrapStatus(); if (bootDone) clearInterval(bootTimer); }, 400);

  // ── scenes ────────────────────────────────────────────────────────────────
  const ui = () => demo.ui || {};
  const waitFor = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = fn(); if (v) return v; } catch { /* keep waiting */ } await sleep(80); } return null; };
  function markGuideSeen() {
    try { state.settings = state.settings || {}; state.settings.guideFirstOpenSeen = { ...(state.settings.guideFirstOpenSeen || {}), memtrace: true, sweep: true, audits: true, 'sandbox-sessions': true }; } catch { /* cosmetic */ }
  }
  // Basic mode (the demo default) hides the Memtrace and Coordinator buttons from the top bar; the scenes show them.
  function useAdvancedUi() { try { if (typeof setUiMode === 'function' && document.body.dataset.uiMode !== 'advanced') setUiMode('advanced'); } catch { /* cosmetic */ } }
  async function reset() {
    if (ui().reset) await ui().reset();
    else { try { showMissionControlMode(); } catch { /* already home */ } }
    markGuideSeen();
    useAdvancedUi();
    bootDone = false; bootstrapStatus();
    await waitFor(() => bootDone, 12000);
    try { if (typeof closeSidebarDrawer === 'function') closeSidebarDrawer('memtrace'); } catch { /* none open */ }
  }
  async function openMode() {
    await reset();
    await waitFor(() => { try { return _memtraceIsRunningState(_memtraceStatusData.state); } catch { return false; } }, 8000);
    try { enterMemtraceMode(); } catch (e) { console.warn('[demo] enterMemtraceMode', e); }
    const win = await waitFor(() => { const f = document.getElementById('memtrace-frame'); return f && f.contentWindow && f.contentWindow.__mt && f.contentWindow; }, 10000);
    await sleep(300);
    return win;
  }
  const setFrame = (win, fn) => { try { fn(win.__mt); } catch (e) { console.warn('[demo] memtrace frame', e); } };

  demo.scenes['memtrace'] = { title: 'Memtrace - indexed repositories and symbol search', async run() {
    MT.frame = { view: 'graph', repo: 'all', q: '', sel: null, tab: 'impact', kind: 'all' };
    const win = await openMode();
    if (!win) return;
    await win.__mt.type('rate', 85);
    await sleep(500);
  } };
  demo.scenes['memtrace-impact'] = { title: 'Memtrace - blast radius of RateLimiter.consume', async run() {
    MT.frame = { view: 'graph', repo: 'all', q: 'RateLimiter', sel: 'acme-api:RateLimiter.consume', tab: 'impact', kind: 'all' };
    const win = await openMode();
    if (!win) return;
    setFrame(win, (m) => { m.query('RateLimiter'); m.select('acme-api:RateLimiter.consume'); });
    await sleep(600);
  } };
  // Co-change on the symbol the impact scene uses, so one symbol (RateLimiter.consume) runs through the video.
  demo.scenes['memtrace-cochange'] = { title: 'Memtrace - what changes together with RateLimiter.consume', async run() {
    MT.frame = { view: 'graph', repo: 'acme-api', q: 'RateLimiter', sel: 'acme-api:RateLimiter.consume', tab: 'cochange', kind: 'all' };
    const win = await openMode();
    if (!win) return;
    setFrame(win, (m) => { m.repo('acme-api'); m.query('RateLimiter'); m.select('acme-api:RateLimiter.consume'); m.tab('cochange'); });
    await sleep(500);
  } };
  demo.scenes['memtrace-cochange-settings'] = { title: 'Memtrace - what changes together with useSettingsTheme', async run() {
    MT.frame = { view: 'graph', repo: 'acme-web', q: 'settings', sel: 'acme-web:useSettingsTheme', tab: 'cochange', kind: 'all' };
    const win = await openMode();
    if (!win) return;
    setFrame(win, (m) => { m.repo('acme-web'); m.query('settings'); m.select('acme-web:useSettingsTheme'); m.tab('cochange'); });
    await sleep(500);
  } };
  demo.scenes['memtrace-decisions'] = { title: 'Memtrace Cortex - decisions behind the code', async run() {
    MT.frame = { view: 'cortex', repo: 'all', q: '', sel: null, tab: 'impact', kind: 'all' };
    const win = await openMode();
    if (!win) return;
    setFrame(win, (m) => m.view('cortex'));
    await sleep(400);
  } };
  demo.scenes['memtrace-fleet'] = { title: 'Memtrace Fleet - agents and overlapping intents', async run() {
    MT.frame = { view: 'fleet', repo: 'all', q: '', sel: null, tab: 'impact', kind: 'all' };
    const win = await openMode();
    if (!win) return;
    setFrame(win, (m) => m.view('fleet'));
    await sleep(400);
  } };
  demo.scenes['memtrace-activity'] = { title: 'Memtrace - context efficiency', async run() {
    MT.frame = { view: 'activity', repo: 'all', q: '', sel: null, tab: 'impact', kind: 'all' };
    const win = await openMode();
    if (!win) return;
    setFrame(win, (m) => m.view('activity'));
    await sleep(400);
  } };
  // Context efficiency without the money: scrolled past the Session impact / Efficiency / Time returned tiles to
  // "Recent lookups" (what each lookup returned and how fast).
  demo.scenes['memtrace-activity-lookups'] = { title: 'Memtrace - context efficiency, scrolled to Recent lookups', async run() {
    MT.frame = { view: 'activity', repo: 'all', q: '', sel: null, tab: 'impact', kind: 'all' };
    const win = await openMode();
    if (!win) return;
    setFrame(win, (m) => m.view('activity'));
    await sleep(900);
    try {
      const doc = win.document;
      const label = [...doc.querySelectorAll('.lbl')].find((el) => /Recent lookups/.test(el.textContent));
      const card = label && label.closest('.card');
      if (card) card.scrollIntoView({ block: 'start', behavior: 'smooth' });
    } catch (e) { console.warn('[demo] memtrace lookups scroll', e); }
    await sleep(900);
  } };
  demo.scenes['memtrace-panel'] = { title: 'Memtrace - Code Intelligence side panel', async run() {
    await reset();
    await ui().openPipeline?.();
    try { toggleSidebarDrawer('memtrace'); } catch (e) { console.warn('[demo] memtrace drawer', e); }
    await waitFor(() => document.querySelector('#memtrace-drawer-body [id="memtrace-status-dot-main"]') && /nodes/.test(document.getElementById('memtrace-drawer-body').textContent), 8000);
    await sleep(900);
  } };
})();
