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
| `@rniverse/shared/elysia` | `Elysia`, `cors`, `createApp`, `listen`, `boot`, `registerShutdown`, `middleware.{log,auth}`, `plugin.health` |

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
- On SIGTERM / SIGINT, boot stops accepting connections, lets in-flight
  requests finish (up to `drainTimeoutMs`, default two thirds of
  `timeoutMs`), then calls `onShutdown(signal, { error? })`. Past
  `timeoutMs` the process exits 1.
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
  ms (default 30 000); `close()` is safe during or after a failed `init()`.

## Develop

```bash
bun run docker:up   # Postgres on localhost:55432 for the tests
DATABASE_URL=postgres://tester:tester@localhost:55432/tester bun run test
bunx tsc --noEmit -p . && bunx biome check .
bun run build       # dist/ for aham and notify
```
