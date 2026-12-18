# shared (`@rniverse/shared`) — Specification

This document reflects decisions made during design discussion, not a
read-back of the implementation. Where the implementation is known to
diverge from a decision below, it's called out explicitly in
**Discrepancies found**, at the end, rather than silently matched.

## 1. Purpose

A staging package for code duplicated across `aham`/`notify` (or any future
service in this workspace) that hasn't earned a place in
`@rniverse/utils`/`@rniverse/connectors` yet. It is not a grab-bag — code
moves here only once it's found byte-identical (or near enough) across two
or more repos, and is expected to promote out to `utils`/`connectors` if it
ever becomes generic enough to lose its "these specific services" framing.
It owns no business logic and reads no environment variables of its own —
every value it needs is passed in by the caller's own `config` module.

## 2. Tech stack

- **Runtime:** Bun for local dev; `Bun.serve` is used directly in
  `lib/bootstrap.ts`'s `listen()`, so unlike `aham`/`notify` this package
  is not held to the Bun-optional standard — it *is* the piece that owns
  the Bun-specific server call, on behalf of both consumers.
- **Framework integration:** Elysia — `createApp()` builds the shared app
  shell (error envelope, openapi docs, request-context wrap) around a
  caller-supplied Elysia instance; `elysia` and `@elysiajs/openapi` are
  `peerDependencies`, not bundled.
- **Validation docs:** `@valibot/to-json-schema`, used only to render
  openapi schemas from the caller's valibot route schemas (`errorMode:
  'ignore'` — transforms have no JSON Schema equivalent, skipped silently
  rather than warning per request).
- **Kafka: none — revised.** The registry used to create and subscribe
  Kafka producers / consumers. Since the connectors rewrite, that lifecycle
  lives in `@rniverse/connectors`: producers / consumers are declared in the
  `KafkaConnector`'s config and connected with it; the owning service only
  subscribes / runs (in the consumer's `connect` listener). `kafkajs`
  is no longer a dependency of this package.
- **Shared libs:** `@rniverse/utils` for `log`, `sync$seq`, `runWithContext`,
  `cxt$req`, its `request` re-export (`http()`/`HttpClient`/`ClientConfig`/
  `trace$`), its `result` re-export (`Result`). `@rniverse/connectors` is a
  **devDependency only** (the registry tests use a real `PostgresConnector`);
  `lib/` never imports it — the registry takes any `{connect, close,
  health}` shape.
- **Lint/format:** Biome, mirrors `aham`/`notify`'s config.
- **Peer vs. regular dependencies — load-bearing, not a style choice:**
  `@rniverse/utils`, `@elysiajs/openapi`, `@valibot/to-json-schema`,
  `elysia`, and `typescript` are all `peerDependencies`; `dependencies` is empty (`{}`). This is what lets
  `shared`'s code resolve those imports against the *consumer's own*
  installed copy instead of a separate one nested inside
  `@rniverse/shared`, so `err instanceof HttpError` (and any other
  cross-package `instanceof` check — `AppError` included) actually works.
  Confirmed empirically: under a local `file:../shared` link, `shared`
  carried its own `node_modules/@rniverse/utils` (from `bun install` run
  inside `shared/` for local dev), so `instanceof` silently failed — two
  different class identities for "the same" package. The git-published
  `dist` branch has no `node_modules`, so bun hoists cleanly against the
  consumer's own install. If a future dependency of `shared` ever needs a
  class-based check on the consumer side, it must stay a peerDependency,
  never a regular one. See the workspace root's
  `/Users/sage/git/rniverse/CLAUDE.md` (`## shared` section) for the same
  rule stated as a standing workspace rule.

## 3. Core architecture decision: pure factories, zero module-level state

Every export (`createRegistry`, `createApp`, `createErrorEnum`) is a
factory function that returns fresh, independent state on each call —
nothing in this package is a singleton or holds state at module scope.
This was checked deliberately (not assumed) when the question came up of
whether the design would still work with multiple Postgres DBs in one
service: it does, with zero changes to this package, because a caller can
list two connectors in one `createRegistry({connections})` call, or call
`createRegistry()` twice and compose the results — there is no shared
registry instance for a second call to collide with. (Multiple Kafka
clusters are now just multiple `KafkaConnector`s in the owning service, §6.) The same holds
for `createErrorEnum` (two independent error lists, two independent
`AppError` classes) and for `createApp` (nothing here prevents building two
separate Elysia app instances, though no current service does).

**The one exception is the process shutdown** (§7): a process has one set of
signals and exits once, so `registerShutdown()` keeps one shutdown state per
process (on `globalThis`, so a second copy of this package in `node_modules`
joins it) with a list of handlers. Tests reset it with `__resetShutdown()`
from `elysia/shutdown.ts`, which is not exported from the package.

## 4. Package layout & exports

```
index.ts                              — barrel: re-exports lib/ (framework-free)
lib/registry.ts                       — createRegistry (connections/http/health)
lib/health.ts                         — health signals: live/startup/ready/details, cache per entry
lib/auth.ts                           — createAuth: Bearer parse, JWT verify (key or JWKS), strict check
lib/error.ts                          — createErrorEnum, reasonOf
elysia/index.ts                       — Elysia barrel: bootstrap + `middleware` + `plugin`
elysia/bootstrap.ts                   — createApp, listen, registerShutdown, boot
elysia/middlewares/log.middleware.ts  — request logging
elysia/middlewares/auth.middleware.ts — soft/base/strict guards over lib/auth.ts
elysia/plugins/health.plugin.ts       — the four /health/* routes over lib/health.ts
tests/                                — this package's own test suite (§12)
docker-compose.yml              — local Postgres for tests/ (§12)
```

**Framework split** (2026-11-22): `lib/` never imports Elysia; everything
Elysia-specific lives under `elysia/` and is a thin layer over `lib/`. A
later Hono (or other) layer would sit beside it as `hono/` and reuse `lib/`.
Inside `elysia/`, a *middleware* hooks other routes (log, auth) and a
*plugin* owns routes of its own (health).

Published as **subpath exports**, not only the barrel — consumers import the
specific subpath (`@rniverse/shared/registry`, `@rniverse/shared/auth`,
`@rniverse/shared/error`, `@rniverse/shared/elysia`). `./bootstrap` and
`./log.middleware` were **removed**: both now come from `./elysia`
(`createApp`/`listen`/`boot`, `middleware.log`).

```json
"exports": {
  ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" },
  "./error": { "types": "./dist/lib/error.d.ts", "default": "./dist/lib/error.js" },
  "./registry": { "types": "./dist/lib/registry.d.ts", "default": "./dist/lib/registry.js" },
  "./health": { "types": "./dist/lib/health.d.ts", "default": "./dist/lib/health.js" },
  "./auth": { "types": "./dist/lib/auth.d.ts", "default": "./dist/lib/auth.js" },
  "./elysia": { "types": "./dist/elysia/index.d.ts", "default": "./dist/elysia/index.js" },
  "./package.json": "./package.json"
}
```

**Two branches, one repo** — `main` (source, `dist/` gitignored) and `dist`
(built output committed, `dist/` tracked, no gitignore entry for it).
Consumers depend on it as
`"@rniverse/shared": "github:rniverse/shared#dist"` — never `file:../shared`
for anything durable; that was a local-dev-only stopgap before the repo
existed, and is exactly the setup that broke `instanceof` (§2).

**Publish workflow**, mirrors `utils`/`connectors`:
1. Commit and push `main`.
2. `git checkout dist && git merge main`.
3. `rm -rf node_modules dist && bun install && bun run build`
   (`tsc --project tsconfig.build.json && tsc-alias --project
   tsconfig.build.json` — emits `.js`+`.d.ts`+sourcemaps to `dist/`,
   `tsc-alias` resolves the `@lib/*`/`@elysia/*` path aliases to
   relative imports since the published package ships no path-alias
   resolution of its own).
4. Commit ("build"), push `dist`.
5. `git checkout main` (back to source branch for the next round of edits).
6. In each consumer: `bun update @rniverse/shared` — bumps the commit pin
   in `bun.lock` to the new `dist` HEAD. Nothing else in the consumer
   needs to change unless the new commit also changed a type shape it
   uses.

As of this writing both `aham` and `notify` are pinned to the same `dist`
commit (`cb5a503`) — confirmed via `bun.lock`, not assumed.

## 5. `lib/registry.ts` — connection/HTTP lifecycle

**Confirmed.** Generalizes two things every consumer was hand-rolling
identically, differing only in *which* connectors/services: the
connection-lifecycle state machine (status + health aggregator +
init/close) and a named HTTP-client map. (It used to do Kafka
producer/consumer setup too — **removed**, see §2 and §6.)

### Connections

```ts
type ConnectionConfiguration = { name: string; connector: Connector; required: boolean };
```
`connector` is any object shaped `{connect(), close(), health()}` — every
`@rniverse/connectors` connector (`PostgresConnector`, `KafkaConnector`, …)
fits. A connectors link's `health()` and `close()` never throw (failures come
back as a `Result`), and its `health()` is time-limited, so one hung
dependency can't stall the aggregate report.
`required` drives both connect and health-check behavior: a required
connector is awaited at `init()` and failing at `connect()` (or not
connecting within `connectTimeout`, default 30 s) rejects `init()` — the
library never exits the process; `boot()` turns that rejection into exit 1.
On that failure the registry closes the required connections that did
connect, and any that land later. An optional one **connects in the background** — not
awaited, so a slow or unreachable dependency never holds up boot; a failure
is logged as a warning and only its own health entry reports it. Only a
*required* connection fails readiness; an optional one is a `warn` in
`health.details()` (see Health below).

The registry listens to each connector's `fail` event (when it has `on`)
and marks that health entry failed at once, and shows the connector's
`circuit` state in `details`.

### HTTP

```ts
type HttpConfiguration = ClientConfig & { name: string }; // never required
```
`http()` returns a plain `Map<string, HttpClient>` built from
`@rniverse/utils/request`'s `http()`. Callers look a client up by name:
`http().get('notify')` (aham's pattern for its one named client to the
`notify` service).

Every HTTP service shows in `health.details()` only: its client's `health()`
(GET `ClientConfig.health`, default `/health`; any 2xx is healthy) under its
name, `kind: 'service'`. **`required` was removed** (2026-11-22): another
service being down never fails readiness or boot — rerouting away from this
one doesn't fix that outage, and it would cascade (A checks B checks C).
Point `ClientConfig.health` at the other service's `/health/ready`, which
never checks services, so chains and cycles can't happen. A service check
makes `health.attempts` calls (default 1) of `health.timeout` ms each
(default 5_000). Names must be unique across connections and HTTP services;
`createRegistry()` throws on a duplicate.

### Health (`lib/health.ts`)

Four signals, returned as plain `{ code, body }` so any HTTP layer can serve
them (`elysia/plugins/health.plugin.ts` maps them to `/health/live`,
`/health/startup`, `/health/ready`, `/health/details`):

| Signal | Checks | Code | Body |
|---|---|---|---|
| `live()` | nothing external | always 200 | `{ status: 'pass' }` |
| `startup()` | `init()` finished; 503 again after a failed `init()` or `close()` | 200 / 503 | `{ status }` |
| `ready()` | required connections | 200 / 503 / 504 | `{ status }` |
| `details()` | every connection + service | 200 / 503 / 504 | `{ status, service, version?, checks }` |

- 503: a required entry failed, or the registry isn't `READY` (starting,
  failed, closing or closed — so a load balancer stops routing before
  connections close). The phases the registry reports are `starting`,
  `ready`, `closing`, `failed` (`ERROR`) and `closed`.
  504: nothing required failed, but a required entry has no result yet.
  200 otherwise; `status` is `pass`, or `warn` when something optional
  failed.
- Each entry is checked on demand and cached for `ttl` (default 30_000 ms).
  A read always answers from the stored result; a stale or failed one is
  refreshed in the background, one check per entry at a time (`lazy` from
  utils). Only an entry that has never settled makes a read wait, capped by
  `wait` (default 1_000 ms). Entries are read in parallel.
- `details` errors are `name: message` only, never a stack. A message can
  still carry a host (e.g. `ECONNREFUSED 127.0.0.1:5432`), so mount
  `details` behind a guard or keep it internal.
- No background ticker: it can't run on Workers. Add one (or a scheduled
  checker) only if a long-running host needs it.

### `createRegistry()` — the composition point

```ts
function createRegistry(config: {
  name: string;          // shown as `service` in details; use config.appName
  version?: string;
  connections?: ConnectionConfiguration[];
  http?: HttpConfiguration[];
  health?: { ttl?: number; wait?: number; attempts?: number; timeout?: number };
  connectTimeout?: number; // ms per required connect at init(); default 30_000, 0 = wait forever
}): {
  connections: () => { init, close, status };
  http: () => Map<string, HttpClient>;
  health: { live, startup, ready, details };
}
```
Every accessor is a **getter function, not a plain property** — matches
the `pg()`/`mail()` convention every consumer already uses for shared
instances (`connections()`, `http()`, not `.connections`, `.http`).
`connections().init()` is the one call that brings everything up: sets
state to `INITIALIZING`, awaits the required connections, starts the
optional ones in the background, sets state to `READY`, then runs one
non-fatal `health.details()` and logs it, so the cache is filled before the
first request. (**Revised again** 2026-11-22 — it had stopped running a
check because optional connections still connecting logged "unhealthy" at
every boot; now they're a `warn`, and a still-connecting one only holds the
check up to `wait`.) It returns nothing; a failing check is never fatal.

Lifecycle rules (2026-12-18):
- `init()` is memoised: concurrent calls share one run and connect once. A
  failed run stays failed; `init()` after `close()` rejects.
- `close()` may run at any time, also while `init()` is still connecting:
  it marks the registry closing at once, closes every connector, and a
  connection that finishes connecting afterwards is closed again. An
  `init()` interrupted that way rejects (`close() was called during
  init()`) and never sets `READY`. Concurrent `close()` calls share one run.

## 5a. `lib/auth.ts` + `elysia/middlewares/auth.middleware.ts` — access tokens

Moved from aham (2026-11-22). `lib/auth.ts` verifies only — signing and the
private key stay in the issuer (aham). It never reads env: each service
passes its key source from its own config.

```ts
createAuth<P extends { sub: string }>({
  source: { key: string } | { jwks: string }, // issuer: its PEM public key; others: the issuer's JWKS URL
  issuer: string,                             // expected `iss`
  audience?: string | string[],               // expected `aud`; optional until the issuer stamps one per service
  clockTolerance?: number,                    // seconds of skew on exp/nbf/iat; default 30
  maxTokenAge?: number,                       // seconds since `iat`; requires `iat`; default none
  typ?: string,                               // expected `typ` header; default not checked
  check?: (payload: P) => Promise<boolean>,   // strict only: true = blocked
}): { strict: boolean; bearer(header); verify({ token?, user?, strict? }): Promise<Result<P, 'missing' | 'invalid' | 'blocked'>> }
```

RS256 is pinned. `exp` and `sub` are required; `sub` must be a non-empty
string (it becomes `userId` on logs and `x-user-id`), and an `iat` in the
future beyond the tolerance is invalid. Without `audience`, a token minted
for any service of the same issuer passes — set it once aham stamps `aud`.
`verify({ user })` skips the signature check only for a payload this
verifier itself returned; any other `user` is ignored and the token decides. A `{ jwks }` source uses jose `createRemoteJWKSet`: keys are
fetched on first use, cached, and refetched on an unknown `kid`, so a key
rotation in aham needs no change elsewhere. Other services only need
`AUTH_SERVICE_URL` (aham serves `/.well-known/jwks.json`).

`middleware.auth(verifier, { unauthorized, invalid })` (from
`@rniverse/shared/elysia`) builds the `soft` / `base` / `strict` guards aham
had: `soft` never throws and gives `user | undefined`; `base` requires a
valid token; `strict` adds `check` and reuses `base`'s `user`. `missing` maps
to `unauthorized()`, `invalid` / `blocked` to `invalid()`, so each service
keeps its own error envelope. Every guard sets `userId` on the request
context. Reading `strict` from a verifier without `check` throws. The guards
declare `authorization` as a loose object, so every other header still
reaches the handler.

## 6. Kafka producers / consumers — owned by the service

**Revised.** The registry no longer touches Kafka. A service declares its
producers / consumers in its `KafkaConnector`'s config (the connector connects
them, and kafkajs restarts a crashed consumer by itself) and only attaches
what needs its own message handler: `subscribe()` + `run()` in the
consumer's `connect` listener, which fires once per new consumer object. The `consumers/` directory
convention (one `onEachMessage` per `consumers/<name>.consumer.ts`, a
`subscribers` map typed against the consumer config so a missing handler is a
`tsc` error) stays in each service's own `src/`; see `notify`.

## 7. `elysia/bootstrap.ts` — Elysia app shell & process lifecycle

**Confirmed.** Generalizes the Elysia app shell every service was
hand-rolling identically: error envelope, openapi docs, and the
per-request `AsyncLocalStorage` wrap. Deliberately split into pieces
rather than one `init()` — a caller that needs an extra step before
listening just sequences it
between calls, no special hook needed here.

### `createApp(options)`

```ts
type CreateAppOptions = {
  api: any; // the caller's own Elysia instance — used structurally only
  errors: { AppError: new (...) => {...}; NOT_FOUND: ErrorSpec; VALIDATION_FAILED: ErrorSpec; INTERNAL_ERROR: ErrorSpec };
  openapi?: boolean; // mount /openapi; default below
};
```
`errors` bundles `AppError` *alongside* the three specs it needs, as one
object — not a separate parameter — because both come from the same
`createErrorEnum()` call and are always passed together (see each
consumer's `BOOTSTRAP_ERRORS` constant, §9). Builds the app with:
- `.error({ AppError })` + a global `onError` that returns the
  `{ok: false, error: {code, message}}` envelope for `AppError` instances,
  Elysia's own `VALIDATION`/`PARSE` (a malformed body — both map to
  `VALIDATION_FAILED`, 422) and `NOT_FOUND` errors (mapped to the caller's
  specs), and anything else (mapped to `INTERNAL_ERROR`) — no path leaks
  Elysia's raw internal error shape. An `AppError` whose `status_code` is
  not an HTTP status (integer 100-599) is a 500. A thrown Elysia
  `status(code, body)` (Elysia's own idiom) keeps its status and body.
  `onError` logs nothing: it leaves a summary of the failure for the access
  log (§9).
- `openapi({...})` — valibot-to-JSON-Schema wiring, `errorMode: 'ignore'`
  (§2). Mounted at `/openapi` (and `/openapi/json`) unless turned off.
  Default: on, except with `NODE_ENV=production`; the env var
  `OPENAPI_ENABLED=true|false` overrides that default; the `openapi`
  option overrides both. The docs are unauthenticated, so production keeps
  them off unless a service opts in.
- `.use(api)` — the caller's routes, mounted last.
- Rewraps `app.handle` via `cxt$req.bindFetch` so every request — whether
  arriving through `Bun.serve` or a direct `app.handle()` call in tests —
  runs inside its own `AsyncLocalStorage` store.

`api: any` is deliberate, not a shortcut: each repo's `createAPI()`
returns an Elysia instance typed with its own route/schema generics;
forcing that through a concretely-typed parameter here trips Elysia's
invariant plugin-composition types at the function boundary. The app is
used structurally only (`.error`/`.onError`/`.use`), never for
route-level type inference.

### `listen(app, config)`

Thin `Bun.serve()` wrapper — `{port, host}` in, a logged "Elysia is
running at ..." line, returns the server.

### `registerShutdown({ onShutdown, timeoutMs? })`

One shutdown per process (`elysia/shutdown.ts`). Every call adds its
handler to one list; `SIGINT`/`SIGTERM`/`uncaughtException`/
`unhandledRejection` are attached once per process (a flag in the shared
state, not a `process.listenerCount('SIGINT')` gate, which another library's
listener used to defeat). The first trigger runs the list once, in
registration order — every handler runs even when an earlier one threw —
under one deadline (the largest `timeoutMs` registered, default 15 s), then
exits. Later triggers join the running shutdown (a double-forwarded signal
runs nothing twice).

Handlers are called `onShutdown(signal, info)`: the signal (`'SIGINT'`,
`'SIGTERM'`, or `'UNKNOWN_ERROR'` for an uncaught error or a failed boot)
and `{ error? }`. A handler that takes only `signal` keeps working.

Exit code: 0 only when a signal started the shutdown and every handler
finished; 1 after an uncaught exception, an unhandled rejection, a failed
boot, a handler that threw, or the deadline. The deadline timer is not
`unref`'d — a hung handler is often the only thing left on the event loop,
and an unref'd timer let the process end with 0 before it fired. An error
also sets `process.exitCode = 1` at once: after an unhandled rejection with
nothing else on the loop, Bun can end the process before the handlers run,
and it must not end with 0.

Returns `{ shutdown(signal), unknownErrorListener }`, both bound to the
process's one shutdown.

### `boot(init, serverConfig, onShutdown, options?)`

```ts
export function boot<App extends { handle: unknown }>(
  init: () => Promise<App>,
  serverConfig: { port: number; host: string },
  onShutdown: (signal: string, info: { error?: unknown }) => Promise<void> | void,
  options?: {
    timeoutMs?: number;      // whole shutdown; default 15_000
    drainTimeoutMs?: number; // in-flight requests; default (timeoutMs - preStopDelayMs) / 2
    preStopDelayMs?: number; // keep serving after SIGTERM/SIGINT; default 0
  },
): void
```
Folds the `if (import.meta.main) { ... }` body that was byte-identical
between `aham` and `notify` — wire shutdown, then run
`init().then(listen)` inside its own request context so early startup
logs carry a `requestId`. The `import.meta.main` guard itself stays in
each caller's own `index.ts`: `import.meta` is per-module, checking it
inside `shared` would only ever reflect `shared`'s own module, never the
calling repo's.

- **Failed boot exits 1.** A rejected `init()` (a required connection
  down) or a failed `listen` logs `Startup failed`, runs `onShutdown`
  (`'UNKNOWN_ERROR'`) so whatever did connect is closed, and exits 1.
- **Graceful drain.** boot keeps the server `listen` returned. On shutdown
  it waits `preStopDelayMs` (signals only), then `server.stop()`: no new
  connections, in-flight requests finish. After `drainTimeoutMs` the ones
  still running are cut (`server.stop(true)`). Only then does `onShutdown`
  run, so connections close once nothing uses them.
- **Budgets checked at boot.** Each of the three is 0 to 2^31 - 1 ms, and
  `preStopDelayMs + drainTimeoutMs < timeoutMs`, or `boot` throws: the
  rest of `timeoutMs` is `onShutdown`'s. The default drain is half of what
  the delay leaves, so `onShutdown` gets the other half.
- **Readiness 503 from the signal on.** The shutdown sets a process-wide
  flag (`isShuttingDown()`, exported from `@rniverse/shared` and
  `@rniverse/shared/elysia`) before the pre-stop delay; every registry's
  readiness reads it, so a load balancer stops routing during the delay.
  Services check it before starting work that would outlive the shutdown.
- **A second signal forces exit 1.** SIGINT / SIGTERM at least 1 s after
  the shutdown started exits 1 at once; sooner, it is taken as the same
  signal delivered twice (Ctrl+C reaching both `bun run` and the script).
- A signal while `init()` is still running: the server is never started.

A service that calls `listen` + `registerShutdown` itself, rather than
`boot`, must stop its server in its own `onShutdown`.

## 8. `lib/error.ts` — error-enum factory

**Confirmed.** Generalizes the `[key, message, status]` list + `AppError`
pattern every service was hand-rolling identically — only the list
content ever differed. Each repo keeps its own list local (`aham`'s in
`enums/errors.enum.ts`, `notify`'s likewise); this package owns only the
mechanism.

```ts
type ErrorEntry = readonly [key: string, message: string, status: number];
function createErrorEnum<const L extends readonly ErrorEntry[]>(list: L): {
  key: Record<ErrorKey, ErrorKey>;
  messages: Record<ErrorKey, string>;
  codes: Record<ErrorKey, string>;
  status: Record<ErrorKey, number>;
  spec: (key: ErrorKey) => { code, message, status };
  AppError: class extends Error { key, code, status_code, details };
};
```
Codes are sequential, generated via `@rniverse/utils`'s `sync$seq`
(`{type: 'code', length: 10, radix: 10}`) — one fixed-length numeric code
per list entry, in declaration order, never reused across a process's
lifetime. `spec(key)` returns the `{code, message, status}` triple
`createApp()`'s `onError` needs for exactly the three bootstrap-level keys
(`NOT_FOUND`/`VALIDATION_FAILED`/`INTERNAL_ERROR`); a consumer's own
richer error list stays entirely its own, `createErrorEnum` doesn't know
or care what's in it beyond the `[key, message, status]` shape.

`AppError`'s `status_code` falls back through `details?.status_code` →
the list's declared `status[key]` → `400`, in that order, each taken only
when it is an HTTP status (an integer 100-599; `httpStatus()` checks it) — lets a caller
override the status per-throw-site via `details` without needing a second
list entry for the same logical error at a different status.

`reasonOf(error)` — `error instanceof Error ? error.message : String(error)`
— a one-line normalizer used where a caught value's shape isn't guaranteed
to be an `Error` (e.g. `notify`'s Kafka consumer catch blocks).

## 9. `elysia/middlewares/log.middleware.ts` — request logging

`logger()` is an Elysia plugin logging a start line and **one** completion
line per request (method, path, status, elapsed ms): `info` below 400, `warn`
for 4xx, `error` for 5xx. The status is the one the client got — a returned
`Response`'s or `status()`'s status first, then `set.status`. **Path only,
no querystring** — deliberate: a route carrying secrets in query params (an
OAuth callback's `code`/`state`, in `aham`'s case) must never land in logs.

A failed request is logged once, on that completion line: `createApp`'s
`onError` leaves what failed under the request context's `failure` key
instead of logging it. 4xx: `{ reason }`; 5xx: `{ err }`. Never the error
object itself: a summary of whitelisted fields (`type`, `message`, `code`,
`key`, `status`, `stack` for 5xx only, and a `cause` the same way), so an
`AppError`'s `details`, a request body or an HTTP client's headers never
reach the log (pino's redaction only reaches a few levels down). A
validation failure logs its messages.

Built for `createApp()` (`.use(logger())`), which gives each request its own
context (request id, failure). Used on its own it still times and logs
each request, but failures show only through the status. No consumer
imports it directly today.

## 10. Consumers — what each repo actually uses

| | `aham` | `notify` |
|---|---|---|
| `registry` — connections | postgres (required) | postgres (required); Kafka links owned by notify (§6) |
| `registry` — http | `notify` (named client, details only) | — |
| `registry` — health | `plugin.health` under `/api` | `plugin.health` under `/api` |
| `elysia` — bootstrap | `createApp`/`listen`/`boot` | `createApp`/`listen`/`boot` |
| `error` | `createErrorEnum`; `reasonOf` not used | `createErrorEnum`; `reasonOf` (Kafka catch blocks) |
| `elysia` — `middleware.log` | via `createApp()` only | via `createApp()` only |
| `auth` + `middleware.auth` | `{ key }` source + blocklist `check` | — (no auth) |

Neither consumer imports the bare `@rniverse/shared` barrel — every import
is a specific subpath (§4). Both are pinned to the same `dist` commit as
of this writing (§4) — confirmed via `bun.lock`, not assumed, after an
earlier drift (`aham` briefly a few commits behind `notify`) was caught by
a systematic `bun.lock` comparison and fixed with `bun update
@rniverse/shared`.

## 11. Deliberately deferred (not built, not in scope for this version)

- Promoting any piece of this package into `@rniverse/utils`/
  `@rniverse/connectors` proper — stays here until a third consumer (or a
  clearly-generic enough shape) makes the case.
- A `services()`-style named-service registry generalizing `http()` beyond
  plain HTTP clients — not needed while every non-DB, non-Kafka dependency
  a consumer has is exactly one HTTP call away.
- Multiple simultaneous Postgres DBs in one consumer —
  confirmed compatible with the current design via composing multiple
  `createRegistry()` calls (§3), but no consumer needs it yet, so nothing
  further was built toward it.
- A `services()`/`ms()`-named alias for `http()` — considered during
  naming discussion, `http()` was kept since every current use is a plain
  named HTTP client, not a heavier "microservice" abstraction.

## 12. Tests

**Resolved** — this package now has its own direct test suite under
`tests/`, one directory per multi-file module (mirroring `lib/`), one flat
file per single-file module:

```
tests/error.test.ts               — createErrorEnum, reasonOf (pure unit)
tests/health.test.ts                   — signals, cache, single flight, fail event, 503/504
tests/auth.test.ts                     — createAuth (key + local JWKS server) and the guards
tests/elysia/health.plugin.test.ts     — the four routes, prefix, details-only guard
tests/elysia/log.middleware.test.ts    — logger() Elysia plugin
tests/elysia/bootstrap/create-app.test.ts     — error envelope, context wrap, openapi
tests/elysia/bootstrap/listen.test.ts         — Bun.serve wiring (spied)
tests/elysia/bootstrap/create-app.logging.test.ts — one log line per request, failure summaries
tests/elysia/bootstrap/register-shutdown.test.ts — exit codes, handler list, deadline (spied + real subprocesses)
tests/elysia/bootstrap/boot.test.ts           — the composed import.meta.main body, drain, failed boot
tests/registry/connections.test.ts     — connection lifecycle/health/close
tests/registry/http.test.ts            — named HTTP client map
```

137 tests as of 2026-12-18; line coverage was 100% on `registry.ts`/`error.ts`,
99%+ overall (`bun test --coverage`). The one documented gap:
`log.middleware.ts`'s `pathOf()` catch branch (an unparsable
`request.url`) is unreachable through a real `Request` — Bun/undici always
hand it a valid absolute URL — so it's left uncovered rather than faked
with a call this code can never actually receive in production.

**No mocking of this package's own units.** Every test either exercises
real code through its real entrypoint (`app.handle()` for `createApp`,
a real Postgres via Docker for `connections`) or substitutes only the *external* boundary the design
itself is built around — a hand-written `Connector`-shaped stub for
connect/health branch testing (exactly the interface `registry.ts` takes
as config, not an internal of it), `process.exit`/`Bun.serve` spies
(can't let a test actually kill the runner or bind a real port), and one
throwaway `bun -e` child process to prove `SIGINT` really is wired to a
clean `process.exit(0)` without polluting the shared test process's
global signal-listener state (and, the same way, that an uncaught error,
an unhandled rejection, a hung handler and a failed boot exit 1).

**Local test infrastructure — Docker Compose, not live cloud creds.**
`docker-compose.yml` at the repo root brings up `postgres:18-trixie`
(host port `55432` — `5432` was already taken by an unrelated container
on the dev machine). (A Kafka service was there too until the registry's
Kafka code moved to `@rniverse/connectors`, which tests Kafka itself.) This
replaced an earlier `.env.test` that pointed at a
live Aiven-hosted broker with real SASL credentials — dropped entirely
once Compose proved sufficient, both to remove the live secret from a
gitignored-but-still-real-credential file and to make `bun run test` not
depend on any external service being up. `bun run docker:up` (`docker
compose up -d --wait`) / `bun run docker:down` (`docker compose down -v`)
wrap it; `.env.test` (git-ignored) points at the Compose services.
`bun run test:coverage` runs the same suite under `bun test --coverage`.

## 13. Open decisions

1. **Promotion criteria to `utils`/`connectors`** (§11) — "a third
   consumer" was floated informally as the trigger, never written down as
   a hard rule.

**Built and verified** — typechecks clean in both `aham` and `notify`
against the published `dist` branch; this package's own 47-test suite
(§12) green against real Dockerized Postgres/Kafka; `createRegistry`'s
Kafka path additionally smoke-tested as a real running process against
the actual Aiven-hosted broker (publish → subscribe → group-join →
consume → dispatch → real email sent, via `notify`); the peerDependencies
fix for cross-package `instanceof` verified empirically both broken
(under a local `file:` link) and fixed (after publishing for real), via a
live test script showing `instanceof HttpError: true`; the `consumers/`
directory's compile-time subscriber/config correspondence verified by
deliberately breaking it and confirming a real `tsc` error, then
reverting.

---

## Discrepancies found while writing this document

2026-12-18 review: §5 still said a failed required connect calls
`process.exit(1)` (the library throws; `boot` exits), §7 still described the
`listenerCount` gate and a per-call shutdown flag, and audience, timeouts,
`PARSE` → 422 and one-line logging were missing. Updated above.

Originally: none — this document was written directly from current source
(`lib/registry.ts`, `lib/bootstrap.ts`, `lib/error.ts`,
`middlewares/log.middleware.ts`, `package.json`, both consumers'
`bun.lock` and call sites), not backfilled from an earlier design doc, so
there was no prior text to diverge from.
