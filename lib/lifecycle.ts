// Whether this process is shutting down. Framework-free, so readiness
// (`lib/health.ts`) and a service's own workers can read it; the shutdown in
// `elysia/shutdown.ts` sets it the moment a signal, an uncaught error or a
// failed boot starts the shutdown, before any pre-stop delay or drain.
//
// On globalThis, not in a module variable: a second copy of this package in
// node_modules must see the same flag.

const FLAG = Symbol.for('@rniverse/shared.shutting-down');

type Flag = { since?: number };

const __flag = (): Flag => {
	const scope = globalThis as unknown as Record<symbol, Flag | undefined>;
	scope[FLAG] ??= {};
	return scope[FLAG];
};

/**
 * Whether a shutdown has started in this process. Check it before starting
 * new work (a retry job, a consumer loop) that would outlive the shutdown.
 */
export function isShuttingDown(): boolean {
	return __flag().since !== undefined;
}

/** Set by the shutdown when it starts; `false` only to reset it in tests. */
export function __markShuttingDown(on: boolean): void {
	const flag = __flag();
	if (!on) flag.since = undefined;
	else flag.since ??= Date.now();
}
