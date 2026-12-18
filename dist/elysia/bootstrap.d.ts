import Elysia from 'elysia';
import { type ErrorSpec } from '../lib/error.js';
import { type ShutdownHandler } from './shutdown.js';
export { isShuttingDown, type RegisterShutdownOptions, registerShutdown, type ShutdownHandler, type ShutdownInfo, } from './shutdown.js';
export type CreateAppOptions = {
    api: any;
    /**
     * One bundle, not two — `AppError` lives alongside the three required
     * specs because both come from the same `createErrorEnum()` call and
     * are always passed together. See errors.enum.ts's `BOOTSTRAP_ERRORS`.
     */
    errors: {
        /** The repo's own AppError class (from createErrorEnum) — checked via instanceof. */
        AppError: new (...args: any[]) => {
            status_code: number;
            code: string;
            message: string;
        };
        NOT_FOUND: ErrorSpec;
        VALIDATION_FAILED: ErrorSpec;
        INTERNAL_ERROR: ErrorSpec;
    };
    /**
     * Serve the OpenAPI docs at `/openapi` (and `/openapi/json`). Default:
     * on, except when `NODE_ENV=production`; the `OPENAPI_ENABLED` env var
     * (`true` / `false`) overrides that default, and this option overrides both.
     */
    openapi?: boolean;
};
export declare function createApp(options: CreateAppOptions): Elysia<"", {
    decorator: {};
    store: {};
    derive: {};
    resolve: {};
}, {
    typebox: {};
    error: {
        readonly AppError: any;
    };
}, {
    schema: {};
    standaloneSchema: {};
    macro: {};
    macroFn: {};
    parser: {};
    response: {};
}, {}, {
    derive: {};
    resolve: {};
    schema: {};
    standaloneSchema: {};
    response: {};
}, {
    derive: {};
    resolve: {};
    schema: {};
    standaloneSchema: {};
    response: {
        [x: string]: {
            [x: string]: any;
        };
    };
}>;
export declare function listen(app: {
    handle: unknown;
}, config: {
    port: number;
    host: string;
}): Bun.Server<undefined>;
export type BootOptions = {
    /**
     * The whole shutdown (pre-stop delay, drain and `onShutdown`) must finish
     * within this many ms, or the process exits 1. Default 15s.
     */
    timeoutMs?: number;
    /**
     * ms in-flight requests get to finish once the server stops accepting
     * connections; the ones still running then are cut. Default half of what
     * `preStopDelayMs` leaves of `timeoutMs`, so `onShutdown` gets the other
     * half. `preStopDelayMs + drainTimeoutMs` must stay below `timeoutMs`.
     */
    drainTimeoutMs?: number;
    /**
     * On SIGTERM / SIGINT, keep serving this many ms before the server stops
     * accepting connections, so a load balancer has time to take this
     * instance out of rotation (readiness answers 503 from the signal on).
     * Default 0. Not applied after an error.
     */
    preStopDelayMs?: number;
};
/**
 * The `if (import.meta.main) { ... }` body every repo had byte-identical —
 * wire the shutdown listeners, then run `init().then(listen)` inside its own
 * request context so early startup logs still carry a requestId. The
 * `import.meta.main` guard itself has to stay in the caller: `import.meta`
 * is per-module, checking it in here would only ever reflect this shared
 * module, never the repo that called it.
 *
 * On shutdown the server stops accepting connections and in-flight requests
 * finish (up to `drainTimeoutMs`) before `onShutdown` runs, so connections
 * close only once nothing uses them. A failed `init()` exits 1. Throws at
 * once when the budgets in `options` don't add up.
 */
export declare function boot<App extends {
    handle: unknown;
}>(init: () => Promise<App>, serverConfig: {
    port: number;
    host: string;
}, onShutdown: ShutdownHandler, options?: BootOptions): void;
//# sourceMappingURL=bootstrap.d.ts.map