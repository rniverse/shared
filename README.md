# @rniverse/shared

What every rniverse service (aham, notify) used to hand-roll: the
connection registry and health checks, access-token verification, the error
enum, and the Elysia app shell with its process lifecycle. Built on
`@rniverse/utils` and `@rniverse/connectors`. Full design: `shared-spec.md`.

| Import | What |
|---|---|
| `@rniverse/shared/registry` | `createRegistry`: connections (`init` / `close` / `status`), named HTTP clients, health |
| `@rniverse/shared/health` | `createHealth`: live / startup / ready / details signals |
| `@rniverse/shared/auth` | `createAuth`: RS256 access-token verification (PEM key or JWKS) |
| `@rniverse/shared/error` | `createErrorEnum`, `AppError`, `reasonOf`, `httpStatus` |
| `@rniverse/shared/elysia` | `Elysia`, `cors`, `createApp`, `listen`, `boot`, `registerShutdown`, `isShuttingDown`, `middleware.{log,auth}`, `plugin.health` |

Consumers import `dist/` (built with `bun run build`), never the sources.

## A service's entry point

```ts
if (import.meta.main) {
	boot(init, config.server, () => connections().close(), {
		timeoutMs: 15_000, // whole shutdown; default
		preStopDelayMs: 0, // keep serving this long after SIGTERM; default
	});
}
```

- A failed `init()` (a required connection down) logs `Startup failed`,
  runs `onShutdown` and exits **1**. An uncaught exception or unhandled
  rejection also exits 1. Only a signal with every handler finished exits 0.
- On SIGTERM / SIGINT, readiness answers 503 at once; after
  `preStopDelayMs` boot stops accepting connections, lets in-flight
  requests finish (up to `drainTimeoutMs`, default half of
  `timeoutMs - preStopDelayMs`), then calls `onShutdown(signal, { error? })`
  with the rest. Past `timeoutMs` the process exits 1. `boot` throws when
  `preStopDelayMs + drainTimeoutMs >= timeoutMs`, or a value is not 0 to
  2^31 - 1 ms.
- A second SIGINT / SIGTERM, 1 s or more after the first, exits 1 at once.
- `isShuttingDown()` (from `@rniverse/shared` or `@rniverse/shared/elysia`)
  is true from the moment the shutdown starts: check it before starting work
  (a retry job, a consumer) that would outlive it.
- `registerShutdown` can be called more than once: every handler runs, in
  order, in one shutdown.

## Behaviour worth knowing

- `/openapi` is served outside production and off with
  `NODE_ENV=production`, unless `OPENAPI_ENABLED=true` or
  `createApp({ openapi: true })`. `OPENAPI_ENABLED=false` or
  `openapi: false` turns it off anywhere.
- Each request logs one completion line (warn for 4xx, error for 5xx) with
  a summary of what failed: message, code, key, status (and the stack for
  5xx), never an `AppError`'s `details` or the error's other fields.
- `createAuth` options: `issuer` (required), `audience` (optional until
  the issuer stamps `aud`), `clockTolerance` (seconds, default 30),
  `maxTokenAge` (seconds since `iat`, default none), `typ`. `sub` must be a
  non-empty string.
- `connections().init()` gives each required connection `connectTimeout`
  ms (default 30 000; new, previously unbounded). A cold database or broker
  slower than that now fails boot: raise it, or pass `0` to wait forever.
  `close()` is safe during or after a failed `init()`.
- A 422 logs where and which rule failed (`{ on, issues: [{ path, type,
  expected }] }`), never the submitted values or the validator's messages,
  which quote them.

## Develop

```bash
bun run docker:up   # Postgres on localhost:55432 for the tests
DATABASE_URL=postgres://tester:tester@localhost:55432/tester bun run test
bunx tsc --noEmit -p . && bunx biome check .
bun run build       # dist/ for aham and notify
```
