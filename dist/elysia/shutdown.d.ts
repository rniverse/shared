import { isShuttingDown } from '../lib/lifecycle.js';
export { isShuttingDown };
/** Extra facts for a shutdown handler; the first argument stays the signal. */
export type ShutdownInfo = {
    /** What failed, when the shutdown comes from an error, not a signal. */
    error?: unknown;
};
export type ShutdownHandler = (signal: string, info: ShutdownInfo) => Promise<void> | void;
export type RegisterShutdownOptions = {
    /** Called once per real shutdown — close connections, flush, etc. */
    onShutdown: ShutdownHandler;
    /**
     * Give up and exit(1) if the shutdown hasn't finished after this many
     * ms, so a hung close can't keep a stopping pod alive. One deadline
     * covers the whole shutdown: with several registrations the largest
     * wins. Default 15s; at most 2^31 - 1 (setTimeout's limit).
     */
    timeoutMs?: number;
};
/** The signal string handlers get for an uncaught error or a failed boot. */
export declare const UNKNOWN_ERROR = "UNKNOWN_ERROR";
export declare const SHUTDOWN_TIMEOUT_MS = 15000;
/** The largest delay setTimeout honours; a longer one fires at once. */
export declare const MAX_TIMER_MS = 2147483647;
/**
 * A signal this long after the shutdown started forces exit 1 at once
 * (a second Ctrl+C). Sooner, it is taken as the same signal delivered twice
 * (a terminal's Ctrl+C reaches both `bun run` and the script it forwards to).
 */
export declare const FORCE_AFTER_MS = 1000;
/** Throw unless `value` is a usable timer delay: finite, 0 to 2^31 - 1 ms. */
export declare function checkMs(name: string, value: number): number;
/**
 * Start the shutdown (or join the one running). With an `error`, or for
 * `UNKNOWN_ERROR`, the process exits 1.
 */
export declare function shutdown(signal: string, error?: unknown): Promise<void>;
/** For `uncaughtException` / `unhandledRejection`: log, then shut down with exit 1. */
export declare function unknownErrorListener(error: unknown): Promise<void>;
export declare function registerShutdown(options: RegisterShutdownOptions): {
    /** Run the process's shutdown now, e.g. `shutdown('SIGTERM')`. */
    shutdown: (signal: string) => Promise<void>;
    unknownErrorListener: typeof unknownErrorListener;
};
/**
 * Tests only: forget every handler and any shutdown that ran, and detach the
 * process listeners, so one test file can trigger several shutdowns without
 * leaving listeners on the test runner's process.
 */
export declare function __resetShutdown(): void;
//# sourceMappingURL=shutdown.d.ts.map